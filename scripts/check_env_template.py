#!/usr/bin/env python3
"""
Guard: every key in ``.env.example`` (and every ``environment:`` key in the compose
files) must be a real field on ``app.core.config.Settings``.

Why this exists: settings load with ``extra="ignore"``, so a misspelt or stale key in
a template is not an error - it is a silent no-op, and the symptom is "I set
OLLAMA_EMBED_MODEL and nothing changed", which reads as a broken feature rather than a
typo. Docs and templates are exactly where that drift happens, because nobody runs
them.

The check needs no dependencies beyond stdlib + the backend importable: field names
are read out of ``core/config.py`` as text, so this script works on a fresh clone
before anything is installed.

    python3 scripts/check_env_template.py           # exit 0 = templates agree
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CONFIG = ROOT / "backend" / "app" / "core" / "config.py"
ENV_TEMPLATE = ROOT / ".env.example"
COMPOSE_FILES = [ROOT / "docker-compose.yml", *sorted(ROOT.glob("docker-compose.*.yml"))]

#: Keys that are consumed by something other than Settings (image build args, the
#: postgres image's own env, frontend proxy targets, compose-level ports).
IGNORED_PREFIXES = ("VITE_", "POSTGRES_", "PG", "PIP_", "NODE_")
IGNORED_EXACT = {
    "COMPOSE_PROJECT_NAME",
    "BACKEND_PORT",
    "API_DEV_PORT",
    "FRONTEND_PORT",
    "WEB_PORT",
    "POSTGRES_PORT",
    "PIP_INDEX_URL",
}


def settings_fields() -> set[str]:
    """Field names declared on Settings, scraped from the module text."""
    source = CONFIG.read_text(encoding="utf-8")
    names = set(re.findall(r"^    ([a-z][a-z0-9_]*): [^=]+(?:=.*)?$", source, re.MULTILINE))
    # computed_field properties are readable too (e.g. ollama_embedding_url).
    names |= set(re.findall(r"^    def ([a-z][a-z0-9_]*)\(self\)", source, re.MULTILINE))
    return {name.upper() for name in names}


def env_keys(path: Path, *, compose: bool) -> list[tuple[int, str]]:
    """
    Keys worth checking.

    In a compose file this is limited to the *indented* ``environment:`` entries under
    services we build ourselves: a third-party image's environment (``OLLAMA_HOST``
    for the ollama daemon) belongs to that image's documentation, not to our
    Settings class. Line numbers are kept so a failure points straight at the line.
    """
    out: list[tuple[int, str]] = []
    in_foreign_service = False
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if compose:
            service = re.match(r"^  ([a-z][a-z0-9_-]*):\s*$", line)
            if service:
                in_foreign_service = False
                continue
            # A service that pulls an image instead of building ours is not ours.
            image_line = re.match(r"^    image:\s*(\S+)", line)
            if image_line:
                in_foreign_service = True
                continue
            build_line = re.match(r"^    build:", line)
            if build_line:
                in_foreign_service = False
                continue
            if in_foreign_service:
                continue
            match = re.match(r"^      -?\s*([A-Z][A-Z0-9_]*)\s*[:=]", line)
        else:
            match = re.match(r"^\s*([A-Z][A-Z0-9_]*)\s*=", line)
        if match:
            out.append((number, match.group(1)))
    return out


def main() -> int:
    if not CONFIG.exists():
        print(f"check_env_template: cannot find {CONFIG}", file=sys.stderr)
        return 2
    fields = settings_fields()
    problems: list[str] = []

    for path in [ENV_TEMPLATE, *COMPOSE_FILES]:
        if not path.exists():
            continue
        for number, key in env_keys(path, compose=path.suffix == ".yml"):
            if key in IGNORED_EXACT or key.startswith(IGNORED_PREFIXES):
                continue
            if key not in fields:
                problems.append(f"{path.relative_to(ROOT)}:{number}: {key} is not a Settings field (silently ignored)")

    for message in problems:
        print(f"FAIL  {message}")
    checked = len(env_keys(ENV_TEMPLATE, compose=False)) if ENV_TEMPLATE.exists() else 0
    if problems:
        print(f"\n{len(problems)} problem(s): rename the key or add the field to backend/app/core/config.py")
        return 1
    print(f"OK    {checked} .env.example key(s) and the compose environment blocks match Settings fields")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
