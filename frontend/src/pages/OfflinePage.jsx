/**
 * Server-unreachable page (U-UX-06).
 *
 * Shown in place of the routed page when the health probe has failed after
 * retries: says exactly what is wrong (frontend fine, API not answering),
 * what to check, and offers a retry - instead of every screen showing its
 * own partial error at once, which reads as five unrelated failures.
 */
import { WifiOff } from "lucide-react";

import { Button } from "@/components/ui/Button.jsx";
import { EmptyState } from "@/components/ui/Surfaces.jsx";

export function OfflinePage({ onRetry }) {
  return (
    <div className="grid min-h-0 flex-1 place-items-center p-6">
      <EmptyState
        icon={WifiOff}
        tone="danger"
        title="Server unreachable"
        description={
          <>
            The app cannot reach its backend API right now. Check that the backend terminal is running
            (<span className="font-mono">uvicorn app.main:app --port 8001</span>) and that Postgres/Ollama are up,
            then try again. Your saved library is safe — this is only a connection problem.
          </>
        }
        action={
          <Button variant="primary" size="sm" onClick={onRetry}>
            Try again
          </Button>
        }
      />
    </div>
  );
}

export default OfflinePage;
