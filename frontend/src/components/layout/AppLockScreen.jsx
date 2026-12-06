/**
 * App-lock screen (U-SEC-13).
 *
 * Shown instead of the shell when the backend reports `features.app_lock`
 * and this tab has no unlock token yet. The passphrase is exchanged for a
 * stateless token (POST /api/auth/unlock); the token lives in sessionStorage
 * so closing the tab re-locks, while navigating around does not.
 */
import { useState } from "react";
import { Lock } from "lucide-react";

import { authApi } from "@/lib/api.js";
import { errorMessage } from "@/hooks/queries.js";
import { Button } from "@/components/ui/Button.jsx";
import { Field, Input } from "@/components/ui/Forms.jsx";
import { Logo } from "@/components/ui/Logo.jsx";

export function AppLockScreen({ onUnlock }) {
  const [passphrase, setPassphrase] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const result = await authApi.unlock(passphrase);
      onUnlock(result?.token ?? "");
    } catch (unlockError) {
      setError(errorMessage(unlockError, "Incorrect passphrase"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid min-h-dvh place-items-center bg-canvas p-4">
      <form onSubmit={submit} className="w-full max-w-sm rounded-2xl border border-line bg-surface p-6 shadow-panel">
        <div className="flex flex-col items-center gap-2 text-center">
          <Logo size={36} title="Browser Intelligence" />
          <h1 className="flex items-center gap-1.5 text-[16px] font-semibold tracking-tight text-ink">
            <Lock className="size-4 text-muted" aria-hidden /> App locked
          </h1>
          <p className="text-[12.5px] leading-relaxed text-muted">
            Enter the passphrase set in <code className="font-mono text-[11.5px]">APP_LOCK_PASSPHRASE</code> to unlock
            this session.
          </p>
        </div>
        <div className="mt-4 space-y-3">
          <Field label="Passphrase" htmlFor="app-lock-passphrase">
            <Input
              id="app-lock-passphrase"
              type="password"
              autoFocus
              value={passphrase}
              onChange={(event) => setPassphrase(event.target.value)}
              placeholder="••••••••"
              autoComplete="current-password"
            />
          </Field>
          {error ? (
            <p role="alert" className="text-[12.5px] text-[color:var(--danger)]">
              {error}
            </p>
          ) : null}
          <Button type="submit" variant="primary" className="w-full" disabled={busy || !passphrase} loading={busy}>
            Unlock
          </Button>
        </div>
      </form>
    </div>
  );
}

export default AppLockScreen;
