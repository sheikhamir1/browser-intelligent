/**
 * The Browser Intelligence mark.
 *
 * A browser window holding a three-node knowledge graph: the two outline nodes
 * are retrieved passages, the filled node is the one an answer is grounded in.
 * One composition for every surface - the sidebar, the home hero, the favicon
 * (`public/logo.svg` rasterizes the same geometry for the extension icons).
 *
 * The badge is a fixed deep ink so the mark reads as an app icon against a light
 * sidebar (the VS Code / Linear convention), while the ring keeps it legible on
 * a dark one. Gradient ids are per-instance: the same mark can appear twice on a
 * page without colliding ids.
 */
import { useId } from "react";

export function Logo({ className, size = 36, title = "Browser Intelligence" }) {
  const uid = useId().replace(/:/g, "");
  const badgeId = `bi-logo-badge-${uid}`;
  const markId = `bi-logo-mark-${uid}`;

  return (
    <svg viewBox="0 0 48 48" width={size} height={size} className={className} role="img" aria-label={title} focusable="false">
      <title>{title}</title>
      <defs>
        <linearGradient id={badgeId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#111c31" />
          <stop offset="1" stopColor="#020617" />
        </linearGradient>
        <linearGradient id={markId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" style={{ stopColor: "var(--brand)" }} />
          <stop offset="1" style={{ stopColor: "var(--accent)" }} />
        </linearGradient>
      </defs>

      {/* App-icon badge */}
      <rect x="2.5" y="2.5" width="43" height="43" rx="13" fill={`url(#${badgeId})`} />
      <rect x="2.5" y="2.5" width="43" height="43" rx="13" fill="none" style={{ stroke: "var(--brand)" }} strokeOpacity="0.35" strokeWidth="1.5" />

      {/* Browser window */}
      <rect x="12" y="11.5" width="24" height="25" rx="4.5" fill="none" stroke={`url(#${markId})`} strokeWidth="2.4" />
      <path d="M12 18.5h24" stroke={`url(#${markId})`} strokeWidth="1.8" strokeOpacity="0.5" strokeLinecap="round" />

      {/* Knowledge graph, with the grounded passage filled */}
      <path
        d="M18.6 25.2 28.4 23.2M18.6 25.2 22.6 30.8M28.4 23.2 22.6 30.8"
        style={{ stroke: "var(--accent)" }}
        strokeWidth="1.5"
        strokeOpacity="0.75"
        strokeLinecap="round"
      />
      <circle cx="18.6" cy="25.2" r="1.9" style={{ fill: "var(--accent)" }} />
      <circle cx="28.4" cy="23.2" r="1.9" style={{ fill: "var(--accent)" }} />
      <circle cx="22.6" cy="30.8" r="2.8" fill={`url(#${markId})`} />
    </svg>
  );
}

export default Logo;