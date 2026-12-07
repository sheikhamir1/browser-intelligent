/**
 * F-UX-16 PWA guards.
 *
 * The registration logic is the testable seam: production-only gating, the
 * exact worker URL/scope, and silent failure (the app must never break
 * because an optional enhancement failed). The manifest is asserted against
 * the shipped file in public/, so a rename or a dropped icon fails here
 * instead of in a browser install check.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { SERVICE_WORKER_URL, registerServiceWorker } from "@/lib/pwa.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function readPublic(name) {
  return readFileSync(join(root, "public", name), "utf8");
}

describe("registerServiceWorker", () => {
  it("registers /sw.js at the root scope when enabled", async () => {
    const registration = { scope: "http://localhost/" };
    const serviceWorker = { register: vi.fn(async () => registration) };

    await expect(registerServiceWorker({ enabled: true, serviceWorker })).resolves.toBe(registration);
    expect(serviceWorker.register).toHaveBeenCalledWith("/sw.js", { scope: "/" });
  });

  it("does nothing when disabled (the dev-server default)", async () => {
    const serviceWorker = { register: vi.fn(async () => ({})) };

    await expect(registerServiceWorker({ enabled: false, serviceWorker })).resolves.toBeNull();
    expect(serviceWorker.register).not.toHaveBeenCalled();
  });

  it("returns null when the browser has no service worker support", async () => {
    await expect(registerServiceWorker({ enabled: true, serviceWorker: undefined })).resolves.toBeNull();
    await expect(registerServiceWorker({ enabled: true, serviceWorker: {} })).resolves.toBeNull();
  });

  it("swallows registration failures instead of breaking the app", async () => {
    const serviceWorker = {
      register: vi.fn(async () => {
        throw new Error("denied");
      }),
    };

    await expect(registerServiceWorker({ enabled: true, serviceWorker })).resolves.toBeNull();
  });

  it("points at the worker file that actually ships", () => {
    expect(SERVICE_WORKER_URL).toBe("/sw.js");
    expect(existsSync(join(root, "public", "sw.js"))).toBe(true);
  });
});

describe("web app manifest (public/manifest.webmanifest)", () => {
  const manifest = JSON.parse(readPublic("manifest.webmanifest"));

  it("meets the installability basics", () => {
    expect(manifest.name).toBeTruthy();
    expect(manifest.short_name).toBeTruthy();
    expect(manifest.start_url).toBe("/");
    expect(manifest.scope).toBe("/");
    expect(manifest.display).toBe("standalone");
  });

  it("uses the Midnight canvas colour, matching the app default theme", () => {
    expect(manifest.theme_color).toBe("#070b14");
    expect(manifest.background_color).toBe("#070b14");
  });

  it("keeps its colours anchored to the dark theme token (no silent drift)", () => {
    // The manifest is static, so the token is the source of truth: if
    // [data-theme="dark"] --canvas ever changes, this fails instead of the
    // installed splash colour quietly disagreeing with the app.
    const css = readFileSync(join(root, "src", "index.css"), "utf8");
    const token = css.match(/\[data-theme="dark"\]\s*\{[^}]*--canvas:\s*([^;]+);/s)?.[1]?.trim();
    expect(token).toBe("#070b14");
    expect(manifest.background_color).toBe(token);
    expect(manifest.theme_color).toBe(token);
    // The same colour appears in the light/dark meta pair of index.html.
    expect(readPublic("../index.html")).toContain(token);
  });

  it("declares 192 and 512 icons plus a maskable 512, all present on disk", () => {
    const sizes = manifest.icons.map((icon) => `${icon.sizes} ${icon.purpose ?? ""}`.trim());
    expect(sizes).toContain("192x192 any");
    expect(sizes).toContain("512x512 any");
    expect(sizes).toContain("512x512 maskable");
    for (const icon of manifest.icons) {
      expect(icon.type).toBe("image/png");
      expect(existsSync(join(root, "public", icon.src.replace(/^\//, ""))), icon.src).toBe(true);
    }
  });
});

describe("service worker (public/sw.js)", () => {
  const sw = readPublic("sw.js");

  it("never intercepts API traffic (no stale data, no buffered streams)", () => {
    expect(sw).toContain('url.pathname.startsWith("/api/")');
  });

  it("precaches by discovering the built shell assets", () => {
    expect(sw).toContain("/index.html");
    expect(sw).toContain("/assets/");
  });

  it("self-updates: skipWaiting on install, old caches pruned on activate", () => {
    expect(sw).toContain("skipWaiting");
    expect(sw).toContain("caches.delete");
    expect(sw).toContain("clients.claim");
  });
});

describe("index.html PWA wiring", () => {
  const html = readPublic("../index.html");

  it("links the manifest and declares theme colours", () => {
    expect(html).toContain('rel="manifest" href="/manifest.webmanifest"');
    expect(html).toContain('name="theme-color"');
    expect(html).toContain("#070b14");
  });
});

describe("precache / manifest icon sync", () => {
  const sw = readPublic("sw.js");
  const manifest = JSON.parse(readPublic("manifest.webmanifest"));
  const html = readPublic("../index.html");

  function precachedPaths() {
    const [block] = [...sw.matchAll(/PRECACHE_ALWAYS = \[([^\]]+)\]/gs)];
    expect(block, "PRECACHE_ALWAYS list not found in sw.js").toBeTruthy();
    return [...block[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  }

  it("precaches every icon the manifest declares", () => {
    const cached = precachedPaths();
    for (const icon of manifest.icons) {
      expect(cached, `${icon.src} is an install icon but is not precached`).toContain(icon.src);
    }
  });

  it("precaches every icon and the manifest that index.html links", () => {
    const cached = precachedPaths();
    for (const match of html.matchAll(/<link rel="(?:icon|apple-touch-icon|manifest)"[^>]+href="([^"]+)"/g)) {
      expect(cached, `${match[1]} is linked in index.html but is not precached`).toContain(match[1]);
    }
  });

  it("precaches only files that actually ship", () => {
    for (const path of precachedPaths()) {
      expect(existsSync(join(root, "public", path.replace(/^\//, ""))), `${path} is listed in the worker but missing on disk`).toBe(
        true,
      );
    }
  });
});
