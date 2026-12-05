/**
 * "Where settings live" explainer (U-UX-08).
 *
 * Settings own three different storage levels, and the #1 confusion is a
 * change that "didn't stick": browser preferences reset with the browser,
 * provider switches reset on backend restart, and only `.env` is permanent.
 * This card says which is which, in plain language, before the cards that
 * embody them - so a lost setting reads as expected behaviour, not a bug.
 */
import { Badge } from "@/components/ui/Button.jsx";
import { Card, CardBody, CardHeader } from "@/components/ui/Surfaces.jsx";

const LEVELS = [
  {
    badge: "this browser",
    tone: "brand",
    title: "Interface & per-question choices",
    body: "Theme, language, streaming/debug toggles, and your retrieval overrides. Saved in this browser only (localStorage) - a different browser or device starts from defaults. Chat overrides can also be pinned to one conversation from the chat panel.",
  },
  {
    badge: "this run",
    tone: "warn",
    title: "Provider & model switches",
    body: "Applying a provider/model in the cards below changes the running backend immediately, but nothing is written to disk: restart the backend and it re-reads .env. Copy the values into .env to keep them permanently.",
  },
  {
    badge: ".env file",
    tone: "neutral",
    title: "Server defaults & keys",
    body: "Chunking, limits, default providers/models, and API keys live in the backend's .env file (see Server defaults below). Edit .env, then restart the backend. Embedding changes also need a re-index.",
  },
];

export function WhereSettingsLive() {
  return (
    <Card>
      <CardHeader
        title="Where settings live"
        subtitle="Three places, three lifetimes. If a change seems to vanish, it is usually one of these levels resetting - this card says which."
      />
      <CardBody>
        <ul className="grid gap-3 md:grid-cols-3">
          {LEVELS.map((level) => (
            <li key={level.badge} className="rounded-xl border border-line bg-surface-2 px-3 py-2.5">
              <span className="flex items-center gap-1.5">
                <Badge tone={level.tone}>{level.badge}</Badge>
                <span className="text-[12.5px] font-semibold text-ink">{level.title}</span>
              </span>
              <p className="mt-1.5 text-[12px] leading-relaxed text-muted">{level.body}</p>
            </li>
          ))}
        </ul>
      </CardBody>
    </Card>
  );
}

export default WhereSettingsLive;
