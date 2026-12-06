/**
 * Browser finish-notifications for long-running imports (F-USR-08).
 *
 * The in-app toast covers "I'm looking at the tab"; this covers "I switched
 * away during a big import". Permission is requested from a user gesture
 * (import click) and a notification only fires while the tab is hidden, so
 * it never nags during normal use. Failures are silent — notifications are a
 * courtesy, never a reason to break an import.
 */

export function ensureNotifyPermission() {
  try {
    if (typeof Notification !== "undefined" && Notification.permission === "default") {
      void Notification.requestPermission().catch?.(() => {});
    }
  } catch {
    // Notification API unavailable (rare contexts) — the toast still covers it.
  }
}

/** Fire `title/body` only when the tab is hidden and permission was granted. */
export function notifyFinished(title, body) {
  try {
    if (typeof document === "undefined" || !document.hidden) return false;
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return false;
    new Notification(title, { body, icon: "/vite.svg" });
    return true;
  } catch {
    return false;
  }
}

/** Convenience for import completions: asks permission lazily, fires if hidden. */
export function notifyImportFinished(count, noun = "documents") {
  ensureNotifyPermission();
  return notifyFinished(
    "Import finished",
    `${count} ${noun} ${count === 1 ? "is" : "are"} ready in your library.`,
  );
}

/**
 * Tell the app shell's jobs pill about background work queued outside the
 * ingest dialog (file uploads, sample loads). `jobs` maps job id -> document
 * id. The pill phase text (F-USR-02) derives from the watcher snapshots.
 */
export function announceQueuedJobs(jobs) {
  if (!jobs || !Object.keys(jobs).length) return;
  try {
    window.dispatchEvent(new CustomEvent("bi:queued-jobs", { detail: jobs }));
  } catch {
    // No window (SSR/tests) — the pill is a nice-to-have only.
  }
}
