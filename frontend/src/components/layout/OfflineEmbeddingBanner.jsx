/**
 * Offline-embeddings banner (U-UX-02).
 *
 * When the embedding arm is the keyless `local` hashed fallback, retrieval is
 * lexical only - answers quietly get weaker and the only signal used to be a
 * log line nobody sees. This persistent strip (dismissible for the session)
 * says so in the shell, on every screen, with the way out: pick a real
 * embedding provider in Settings (Ollama BGE-M3 is the deployment standard).
 */
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { TriangleAlert, X } from "lucide-react";

import { useConfig } from "@/hooks/queries.js";
import { IconButton } from "@/components/ui/Button.jsx";
import { useI18n } from "@/lib/i18n.js";

export function isOfflineEmbeddings(config) {
  const embedding = config?.providers?.embedding;
  if (embedding?.provider === "local" || embedding?.provider === "hash" || embedding?.provider === "hashed") return true;
  const space = config?.providers?.vector_space ?? config?.vector_space;
  return typeof space === "string" && space.startsWith("local:");
}

export function OfflineEmbeddingBanner() {
  const config = useConfig().data;
  const { t } = useI18n();
  const navigate = useNavigate();
  const [dismissed, setDismissed] = useState(false);

  if (dismissed || !isOfflineEmbeddings(config)) return null;

  return (
    <div
      role="status"
      className="flex shrink-0 items-center gap-2 border-b border-[color:color-mix(in_oklab,var(--warn)_45%,transparent)] bg-[color:var(--warn-soft)] px-3 py-1.5 text-[12.5px] text-ink-soft sm:px-4"
    >
      <TriangleAlert className="size-4 shrink-0 text-[color:var(--warn)]" aria-hidden />
      <p className="min-w-0 flex-1">
        <strong className="font-semibold text-ink">{t("offlineEmbeddingsTitle")}</strong> — {t("offlineEmbeddingsBody")}{" "}
        <button
          type="button"
          onClick={() => navigate("/settings")}
          className="font-medium text-[color:var(--brand)] underline-offset-2 transition-colors hover:underline"
        >
          {t("offlineEmbeddingsAction")}
        </button>
      </p>
      <IconButton label={t("dismissOfflineWarning")} size="icon-sm" variant="ghost" onClick={() => setDismissed(true)}>
        <X className="size-3.5" aria-hidden />
      </IconButton>
    </div>
  );
}

export default OfflineEmbeddingBanner;
