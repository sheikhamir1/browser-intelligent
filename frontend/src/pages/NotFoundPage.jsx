/**
 * Global 404 page (U-UX-06).
 *
 * Unknown routes land here instead of a blank shell: what exists, where to go,
 * and the path that missed - so a mistyped or stale link is recoverable in one
 * click without hunting the sidebar.
 */
import { useLocation, useNavigate } from "react-router-dom";
import { Compass, Library, MessageSquare } from "lucide-react";

import { Button } from "@/components/ui/Button.jsx";
import { EmptyState } from "@/components/ui/Surfaces.jsx";

export function NotFoundPage() {
  const navigate = useNavigate();
  const location = useLocation();
  return (
    <div className="grid min-h-0 flex-1 place-items-center p-6">
      <EmptyState
        icon={Compass}
        title="That page does not exist"
        description={
          <>
            <span className="font-mono">{location.pathname}</span> is not a route. The app knows /chat, /library,
            /search, /dashboard, /settings and /docs.
          </>
        }
        action={
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button variant="primary" size="sm" onClick={() => navigate("/")}>
              Go home
            </Button>
            <Button variant="secondary" size="sm" icon={<MessageSquare className="size-3.5" aria-hidden />} onClick={() => navigate("/chat")}>
              Open chat
            </Button>
            <Button variant="ghost" size="sm" icon={<Library className="size-3.5" aria-hidden />} onClick={() => navigate("/library")}>
              Open library
            </Button>
          </div>
        }
      />
    </div>
  );
}

export default NotFoundPage;
