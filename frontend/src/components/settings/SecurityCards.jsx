/**
 * Settings security cards (F-SAFE-05 env check, F-SAFE-02 never-save list).
 *
 * Both are server-backed: the env findings are recomputed from the live
 * `.env` on every fetch, and the do-not-save patterns are enforced by the
 * backend on every save (web, bulk and extension alike).
 */
import { useState } from "react";
import { EyeOff, KeyRound, RefreshCw, ShieldCheck, Sparkles, Trash2, X } from "lucide-react";

import { cn } from "@/lib/format.js";
import { Badge, Button, IconButton } from "@/components/ui/Button.jsx";
import { Field, Input } from "@/components/ui/Forms.jsx";
import { Card, CardBody, CardHeader, EmptyState, ErrorState, SkeletonRows } from "@/components/ui/Surfaces.jsx";
import {
  errorMessage,
  useAddNeverSaveRule,
  useCheckNeverSave,
  useEnvCheck,
  useLoadSample,
  useNeverSaveRules,
  useRemoveNeverSaveRule,
  useRemoveSample,
  useSampleStatus,
} from "@/hooks/queries.js";

export function EnvSecurityCard() {
  const envCheck = useEnvCheck();
  const findings = envCheck.data?.findings ?? [];
  const summary = envCheck.data?.summary;

  return (
    <Card>
      <CardHeader
        icon={<KeyRound className="size-4" aria-hidden />}
        title="Local security check"
        subtitle="Secrets sanity for the .env this backend is actually using — re-run any time; the same findings are logged at startup."
        actions={
          <Button size="sm" variant="ghost" icon={<RefreshCw className="size-3.5" />} onClick={() => void envCheck.refetch()} loading={envCheck.isFetching}>
            Re-run
          </Button>
        }
      />
      <CardBody>
        {envCheck.isLoading ? (
          <SkeletonRows rows={3} />
        ) : envCheck.isError ? (
          <ErrorState title="Could not run the security check" error={errorMessage(envCheck.error)} onRetry={() => envCheck.refetch()} />
        ) : findings.length ? (
          <>
            <p className="mb-2 flex flex-wrap items-center gap-1.5 text-[12.5px] text-ink-soft">
              <Badge tone={summary?.error ? "danger" : "warn"}>
                {summary?.error ? `${summary.error} error(s)` : ""}{summary?.error && summary?.warn ? " · " : ""}{summary?.warn ? `${summary.warn} warning(s)` : ""}
              </Badge>
              <span className="text-muted">
                {envCheck.data?.local_only ? "Backend is loopback-only." : `Backend binds ${envCheck.data?.backend_host ?? "?"}, reachable from your network.`}
              </span>
            </p>
            <ul className="space-y-1.5">
              {findings.map((finding) => (
                <li key={finding.id} className="rounded-xl border border-line bg-surface-2 px-3 py-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={finding.severity === "error" ? "danger" : "warn"}>{finding.severity}</Badge>
                    <span className="text-[12.5px] font-medium text-ink">{finding.title}</span>
                  </div>
                  <p className="mt-1 text-[11.5px] leading-relaxed text-muted">{finding.detail}</p>
                  <p className="mt-0.5 font-mono text-[11.5px] text-[color:var(--brand)]">Fix: {finding.fix}</p>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <div className="flex items-start gap-2.5 rounded-xl border border-line bg-surface-2 px-3 py-2.5">
            <ShieldCheck className="mt-0.5 size-4 shrink-0 text-[color:var(--ok)]" aria-hidden />
            <p className="text-[12.5px] leading-relaxed text-ink-soft">
              All checks passed — no weak passwords, no leftover example secrets, and the backend is{" "}
              {envCheck.data?.local_only ? "bound to this machine only." : "reachable from your network (see the header badge)."}
            </p>
          </div>
        )}
      </CardBody>
    </Card>
  );
}

/**
 * Sample dataset (F-USR-06): six starter documents so search/chat are
 * explorable before saving anything real. Load is refresh-in-place;
 * Remove deletes only the sample documents.
 */
export function SampleDataCard() {
  const status = useSampleStatus();
  const loadSample = useLoadSample();
  const removeSample = useRemoveSample();
  const loaded = status.data?.loaded ?? 0;
  const available = status.data?.available ?? 0;

  return (
    <Card>
      <CardHeader
        icon={<Sparkles className="size-4" aria-hidden />}
        title="Sample dataset"
        subtitle="Six readable starter documents (tagged “sample”) so search and chat have something to work with before you save your first real page."
      />
      <CardBody className="space-y-3">
        <p className="text-[12.5px] text-ink-soft">
          {status.isLoading
            ? "Checking…"
            : loaded > 0
              ? `${loaded} sample document(s) currently in your library.`
              : "No sample documents loaded right now."}
          {available ? ` The dataset has ${available} documents.` : ""}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="secondary"
            icon={<Sparkles className="size-3.5" />}
            loading={loadSample.isPending}
            onClick={() => loadSample.mutate()}
          >
            {loaded > 0 ? "Refresh sample dataset" : "Load sample dataset"}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            icon={<Trash2 className="size-3.5" />}
            loading={removeSample.isPending}
            disabled={loaded === 0}
            onClick={() => removeSample.mutate()}
          >
            Remove sample documents
          </Button>
        </div>
      </CardBody>
    </Card>
  );
}

export function NeverSaveCard() {
  const rules = useNeverSaveRules();
  const addRule = useAddNeverSaveRule();
  const removeRule = useRemoveNeverSaveRule();
  const check = useCheckNeverSave();
  const [draft, setDraft] = useState("");
  const [probe, setProbe] = useState("");
  const [probeResult, setProbeResult] = useState(null);

  const submit = (event) => {
    event.preventDefault();
    const pattern = draft.trim();
    if (!pattern) return;
    addRule.mutate(pattern, { onSuccess: () => setDraft("") });
  };

  const runCheck = (event) => {
    event.preventDefault();
    const url = probe.trim();
    if (!url) return;
    check.mutate(url, { onSuccess: (data) => setProbeResult(data) });
  };

  return (
    <Card>
      <CardHeader
        icon={<EyeOff className="size-4" aria-hidden />}
        title="Never save these sites"
        subtitle="Pages from these hosts can never be saved here (web, bulk or extension). Everything else is unaffected."
      />
      <CardBody className="space-y-3">
        <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
          <div className="min-w-[220px] flex-1">
            <Field label="Host pattern" hint="bank.example.com, or *.internal.example.com for a whole subdomain family.">
              <Input
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                placeholder="bank.example.com"
                aria-label="Host pattern to block"
              />
            </Field>
          </div>
          <Button type="submit" size="sm" variant="secondary" icon={<EyeOff className="size-3.5" />} loading={addRule.isPending}>
            Add to never-save list
          </Button>
        </form>

        {rules.isLoading ? (
          <SkeletonRows rows={2} />
        ) : rules.isError ? (
          <ErrorState title="Could not load the do-not-save list" error={errorMessage(rules.error)} onRetry={() => rules.refetch()} />
        ) : !rules.data?.items?.length ? (
          <EmptyState
            icon={EyeOff}
            title="Nothing is blocked"
            description="Add a host above and saves from it will be refused everywhere — this page, bulk save, and the extension."
          />
        ) : (
          <ul className="space-y-1.5">
            {rules.data.items.map((rule) => (
              <li
                key={rule.id}
                className="flex items-center gap-2 rounded-xl border border-line bg-surface-2 px-3 py-2"
              >
                <EyeOff className="size-3.5 shrink-0 text-muted" aria-hidden />
                <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-ink">{rule.pattern}</span>
                <IconButton
                  label={`Remove ${rule.pattern} from the never-save list`}
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => removeRule.mutate(rule.id)}
                >
                  <X className="size-3.5" />
                </IconButton>
              </li>
            ))}
          </ul>
        )}

        <form onSubmit={runCheck} className="flex flex-wrap items-end gap-2 border-t border-line pt-3">
          <div className="min-w-[220px] flex-1">
            <Field label="Test a URL" hint="Checks whether a page would be refused right now.">
              <Input
                value={probe}
                onChange={(event) => { setProbe(event.target.value); setProbeResult(null); }}
                placeholder="https://bank.example.com/login"
                aria-label="URL to test against the never-save list"
              />
            </Field>
          </div>
          <Button type="submit" size="sm" variant="ghost" loading={check.isPending}>
            Test
          </Button>
        </form>
        {probeResult ? (
          <p
            className={cn(
              "rounded-lg border px-3 py-2 text-[12.5px]",
              probeResult.blocked
                ? "border-[color:color-mix(in_oklab,var(--danger)_45%,transparent)] bg-[color:var(--danger-soft)] text-ink"
                : "border-line bg-surface-2 text-ink-soft",
            )}
          >
            {probeResult.blocked
              ? `Blocked — “${probeResult.host}” matches “${probeResult.pattern}”. Saves from it will be refused.`
              : "Allowed — this host is not on your never-save list."}
          </p>
        ) : null}
      </CardBody>
    </Card>
  );
}
