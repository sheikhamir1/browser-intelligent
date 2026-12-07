/**
 * Service worker — offline app shell (F-UX-16).
 *
 * Deliberately hand-written: this is the entire PWA surface (one cache, three
 * handlers), so a build-time plugin plus its precache manifest would add more
 * machinery than the feature. The precache list is discovered from the served
 * HTML at install time, which keeps it exact for hashed Vite assets without
 * any build hook.
 *
 * Rules that matter:
 *   - /api/* is NEVER intercepted. API responses must be live (stale chat or
 *     library data is a correctness bug, and SSE streams would be buffered).
 *   - Navigations are network-first with the cached shell as the offline
 *     fallback, so a restart gets the fresh bundle while offline launches
 *     still open the previously installed shell.
 *   - Static assets (hashed scripts/styles/fonts/icons under /assets/ and
 *     public/) are cache-first; Vite hashes them, so a hit is always correct.
 *   - Dev-server machinery (/src/, /@vite/, /node_modules/, HMR) is bypassed
 *     entirely. Registration only happens in production builds anyway
 *     (see lib/pwa.js), but the guard keeps a stray registration harmless.
 *
 * Bump CACHE_VERSION on any behaviour change; activation deletes the rest.
 */

// public/sw.js is copied verbatim; keep in sync with public/manifest.webmanifest
// (the test suite asserts the icon lists agree - see src/lib/__tests__/pwa.test.js).
const CACHE_VERSION = "bi-shell-v2";
const SHELL_URL = "/index.html";
// Un-hashed public files the shell needs before first paint / for install.
const PRECACHE_ALWAYS = [
  "/manifest.webmanifest",
  "/logo.svg",
  "/favicon-16.png",
  "/favicon-32.png",
  "/apple-touch-icon.png",
  "/pwa-192.png",
  "/pwa-512.png",
  "/pwa-maskable-512.png",
];

// Opened once and reused: every fetch event otherwise pays its own IndexedDB
// open before the cache match.
const cacheReady = caches.open(CACHE_VERSION);

function isViteDevPath(pathname) {
  return (
    pathname.startsWith("/src/") ||
    pathname.startsWith("/@vite/") ||
    pathname.startsWith("/@fs/") ||
    pathname.startsWith("/node_modules/") ||
    pathname === "/@react-refresh"
  );
}

/**
 * Discover the hashed bundle files the served HTML references (scripts,
 * styles, fonts reachable from the CSS) so the precache matches this exact
 * build. Missing HTML -> only the always-list is precached; runtime caching
 * covers the rest on first online use.
 */
async function discoverShellAssets() {
  const urls = new Set([SHELL_URL, ...PRECACHE_ALWAYS]);
  try {
    const html = await (await fetch(SHELL_URL)).text();
    for (const match of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) {
      urls.add(match[1]);
    }
    // Fonts: Fontsource CSS references the font files by name. woff2 only -
    // every subset ships a .woff fallback too, but a browser loads one format
    // per @font-face, so precaching both doubles the bytes for nothing.
    const cssPath = html.match(/href="(\/assets\/[^"]+\.css)"/)?.[1];
    if (cssPath) {
      const css = await (await fetch(cssPath)).text();
      const cssDir = cssPath.slice(0, cssPath.lastIndexOf("/"));
      for (const match of css.matchAll(/url\((\/?[^)]+\.woff2)\)/g)) {
        const ref = match[1].replace(/^["']|["']$/g, "");
        // Resolve by hand: `new URL(rel, path)` throws (the base is not a URL).
        urls.add(ref.startsWith("/") ? ref : `${cssDir}/${ref.replace(/^\.\//, "")}`);
      }
    }
  } catch {
    /* offline install or odd server: runtime caching still fills the cache */
  }
  return [...urls];
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await cacheReady;
      // Bounded parallelism: the list is ~70 entries, and a serial loop makes
      // install latency scale with the URL count instead of with concurrency.
      // Per-URL adds stay best-effort: one 404 (a stale HTML listing a deleted
      // asset) must not abort the whole precache.
      const urls = await discoverShellAssets();
      const CHUNK = 6;
      for (let i = 0; i < urls.length; i += CHUNK) {
        await Promise.all(urls.slice(i, i + CHUNK).map((url) => cache.add(url).catch(() => {})));
      }
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(names.filter((name) => name !== CACHE_VERSION).map((name) => caches.delete(name)));
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  // Same-origin only. Cross-origin (e.g. an imported page asset) goes direct.
  if (url.origin !== self.location.origin) return;
  // The API is live-only traffic: never cached, never synthesised, never
  // buffered (chat streams over SSE). Likewise dev-server plumbing.
  if (url.pathname.startsWith("/api/") || isViteDevPath(url.pathname)) return;

  // Navigations (SPA routes): network first, cached shell offline.
  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        const cache = await cacheReady;
        try {
          const fresh = await fetch(request);
          // Only the shell itself may be stored under SHELL_URL. Storing any
          // 200 navigation (/docs and /openapi.json are top-level navigations
          // on this origin) would poison the offline fallback with non-shell
          // HTML; and the shell is already precached, so re-writing it on every
          // navigation is pure IndexedDB churn.
          if (fresh.ok && url.pathname === "/index.html" && !(await cache.match(SHELL_URL, { ignoreSearch: true }))) {
            await cache.put(SHELL_URL, fresh.clone());
          }
          return fresh;
        } catch {
          const shell = await cache.match(SHELL_URL, { ignoreSearch: true });
          if (shell) return shell;
          throw new Error("offline and no cached shell");
        }
      })(),
    );
    return;
  }

  // Static shell assets: cache-first, populate the cache as we go.
  const isStatic =
    url.pathname.startsWith("/assets/") ||
    ["script", "style", "font", "image"].includes(request.destination) ||
    /\.(?:js|css|woff2?|png|jpe?g|svg|webp|ico|webmanifest)$/.test(url.pathname);
  if (!isStatic) return;

  event.respondWith(
    (async () => {
      const cache = await cacheReady;
      const hit = await cache.match(request, { ignoreSearch: true });
      if (hit) return hit;
      const fresh = await fetch(request);
      if (fresh.ok && (fresh.type === "basic" || fresh.type === "default")) {
        await cache.put(request, fresh.clone());
      }
      return fresh;
    })(),
  );
});
