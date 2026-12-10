#!/usr/bin/env python3
"""Static verification of the Docker/nginx setup - no Docker daemon required.

`docker compose up` is the slowest possible way to discover that a COPY path is
wrong, a bind mount points at a file that does not exist, an environment key is
misspelled (silently ignored, so the setting never applies), or that an nginx
config buffers SSE. All of that is checkable from the source files, so this script
checks it:

    python3 scripts/check_docker.py            # every compose file
    python3 scripts/check_docker.py --quiet

Exit code 0 = everything resolves; 1 = at least one problem printed.
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

try:
    import yaml
except ImportError:  # pragma: no cover - dependency of the dev extra
    print("PyYAML is required: pip install pyyaml", file=sys.stderr)
    raise SystemExit(2)

ROOT = Path(__file__).resolve().parents[1]
#: Every compose file the repo ships: the single production file plus optional
#: overlay/isolated stacks (e2e, mock). Overrides are checked with the same rules as
#: the base files, because an override can break the stack just as reliably (a
#: replaced `depends_on`, an unbacked named volume, a typo in a service name).
COMPOSE_FILES = ["docker-compose.yml", *[p.name for p in sorted(ROOT.glob("docker-compose.*.yml"))]]
CONFIG_PY = ROOT / "backend" / "app" / "core" / "config.py"

# Settings keys that come from the container runtime rather than the app.
ALLOWED_EXTRA_ENV = {
    "PATH",
    # Read by the ollama image itself (not by our Settings class) in the override file.
    "OLLAMA_HOST",
    "OLLAMA_NUM_PARALLEL",
    "OLLAMA_MAX_LOADED_MODELS",
    "OLLAMA_MODELS",
    "OLLAMA_DEBUG",
    "PYTHONUNBUFFERED",
    "PYTHONDONTWRITEBYTECODE",
    "PIP_NO_CACHE_DIR",
    "PIP_DISABLE_PIP_VERSION_CHECK",
    "NODE_ENV",
    "CHOKIDAR_USEPOLLING",
    "HOME",
}


class Findings:
    def __init__(self) -> None:
        self.problems: list[str] = []
        self.notes: list[str] = []
        self.checks = 0

    def need(self, ok: bool, message: str) -> bool:
        self.checks += 1
        if not ok:
            self.problems.append(message)
        return ok

    def note(self, message: str) -> None:
        self.notes.append(message)


def setting_names() -> set[str]:
    """Field names declared on the backend Settings class, upper-cased."""
    if not CONFIG_PY.exists():
        return set()
    body = CONFIG_PY.read_text(encoding="utf-8")
    # Fields look like `postgres_host: str = "localhost"` inside `class Settings`.
    return {match.group(1).upper() for match in re.finditer(r"^    ([a-z][a-z0-9_]*): [^=\n]+", body, re.MULTILINE)}


def dockerfile_instructions(path: Path) -> list[tuple[str, str]]:
    """Yield (instruction, argument) pairs with line continuations joined."""
    lines = path.read_text(encoding="utf-8").splitlines()
    out: list[tuple[str, str]] = []
    buffer = ""
    for raw in lines:
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.endswith("\\"):
            buffer += line[:-1] + " "
            continue
        buffer += line
        instruction, _, argument = buffer.strip().partition(" ")
        out.append((instruction.upper(), argument.strip()))
        buffer = ""
    if buffer.strip():
        instruction, _, argument = buffer.strip().partition(" ")
        out.append((instruction.upper(), argument.strip()))
    return out


def check_dockerfile(path: Path, context: Path, findings: Findings) -> None:
    relative = path.relative_to(ROOT)
    findings.need(path.exists(), f"{relative}: missing Dockerfile")

    for instruction, argument in dockerfile_instructions(path):
        if instruction == "COPY":
            # `COPY --from=x src... dest` and shell-expanding forms are skipped.
            if argument.startswith("--from") or argument.startswith("--chown"):
                continue
            parts = argument.split()
            if len(parts) < 2:
                continue
            for source in parts[:-1]:
                if any(glob in source for glob in "*?$") or source.startswith("$"):
                    continue
                target = context / source.lstrip("./")
                findings.need(target.exists(), f"{relative}: COPY source does not exist in the build context: {source} (looked in {target.relative_to(ROOT)})")
        elif instruction == "HEALTHCHECK":
            findings.need("CMD" in argument, f"{relative}: HEALTHCHECK without CMD")
        elif instruction == "EXPOSE":
            for port in argument.split():
                findings.need(port.isdigit(), f"{relative}: EXPOSE wants a number, got {port!r}")


def check_nginx(path: Path, findings: Findings) -> None:
    if not path.exists():
        findings.need(False, f"docker/nginx.conf: missing ({path})")
        return
    text = path.read_text(encoding="utf-8")
    code = "\n".join(line for line in text.splitlines() if not line.strip().startswith("#"))

    findings.need(code.count("{") == code.count("}"), "docker/nginx.conf: unbalanced braces")
    findings.need("listen 3002;" in code, "docker/nginx.conf: expected `listen 3002;` to match the compose port mapping")

    # Variables used in proxy_pass must be set, or nginx fails at request time.
    used = set(re.findall(r"proxy_pass\s+\$([A-Za-z_][\w]*)", code))
    defined = set(re.findall(r"set\s+\$([A-Za-z_][\w]*)", code))
    findings.need(used <= defined, f"docker/nginx.conf: proxy_pass uses undefined variables: {sorted(used - defined)}")
    findings.need(bool(re.search(r"resolver\s+127\.0\.0\.11", code)), "docker/nginx.conf: variable upstream needs `resolver 127.0.0.11` (Docker DNS)")

    # The one that silently ruins the chat UX instead of failing loudly:
    api_block = re.search(r"location\s+/api/\s*\{(?P<body>.*?\n    \})", code, re.DOTALL)
    findings.need(bool(api_block), "docker/nginx.conf: no `location /api/` block")
    if api_block:
        body = api_block.group("body")
        findings.need("proxy_buffering off;" in body, "docker/nginx.conf: /api/ must set `proxy_buffering off;` or streamed tokens arrive all at once")
        findings.need("proxy_read_timeout" in body, "docker/nginx.conf: /api/ needs a long proxy_read_timeout for slow generations")
        findings.need("proxy_http_version 1.1;" in body, "docker/nginx.conf: /api/ should proxy over HTTP/1.1 for SSE")

    findings.need("try_files $uri $uri/ /index.html;" in code, "docker/nginx.conf: SPA fallback (try_files ... /index.html) is missing, deep links would 404")


def base_service_names(path: Path) -> set[str]:
    """
    Services defined by the file this one layers onto.

    An override (e.g. ``docker-compose.mock.yml``) legitimately says
    ``depends_on: postgres`` without defining postgres - compose resolves it against
    ``docker-compose.yml`` at run time. Validating an override in isolation would call
    that an error, so the base names are folded in.
    """
    base = ROOT / "docker-compose.yml"
    if path.name == base.name or not base.exists():
        return set()
    try:
        return set((yaml.safe_load(base.read_text(encoding="utf-8")) or {}).get("services", {}))
    except Exception:  # an unreadable base file is reported by its own pass
        return set()


def check_compose(path: Path, findings: Findings) -> None:
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    services = data.get("services", {})
    name = path.name
    fields = setting_names()
    known = set(services) | base_service_names(path)

    findings.need(bool(services), f"{name}: no services defined")

    for service, spec in services.items():
        spec = spec or {}
        build = spec.get("build")
        if isinstance(build, dict):
            context = ROOT / build.get("context", ".")
            dockerfile = build.get("dockerfile", "Dockerfile")
            findings.need((context / dockerfile).exists(), f"{name}: {service} builds {dockerfile} from {context.relative_to(ROOT)} which does not exist")
            check_dockerfile(context / dockerfile, context, findings)
        elif isinstance(build, str):
            findings.need((ROOT / build).is_dir(), f"{name}: {service} build context {build} is not a directory")

        # Bind mounts must point at real paths, or Docker creates a directory
        # instead and the container silently runs with the wrong files.
        for volume in spec.get("volumes", []) or []:
            source = str(volume).split(":")[0]
            if source.startswith((".", "/")):
                findings.need((ROOT / source).exists(), f"{name}: {service} mounts {source} which does not exist")
            elif not source:
                findings.need(False, f"{name}: {service} has an empty volume source")

        env_file = spec.get("env_file")
        if env_file:
            entries = env_file if isinstance(env_file, list) else [env_file]
            for entry in entries:
                entry = entry.get("path") if isinstance(entry, dict) else entry
                if entry and not (ROOT / entry).exists():
                    # Not fatal for the check, but it is the #1 first-run failure.
                    findings.need((ROOT / f"{entry}.example").exists(), f"{name}: {service} env_file {entry} is missing and there is no {entry}.example to copy")
                    if not (ROOT / entry).exists():
                        findings.note(f"{name}: {service} env_file `{entry}` not present yet - `cp {entry}.example {entry}` before `up`")

        for key in (spec.get("environment") or {}):
            upper = str(key).upper()
            if upper.startswith(("VITE_", "POSTGRES_", "PG", "PIP_", "NODE_")) or upper in ALLOWED_EXTRA_ENV:
                continue
            if fields:
                findings.need(upper in fields, f"{name}: {service} sets {key}, which the backend Settings class does not define (typo => silently ignored)")

        for depends in (spec.get("depends_on") or []):
            target = depends if isinstance(depends, str) else None
            if target:
                findings.need(target in known, f"{name}: {service} depends_on unknown service {target}")
            elif isinstance(depends, dict):
                for target in depends:
                    findings.need(target in known, f"{name}: {service} depends_on unknown service {target}")

        # Any URL pointing at another service must name a real service.
        # Capture the FULL hostname (dots included) so dotted externals such as
        # host.docker.internal are recognised as external and skipped below,
        # while bare service names (api, postgres, ...) are validated.
        blob = yaml.safe_dump(spec)
        for host in set(re.findall(r"https?://([A-Za-z0-9][A-Za-z0-9.-]*)(?::\d+)?", blob)):
            if host in {"localhost", "127", "0", "example", "www"} or "." in host:
                continue
            findings.need(host in known, f"{name}: {service} references http://{host} but no such service exists")

        health = spec.get("healthcheck")
        if health:
            findings.need(bool(health.get("test")), f"{name}: {service} healthcheck without test")

    defined_volumes = set((data.get("volumes") or {}).keys())
    for service, spec in services.items():
        for volume in spec.get("volumes", []) or []:
            source = str(volume).split(":")[0]
            if re.fullmatch(r"[A-Za-z0-9_-]+", source):
                findings.need(source in defined_volumes, f"{name}: {service} uses named volume {source!r} which is not declared under volumes:")


def check_dockerignore(findings: Findings) -> None:
    path = ROOT / ".dockerignore"
    if not path.exists():
        findings.need(False, ".dockerignore is missing: the api build context is the repo root, so node_modules and .env would be sent/copied")
        return
    lines = [line.strip() for line in path.read_text(encoding="utf-8").splitlines() if line.strip() and not line.startswith("#")]
    # The important ones: secrets and multi-GB directories.
    findings.need(any(line == ".env" for line in lines), ".dockerignore must exclude `.env` - your API keys would otherwise end up in an image layer")
    findings.need(any("node_modules" in line for line in lines), ".dockerignore must exclude node_modules")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--quiet", action="store_true", help="print only failures")
    args = parser.parse_args()

    findings = Findings()
    for compose in COMPOSE_FILES:
        path = ROOT / compose
        if not findings.need(path.exists(), f"{compose}: missing"):
            continue
        check_compose(path, findings)
    check_dockerignore(findings)
    check_nginx(ROOT / "docker" / "nginx.conf", findings)
    # The standalone `docker build -f backend/Dockerfile ./backend` form, too.
    check_dockerfile(ROOT / "backend" / "Dockerfile", ROOT, findings)

    if findings.problems:
        print(f"\nDocker setup check FAILED ({len(findings.problems)} problem(s) in {findings.checks} checks):\n")
        for problem in findings.problems:
            print(f"  - {problem}")
        print()
        return 1

    if not args.quiet:
        for note in findings.notes:
            print(f"  note: {note}")
        print(f"OK docker setup: {findings.checks} checks passed (compose files, Dockerfile COPY paths, mounts, env keys, nginx SSE + SPA rules).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
