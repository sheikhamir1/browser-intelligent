/**
 * The Browser Intelligence mark.
 *
 * A browser window holding two source passages that feed one haloed answer
 * node - the passage a reply is grounded in - with a spark for the
 * "intelligence" half of the name. One composition for every surface: the
 * sidebar, the home hero, the favicon (`public/logo.svg` rasterizes the same
 * geometry for the PWA and extension icons).
 *
 * The badge is a fixed deep ink so the mark reads as an app icon against a
 * light sidebar (the VS Code / Linear convention), while the graph follows the
 * active theme tokens so it never clashes with Daylight or Contrast. Gradient
 * ids are per-instance: the same mark can appear twice on a page without
 * colliding ids.
 */
import { useId } from "react";

export function Logo({ className, size = 36, title = "Browser Intelligence" }) {
  const uid = useId().replace(/:/g, "");
  const badgeId = `bi-logo-badge-${uid}`;
  const markId = `bi-logo-mark-${uid}`;
  const lightId = `bi-logo-light-${uid}`;

  return (
    <svg viewBox="0 0 48 48" width={size} height={size} className={className} role="img" aria-label={title} focusable="false">
      <title>{title}</title>
      <defs>
        <linearGradient id={badgeId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="var(--surface-2)" />
          <stop offset="1" stopColor="var(--canvas)" />
        </linearGradient>
        <radialGradient id={lightId} cx="0.26" cy="0.16" r="0.9">
          <stop offset="0" stopColor="var(--brand)" stopOpacity="0.16" />
          <stop offset="1" stopColor="var(--brand)" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={markId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" style={{ stopColor: "var(--brand)" }} />
          <stop offset="1" style={{ stopColor: "var(--accent)" }} />
        </linearGradient>
      </defs>

      {/* App-icon badge: fixed ink + a faint top-left light for depth */}
      <rect x="2.5" y="2.5" width="43" height="43" rx="12" fill={`url(#${badgeId})`} />
      <rect x="2.5" y="2.5" width="43" height="43" rx="12" fill={`url(#${lightId})`} />
      <rect x="2.5" y="2.5" width="43" height="43" rx="12" fill="none" style={{ stroke: "var(--accent)" }} strokeOpacity="0.32" strokeWidth="1.4" />

      {/* Browser window */}
      <rect x="8.5" y="9.5" width="31" height="29" rx="5.5" fill="none" stroke={`url(#${markId})`} strokeWidth="2.3" />
      <path d="M8.5 16.6h31" stroke={`url(#${markId})`} strokeWidth="1.6" strokeOpacity="0.45" strokeLinecap="round" />
      <circle cx="13.4" cy="13" r="1.35" style={{ fill: "var(--brand)" }} />
      <circle cx="17.6" cy="13" r="1.35" style={{ fill: "var(--brand)" }} fillOpacity="0.5" />

      {/* Two source passages feeding the grounded answer */}
      <path
        d="M12.8 23.6 18.78 26.48M35.2 23.6 29.22 26.48"
        style={{ stroke: "var(--accent)" }}
        strokeWidth="1.8"
        strokeOpacity="0.8"
        strokeLinecap="round"
      />
      <circle cx="12.8" cy="23.6" r="2.5" style={{ fill: "var(--accent)" }} />
      <circle cx="35.2" cy="23.6" r="2.5" style={{ fill: "var(--accent)" }} />

      {/* The answer node: halo (retrieval reach), filled core (grounded), spark (intelligence) */}
      <circle cx="24" cy="29" r="8.2" fill="none" style={{ stroke: "var(--accent)" }} strokeOpacity="0.3" strokeWidth="1.6" />
      <circle cx="24" cy="29" r="4.9" fill={`url(#${markId})`} />
      <path
        d="M24 26.3 24.81 28.19 26.7 29 24.81 29.81 24 31.7 23.19 29.81 21.3 29 23.19 28.19 Z"
        fill="var(--surface-2)"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export default Logo;