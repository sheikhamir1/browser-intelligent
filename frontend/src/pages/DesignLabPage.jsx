/**
 * Design directions preview (dev-only tool, route `/design-lab`).
 *
 * Why this exists: choosing a visual direction from prose descriptions is
 * guesswork. This page renders three candidate directions using the *real*
 * shapes from this app (stat tiles, a citation card, an answer, pipeline steps,
 * nav rows) so a direction can be judged on actual content density rather than
 * on a mood board.
 *
 * Each direction is a CSS scope (`.dir-*` in index.css) that redefines the same
 * local variables, so the markup below is written once and restyled three ways.
 * That is the same mechanism the real themes use - which is the point: whichever
 * direction is picked can become a theme with no component rewrite.
 *
 * The directions are derived from studying how shipping products are built:
 *   A. Linear  - monochrome, hairline borders, tonal elevation, no shadows.
 *   B. Geist   - two-background architecture, mono for data, status dots.
 *   C. Editorial - display type, gradient mesh, bento grid, saturated accent.
 *
 * Decision (U-UX-17, 2026-12-06): B for app chrome + C for landing/empty
 * states - the shipped themes already embody that split (quiet surfaces in
 * the shell, expressive hero on Home). The route is gated off by default
 * (VITE_ENABLE_DESIGN_LAB=true to enable) so dev comparisons don't ship.
 */
import { ArrowRight, Check, Quote, Search, Sparkles } from "lucide-react";

import { cn } from "@/lib/format.js";

/* ------------------------------------------------------------------ data --- */

const STATS = [
  { label: "Documents", value: "20", hint: "pages saved" },
  { label: "Chunks", value: "179", hint: "indexed passages" },
  { label: "Words", value: "45,317", hint: "searchable text" },
  { label: "Vectors", value: "179/179", hint: "chunks embedded" },
];

const SOURCE = {
  n: 1,
  title: "Large Language Models",
  host: "en.wikipedia.org",
  heading: "Large Language Models",
  chunk: "chunk 1",
  snippet:
    "trained on vast text corpora to predict the next token, which gives them broad language ability. Most modern LLMs use the transformer architecture, introduced in the 2017 paper 'Attention Is All You Need'.",
  vector: 68,
  keyword: 50,
  rank: "#1",
};

const STEPS = [
  { n: "01", title: "Save from the browser", body: "Readability strips the chrome and keeps the article." },
  { n: "02", title: "Chunked with context", body: "Passages respect headings, so a chunk carries its section title." },
  { n: "03", title: "Embedded locally", body: "bge-m3 turns every chunk into a 1024-dimension vector." },
];

/* ------------------------------------------------------------- direction A --- */

function DirectionLinear() {
  return (
    <div
      className="dir-linear space-y-4 rounded-xl border p-4"
      style={{ borderColor: "var(--d-line)", background: "var(--d-canvas)" }}
    >
      <div className="flex items-baseline justify-between">
        <div>
          <p className="text-[10px] font-semibold tracking-[0.1em] uppercase" style={{ color: "var(--d-muted)" }}>
            Your corpus right now
          </p>
          <h3 className="mt-1 text-[19px] font-semibold tracking-[-0.02em]" style={{ color: "var(--d-ink)" }}>
            From a saved page to a cited answer
          </h3>
        </div>
        <span className="rounded-md px-2 py-1 text-[11px]" style={{ background: "var(--d-surface)", color: "var(--d-muted)" }}>
          ⌘K
        </span>
      </div>

      {/* Stat row: no shadows, hairline borders, tonal fill. */}
      <div className="grid grid-cols-4 gap-2">
        {STATS.map((stat) => (
          <div key={stat.label} className="rounded-lg border p-2.5" style={{ borderColor: "var(--d-line)", background: "var(--d-surface)" }}>
            <p className="text-[9.5px] font-semibold tracking-[0.08em] uppercase" style={{ color: "var(--d-muted)" }}>
              {stat.label}
            </p>
            <p className="mt-1 text-[17px] font-semibold tabular-nums tracking-[-0.02em]" style={{ color: "var(--d-ink)" }}>
              {stat.value}
            </p>
          </div>
        ))}
      </div>

      {/* Citation card: the surface that had the overlap bug. */}
      <div className="rounded-lg border p-3" style={{ borderColor: "var(--d-line)", background: "var(--d-surface)" }}>
        <div className="flex items-start gap-2">
          <span
            className="grid size-4.5 shrink-0 place-items-center rounded font-mono text-[10px]"
            style={{ background: "var(--d-accent-soft)", color: "var(--d-ink)" }}
          >
            {SOURCE.n}
          </span>
          <div className="min-w-0">
            <p className="text-[12.5px] font-medium" style={{ color: "var(--d-ink)" }}>
              {SOURCE.title}
            </p>
            <p className="mt-0.5 font-mono text-[10px]" style={{ color: "var(--d-muted)" }}>
              {SOURCE.host} · {SOURCE.chunk}
            </p>
          </div>
        </div>
        <p className="mt-2 border-l ps-2 font-mono text-[10.5px] leading-relaxed" style={{ borderColor: "var(--d-line)", color: "var(--d-ink-soft)" }}>
          {SOURCE.snippet.slice(0, 110)}…
        </p>
        <div className="mt-2 flex items-center gap-3 border-t pt-2 text-[10px]" style={{ borderColor: "var(--d-line)", color: "var(--d-muted)" }}>
          <span>VECTOR {SOURCE.vector}%</span>
          <span>KEYWORD {SOURCE.keyword}</span>
          <span>RERANK {SOURCE.rank}</span>
        </div>
      </div>

      <div className="flex gap-2">
        <button
          type="button"
          className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[12px] font-medium"
          style={{ background: "var(--d-accent)", color: "var(--d-accent-ink)" }}
        >
          <Sparkles className="size-3" /> Start a chat
        </button>
        <button
          type="button"
          className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-[12px] font-medium"
          style={{ borderColor: "var(--d-line)", color: "var(--d-ink-soft)" }}
        >
          Open library
        </button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------- direction B --- */

function DirectionGeist() {
  return (
    <div className="dir-geist space-y-3 rounded-xl border p-4" style={{ borderColor: "var(--d-line)", background: "var(--d-canvas)" }}>
      <div className="flex items-center justify-between">
        <h3 className="text-[15px] font-medium tracking-[-0.01em]" style={{ color: "var(--d-ink)" }}>
          Corpus overview
        </h3>
        <span className="flex items-center gap-1.5 text-[11px]" style={{ color: "var(--d-muted)" }}>
          <span className="size-1.5 rounded-full" style={{ background: "var(--d-ok)" }} />
          healthy
        </span>
      </div>

      {/* Two-background architecture: bg-1 rows inside a bg-2 panel. */}
      <div className="overflow-hidden rounded-md border" style={{ borderColor: "var(--d-line)", background: "var(--d-surface-2)" }}>
        {STATS.map((stat, index) => (
          <div
            key={stat.label}
            className="flex items-center justify-between px-3 py-2.5"
            style={{
              background: "var(--d-surface)",
              borderTop: index === 0 ? "none" : `1px solid var(--d-line)`,
            }}
          >
            <span className="text-[12.5px]" style={{ color: "var(--d-ink-soft)" }}>
              {stat.label}
            </span>
            <span className="font-mono text-[12.5px] tabular-nums" style={{ color: "var(--d-ink)" }}>
              {stat.value}
            </span>
          </div>
        ))}
      </div>

      {/* Source row: status dot instead of pill, mono for all data. */}
      <div className="rounded-md border p-2.5" style={{ borderColor: "var(--d-line)", background: "var(--d-surface)" }}>
        <div className="flex items-center gap-2">
          <span className="font-mono text-[11px]" style={{ color: "var(--d-muted)" }}>
            [{SOURCE.n}]
          </span>
          <span className="min-w-0 flex-1 truncate text-[12.5px]" style={{ color: "var(--d-ink)" }}>
            {SOURCE.title}
          </span>
          <span className="font-mono text-[10.5px]" style={{ color: "var(--d-muted)" }}>
            {SOURCE.vector}%
          </span>
        </div>
        <p className="mt-1.5 font-mono text-[10.5px] leading-relaxed" style={{ color: "var(--d-ink-soft)" }}>
          {SOURCE.snippet.slice(0, 96)}…
        </p>
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[12px] font-medium"
          style={{ background: "var(--d-accent)", color: "var(--d-accent-ink)" }}
        >
          New page
        </button>
        <span className="font-mono text-[10.5px]" style={{ color: "var(--d-muted)" }}>
          v2.0.0 · 1024d
        </span>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------- direction C --- */

function DirectionEditorial() {
  return (
    // `dir-bold` is on the OUTER wrapper so every descendant resolves the
    // --d-* variables. It was previously on the hero only, which left the bento
    // cards with no --d-surface (transparent) and near-white ink on a light
    // page - the whole direction rendered unreadable.
    <div className="dir-bold space-y-4">
      {/* Gradient mesh hero, editorial display type. The canvas fill matters:
          --d-ink is near-white, so it needs a dark base under the mesh. */}
      <div
        className="relative overflow-hidden rounded-xl border p-5"
        style={{ borderColor: "var(--d-line)", background: "var(--d-canvas)" }}
      >
        <div className="pointer-events-none absolute inset-0" style={{ background: "var(--d-mesh)" }} aria-hidden />
        <div className="relative">
          <span
            className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[9.5px] font-semibold tracking-[0.12em] uppercase backdrop-blur"
            style={{ borderColor: "var(--d-line)", background: "var(--d-chip)", color: "var(--d-ink-soft)" }}
          >
            <Sparkles className="size-2.5" /> Local RAG
          </span>
          <h3 className="mt-3 text-[30px] leading-[1.03] font-semibold tracking-[-0.03em]" style={{ color: "var(--d-ink)" }}>
            Save the web.
            <br />
            <span
              style={{
                backgroundImage: "var(--d-grad)",
                WebkitBackgroundClip: "text",
                backgroundClip: "text",
                color: "transparent",
              }}
            >
              Ask it anything.
            </span>
          </h3>
          <p className="mt-2 max-w-sm text-[12px] leading-relaxed" style={{ color: "var(--d-muted)" }}>
            Grounded answers with citations back to the exact passage.
          </p>
        </div>
      </div>

      {/* Bento: one wide feature card, then two supporting cards. */}
      <div className="grid grid-cols-2 gap-2">
        {STEPS.map((step, index) => (
          <div
            key={step.n}
            className={cn("relative overflow-hidden rounded-xl border p-3", index === 0 && "col-span-2")}
            style={{ borderColor: "var(--d-line)", background: "var(--d-surface)" }}
          >
            <div className="absolute inset-x-0 top-0 h-px" style={{ background: "var(--d-grad)" }} aria-hidden />
            <span className="font-mono text-[9.5px]" style={{ color: "var(--d-muted)" }}>
              {step.n}
            </span>
            <p className="mt-1 text-[12.5px] font-semibold" style={{ color: "var(--d-ink)" }}>
              {step.title}
            </p>
            <p className="mt-1 text-[10.5px] leading-relaxed" style={{ color: "var(--d-muted)" }}>
              {step.body}
            </p>
          </div>
        ))}
      </div>

      <div className="flex gap-2">
        <button
          type="button"
          className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-[12px] font-semibold shadow-lg"
          style={{ backgroundImage: "var(--d-grad)", color: "var(--d-accent-ink)" }}
        >
          Start a new chat <ArrowRight className="size-3" />
        </button>
        <button
          type="button"
          className="inline-flex items-center gap-1.5 rounded-lg border px-3.5 py-2 text-[12px] font-medium"
          style={{ borderColor: "var(--d-line)", color: "var(--d-ink-soft)" }}
        >
          <Search className="size-3" /> Search the corpus
        </button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ page --- */

const DIRECTIONS = [
  {
    id: "linear",
    name: "A · Linear precision",
    summary: "Monochrome, hairline borders, tonal elevation, no shadows. Dense but airy. The operator-tool default of the 2020s.",
    traits: ["No shadows — depth from fill steps", "Hairline 1px borders", "Single accent, used sparingly", "8px radii, 510-weight headings"],
    render: <DirectionLinear />,
  },
  {
    id: "geist",
    name: "B · Geist console",
    summary: "Two-background architecture with mono for every non-prose value. Rows instead of cards. Status as a dot, never a pill.",
    traits: ["bg-1 / bg-2 layering", "Mono + tabular numerals for data", "Status dots, not badges", "44px list rows"],
    render: <DirectionGeist />,
  },
  {
    id: "bold",
    name: "C · Editorial bold",
    summary: "Display type, gradient mesh, bento grid, saturated accent. Loudest of the three — best fit for a landing page, heavier for dense panels.",
    traits: ["30px+ display headings", "Gradient mesh + gradient text", "Bento grid layout", "Shadow + glow on primary CTA"],
    render: <DirectionEditorial />,
  },
];

export function DesignLabPage() {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-canvas px-4 py-6 sm:px-6">
      <div className="mx-auto w-full max-w-[1500px]">
        <header className="mb-6">
          <h1 className="display text-2xl">Design directions</h1>
          <p className="mt-1.5 max-w-2xl text-[13px] leading-relaxed text-muted">
            Three directions rendered with this project&apos;s real components at real density. Pick one and it becomes
            the app&apos;s token layer — the markup does not change. Each panel below redefines only CSS variables.
          </p>
        </header>

        <div className="grid gap-5 xl:grid-cols-3">
          {DIRECTIONS.map((direction) => (
            <section key={direction.id} className="flex flex-col gap-3">
              <div className="panel p-3.5">
                <h2 className="text-[13.5px] font-semibold">{direction.name}</h2>
                <p className="mt-1 text-[11.5px] leading-relaxed text-muted">{direction.summary}</p>
                <ul className="mt-2 space-y-1">
                  {direction.traits.map((trait) => (
                    <li key={trait} className="flex items-start gap-1.5 text-[11px] text-ink-soft">
                      <Check className="mt-0.5 size-3 shrink-0 text-[color:var(--brand)]" aria-hidden />
                      {trait}
                    </li>
                  ))}
                </ul>
              </div>
              {direction.render}
            </section>
          ))}
        </div>

        <section className="panel mt-6 p-4">
          <div className="flex items-start gap-2.5">
            <Quote className="mt-0.5 size-4 shrink-0 text-muted" aria-hidden />
            <div>
              <h2 className="text-[13px] font-semibold">How to choose</h2>
              <p className="mt-1 text-[12px] leading-relaxed text-muted">
                A and B are built for the dense three-panel screens (chat, library, dashboard) — they stay legible when
                four rails compete for attention. C is built for the landing page and the empty states. The strongest
                result is usually <span className="font-medium text-ink-soft">B for the app chrome and C for the landing
                page</span>, which is what most modern SaaS products actually ship: quiet tool, expressive marketing.
              </p>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}

export default DesignLabPage;
