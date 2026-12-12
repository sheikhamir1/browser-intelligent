/**
 * Extension self-check - no browser required.
 *
 * Chrome is a hostile environment for typos: a wrong path in `manifest.json`
 * gives you a silently dead service worker, and one bad `import` specifier gives
 * you an extension that installs but never runs. All of that is checkable without
 * Chrome, so this script does it in CI/`make check`:
 *
 *   1. `manifest.json` parses, is MV3, and every file it references exists.
 *   2. Every `.js` file under `extension/` is syntactically valid ESM.
 *   3. Every *relative* import resolves to a real file (the ones that matter:
 *      Chrome has no bundler, so a wrong relative path is a runtime failure).
 *   4. The message types the popup/options pages send are handled by the worker,
 *      and vice versa for the events the worker broadcasts - the classic way an
 *      extension "silently stops saving" is a renamed message string.
 *
 * Usage: node scripts/check_extension.mjs
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const extRoot = join(repoRoot, "extension");
const failures = [];
const checked = { files: 0, imports: 0, messages: 0 };

/** Walk a directory tree (the extension is small; no need for a glob dependency). */
function walk(dir, filter) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full, filter));
    else if (filter(full)) out.push(full);
  }
  return out;
}

/** 1 + 1b: manifest integrity. */
const manifestPath = join(extRoot, "manifest.json");
let manifest;
try {
  manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
} catch (error) {
  console.error(`manifest.json is not valid JSON: ${error.message}`);
  process.exit(1);
}

if (manifest.manifest_version !== 3) failures.push(`manifest_version must be 3, found ${manifest.manifest_version}`);
for (const key of ["name", "version", "description", "action", "background", "permissions", "host_permissions"]) {
  if (!manifest[key]) failures.push(`manifest.json is missing "${key}"`);
}
if (manifest.name.length > 45) failures.push(`manifest "name" is ${manifest.name.length} chars; the Chrome Web Store caps it at 45`);
// Chrome accepts 1-4 dot-separated numbers, each <= 65535.
if (!/^\d{1,4}(?:\.\d{1,4}){0,3}$/.test(manifest.version ?? "")) failures.push(`manifest "version" must be 1-4 dot-separated numbers, found "${manifest.version}"`);
else if (manifest.version.split(".").some((part) => Number(part) > 65535)) failures.push(`manifest "version" parts must be <= 65535: "${manifest.version}"`);

/** Every path the manifest points at must exist, including each icon size. */
const referenced = new Set();
if (manifest.background?.service_worker) referenced.add(manifest.background.service_worker);
if (manifest.action?.default_popup) referenced.add(manifest.action.default_popup);
if (manifest.options_page) referenced.add(manifest.options_page);
if (manifest.options_ui?.page) referenced.add(manifest.options_ui.page);
for (const map of [manifest.icons, manifest.action?.default_icon]) {
  if (!map) continue;
  for (const [size, path] of Object.entries(map)) {
    referenced.add(path);
    const pixels = Number(size);
    if (!pixels || pixels < 16) failures.push(`icon entry "${size}" is not a usable size`);
  }
}
for (const script of (manifest.content_scripts ?? []).flatMap((block) => block.js ?? [])) referenced.add(script);

for (const path of referenced) {
  if (!existsSync(join(extRoot, path))) failures.push(`manifest references a missing file: extension/${path}`);
}

/** The worker runs as an ES module, so its import specifiers must resolve too. */
const jsFiles = walk(extRoot, (file) => file.endsWith(".js"));
const sources = new Map();
for (const file of jsFiles) {
  const code = readFileSync(file, "utf8");
  sources.set(file, code);

  // 2: syntax, using node's own parser in module mode.
  const result = spawnSync(process.execPath, ["--input-type=module", "--check", "-"], { input: code, encoding: "utf8" });
  if (result.status !== 0) {
    failures.push(`syntax error in extension/${relative(extRoot, file)}:\n${(result.stderr ?? "").trim().split("\n").slice(0, 4).join("\n")}`);
  }
  checked.files += 1;

  // 3: relative imports point at real files.
  for (const match of code.matchAll(/^\s*(?:import|export)[^'"]*?from\s*["'](\.[^"']+)["']/gm)) {
    checked.imports += 1;
    const target = resolve(dirname(file), match[1]);
    if (!existsSync(target)) failures.push(`extension/${relative(extRoot, file)} imports "${match[1]}" which does not exist`);
  }
}

/** 4: message-type contract between contexts. */
const worker = sources.get(join(extRoot, "background", "service-worker.js")) ?? "";
const workerHandles = new Set([...worker.matchAll(/case "([A-Z_]+)":/g)].map((match) => match[1]));
const broadcast = new Set([...worker.matchAll(/sendMessage\(\{\s*type:\s*"([A-Z_]+)"/g)].map((match) => match[1]));

const UI_FILES = ["popup/popup.js", "options/options.js"].map((path) => join(extRoot, path));
const uiSends = new Set();
const uiListens = new Set();
for (const file of UI_FILES) {
  const code = sources.get(file) ?? "";
  for (const match of code.matchAll(/send\(\s*"([A-Z_]+)"/g)) uiSends.add(match[1]);
  for (const match of code.matchAll(/\{\s*type:\s*"([A-Z_]+)"/g)) uiSends.add(match[1]);
  for (const match of code.matchAll(/message\?\.type\s*===\s*"([A-Z_]+)"/g)) uiListens.add(match[1]);
}
for (const type of uiSends) {
  checked.messages += 1;
  if (!workerHandles.has(type)) failures.push(`popup/options send "${type}" but the service worker has no case for it`);
}
for (const type of broadcast) {
  if (!uiListens.has(type)) failures.push(`the service worker broadcasts "${type}" and no UI context listens for it`);
}

/** A manifest that declares a permission nothing uses is review-flag bait; warn only. */
const usedPermissions = {
  tabs: /chrome\.tabs\./.test(worker),
  scripting: /chrome\.scripting\./.test(worker) || [...sources.values()].some((code) => /chrome\.scripting\./.test(code)),
  storage: /chrome\.storage\./.test(worker) || [...sources.values()].some((code) => /chrome\.storage\./.test(code)),
  contextMenus: /chrome\.contextMenus\./.test(worker),
  alarms: /chrome\.alarms\./.test(worker),
  bookmarks: /chrome\??\.bookmarks/.test(worker) || [...sources.values()].some((code) => /chrome\??\.bookmarks/.test(code)),
};
for (const [name, used] of Object.entries(usedPermissions)) {
  const declared = manifest.permissions.includes(name);
  if (declared && !used) failures.push(`manifest declares "${name}" but no code calls chrome.${name}`);
  if (!declared && used) failures.push(`code calls chrome.${name} but the manifest does not declare "${name}"`);
}

if (failures.length) {
  console.error(`\nExtension check FAILED (${failures.length} problem${failures.length === 1 ? "" : "s"}):\n`);
  for (const failure of failures) console.error(`  - ${failure}`);
  console.error("");
  process.exit(1);
}

console.log(
  `✓ extension: manifest ok, ${checked.files} module(s) parse, ${checked.imports} relative import(s) resolve, ` +
    `${checked.messages} message type(s) handled by the worker (${[...uiSends].join(", ")}).`,
);
