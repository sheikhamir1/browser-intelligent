/**
 * PWA registration (F-UX-16).
 *
 * Production-only on purpose: the Vite dev server serves un-hashed modules
 * with HMR, and a service worker there would cache stale code and fight the
 * hot-reload loop. `import.meta.env.PROD` is true only for `vite build`, so
 * `npm run dev` is untouched; the built app (preview server, Docker/nginx)
 * registers /sw.js, which precaches the shell and makes the app installable
 * and launchable offline.
 *
 * Failure is silent by design: unsupported browser, blocked registration, or
 * a missing sw.js all degrade to the plain web app. The app must never break
 * because an optional enhancement failed.
 */

export const SERVICE_WORKER_URL = "/sw.js";

/**
 * Register the service worker when this is a production build.
 *
 * @param {object} [options]
 * @param {boolean} [options.enabled] - override the PROD default (tests pass this).
 * @param {object} [options.serviceWorker] - navigator.serviceWorker stand-in (tests).
 * @param {string} [options.url] - worker URL (tests).
 * @returns {Promise<object|null>} the registration, or null when skipped/failed.
 */
export async function registerServiceWorker({ enabled, serviceWorker, url = SERVICE_WORKER_URL } = {}) {
  const isEnabled = enabled ?? import.meta.env.PROD;
  if (!isEnabled) return null;

  const sw = serviceWorker ?? (typeof navigator !== "undefined" ? navigator.serviceWorker : undefined);
  if (!sw || typeof sw.register !== "function") return null;

  try {
    return await sw.register(url, { scope: "/" });
  } catch {
    return null;
  }
}
