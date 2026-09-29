/**
 * Guard: every API path the frontend calls must exist on the backend.
 *
 * Why this exists: this client was written against a spec, and a hand-written
 * client drifts - a route renamed on the server becomes a silent 404 in a corner
 * of the UI (and a fabricated route, like a `.../feedback` endpoint nobody
 * implemented, becomes a 405 at runtime). The backend is the source of truth, so
 * we parse its FastAPI decorators and diff them against the literals in
 * `src/lib/api.js`.
 *
 * Run: `npm run check:api` (also part of `npm test`).
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const routerDir = join(root, "backend", "app", "api", "routers");
const clientFile = join(root, "frontend", "src", "lib", "api.js");

/** `/api` mount point, read from main.py rather than assumed. */
function apiPrefix() {
  const main = readFileSync(join(root, "backend", "app", "main.py"), "utf8");
  return main.match(/api_prefix\s*=\s*"([^"]+)"/)?.[1] ?? "/api";
}

/** Router-level prefix, e.g. `APIRouter(prefix="/documents", ...)`. */
function routerPrefix(source) {
  return source.match(/APIRouter\((?:[^)]*?)prefix="([^"]+)"/s)?.[1] ?? "";
}

/** Collect `@router.get("/x")` etc. into `{method, path}` records. */
function serverRoutes() {
  const base = apiPrefix();
  const routes = new Set();
  for (const file of readdirSync(routerDir).filter((name) => name.endsWith(".py"))) {
    const source = readFileSync(join(routerDir, file), "utf8");
    const prefix = routerPrefix(source);
    // `path` may be empty: a router with prefix="/documents" declares its list
    // endpoint as @router.get(""), which is the path FastAPI mounts at /api/documents.
    for (const match of source.matchAll(/@router\.(get|post|patch|put|delete)\(\s*"([^"]*)"/g)) {
      routes.add(`${match[1].toUpperCase()} ${base}${prefix}${match[2]}`);
    }
  }
  return routes;
}

/** Turn a FastAPI/client path into a regex: `{param}` and `${expr}` are one segment. */
function segmentise(path) {
  // Escape regex metacharacters *including* braces, so both `{param}` (server) and
  // `${expr}` (client template literal) collapse to the same one-segment wildcard.
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replace(/\\\{[^}]+\\\}|\\\$\{[^}]*\\\}/g, "[^/]+").replace(/<[^>]+>/g, "[^/]+")}$`);
}

/** `apiFetch("/api/documents", { method: "DELETE" })` and friends. */
function clientCalls(source) {
  const calls = [];
  const pattern = /apiFetch\(\s*(`[^`]*`|"[^"]*")\s*,?\s*((?:\{[\s\S]*?\})?)\s*\)|apiUrl\(\s*(`[^`]*`)/g;
  for (const match of source.matchAll(pattern)) {
    const raw = match[1] ?? match[3];
    if (!raw) continue;
    const method = match[2]?.match(/method:\s*"([A-Z]+)"/)?.[1] ?? "GET";
    calls.push({ method, path: raw.slice(1, -1), line: source.slice(0, match.index).split("\n").length });
  }
  // streamChat() posts to chatApi.streamUrl(), which is apiUrl("/api/chat/stream").
  for (const match of source.matchAll(/new EventSource\(\s*(`[^`]*`)/g)) {
    calls.push({ method: "GET", path: match[1].slice(1, -1), line: source.slice(0, match.index).split("\n").length });
  }
  return calls.filter((call) => call.path.includes("/api/"));
}

const routes = serverRoutes();
const routeMatchers = [...routes].map((entry) => {
  const [method, path] = entry.split(" ");
  return { method, re: segmentise(path) };
});

const source = readFileSync(clientFile, "utf8");
const problems = [];
let checked = 0;

for (const call of clientCalls(source)) {
  // Template placeholders such as `/api/documents/${id}` are already handled by
  // segmentise(); a path built from a *variable* (not an inline literal) is skipped.
  if (/\$\{[^}]*\}[^/]*\$\{/.test(call.path)) {
    /* multiple params is fine, still one segment each - fall through */
  }
  if (!call.path.startsWith("/api/")) continue;
  checked += 1;
  const ok = routeMatchers.some((route) => route.method === call.method && route.re.test(call.path));
  if (!ok) problems.push(`api.js:${call.line}  ${call.method} ${call.path}`);
}

if (problems.length) {
  console.error(`\n✗ ${problems.length} frontend API call(s) have no matching backend route:\n`);
  for (const line of problems) console.error(`  ${line}`);
  console.error(`\n  Implement the route, or fix the path/verb in frontend/src/lib/api.js.`);
  console.error(`  (Routes this client expects: ${[...routes].sort().join(", ")})\n`);
  process.exit(1);
}

console.log(`✓ ${checked} frontend API call(s) match the ${routes.size} backend routes (${[...routes].map((r) => r.split(" ")[0]).filter((v, i, a) => a.indexOf(v) === i).join("/")}).`);
