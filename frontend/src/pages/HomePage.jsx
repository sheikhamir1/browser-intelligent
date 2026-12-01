/**
 * HomePage — the product home of Browser Intelligence.
 *
 * This is the first surface a user sees, and it has two jobs:
 *   1. explain what the product is and what the whole system does (capture →
 *      chunk → embed → retrieve → answer), the way a SaaS home explains itself;
 *   2. route people into the app, with a card per section and live numbers from
 *      the running backend so the page describes *your* corpus, not a demo.
 *
 * The app sidebar stays on this page on purpose: this is a local-first tool with
 * no auth wall, so the home lives inside the app shell rather than behind a
 * separate marketing site (the Open WebUI / Consensus pattern). A top bar here
 * would only duplicate the sidebar's five tabs.
 *
 * Layout: hero (claim + CTA + live stack) → how it works → features →
 * what's inside (the product map) → quick start.
 */
import { useNavigate } from "react-router-dom";
import {
  ArrowRight,
  Boxes,
  BrainCircuit,
  Database,
  FileStack,
  LayoutDashboard,
  Layers,
  MessageSquare,
  ScanText,
  Search,
  Sparkles,
  Zap,
} from "lucide-react";
import { motion } from "framer-motion";

import { cn, number as fmtNumber } from "@/lib/format.js";
import { Badge, Button } from "@/components/ui/Button.jsx";
import { Logo } from "@/components/ui/Logo.jsx";
import { Card, SkeletonRows } from "@/components/ui/Surfaces.jsx";
import { useDocumentSummary, useHealth } from "@/hooks/queries.js";

/** The pipeline, in the order a page travels through the system. */
const PIPELINE = [
  {
    step: "01",
    icon: Boxes,
    title: "Save from the browser",
    description: "The Chrome extension captures the page, or you paste text straight into the New page dialog. Readability strips the chrome and keeps the article.",
  },
  {
    step: "02",
    icon: FileStack,
    title: "Chunked with context",
    description: "Text is split into overlapping passages that respect headings, so a chunk carries its section title instead of an orphaned paragraph.",
  },
  {
    step: "03",
    icon: BrainCircuit,
    title: "Embedded locally",
    description: "bge-m3 runs in Ollama and turns every chunk into a 1024-dimension vector, stored in Postgres with pgvector on your machine.",
  },
  {
    step: "04",
    icon: Layers,
    title: "Retrieved hybrid",
    description: "Vector and keyword search run in parallel, fused with reciprocal rank fusion, then an optional cross-encoder reranks the shortlist for precision.",
  },
  {
    step: "05",
    icon: MessageSquare,
    title: "Answered with citations",
    description: "Ollama generates from the top passages only, and every claim links back to the exact chunk it came from — inspectable, not a black box.",
  },
];

/** The feature story, one card each. */
const FEATURES = [
  {
    icon: MessageSquare,
    title: "Ask with citations",
    description: "Ask questions over your saved pages. Every answer cites the exact passage it came from — no guessing.",
  },
  {
    icon: LayoutDashboard,
    title: "Know your corpus",
    description: "Dashboard shows document count, chunks, embedding dimension, provider health and job activity at a glance.",
  },
  {
    icon: Search,
    title: "Hybrid retrieval",
    description: "Vector + keyword search fused with reciprocal rank fusion, plus an optional cross-encoder reranker for precision.",
  },
  {
    icon: Boxes,
    title: "Save anything",
    description: "Save web pages, notes and documents from the Chrome extension or paste text directly. Everything is chunked and embedded.",
  },
  {
    icon: Zap,
    title: "Local-first",
    description: "Runs on your machine with Ollama. Your corpus stays in local Postgres — nothing leaves your laptop unless you want it to.",
  },
  {
    icon: ScanText,
    title: "Private by design",
    description: "No accounts, no cloud sync, no tracking. Bind to localhost, bind your embeddings, keep your reading history yours.",
  },
];

/** One card per section: what is actually inside each tab. */
const SECTIONS = [
  {
    to: "/chat",
    icon: MessageSquare,
    title: "Chat",
    blurb: "Threaded questions over your corpus, with the source rail beside every answer and a retrieval-settings panel for the knobs.",
  },
  {
    to: "/library",
    icon: Boxes,
    title: "Library",
    blurb: "Every saved page: search, filter by status, tag with the facets panel, inspect chunks and embeddings, re-index or delete in bulk.",
  },
  {
    to: "/search",
    icon: Search,
    title: "Retrieval lab",
    blurb: "Query the index directly — vector, keyword or hybrid — and see scores, timing and which arm matched before any model is involved.",
  },
  {
    to: "/dashboard",
    icon: LayoutDashboard,
    title: "Dashboard",
    blurb: "Corpus and pipeline health: documents, chunks, word counts, provider probes and live ingest jobs with per-stage progress.",
  },
  {
    to: "/settings",
    icon: Database,
    title: "Settings",
    blurb: "Interface and retrieval defaults — models, top_k, reranking, similarity floor, streaming and theme — with provider probes on demand.",
  },
];

const QUICK_ACTIONS = [
  { label: "New chat", icon: MessageSquare, desc: "Ask a question with citations", to: "/chat", primary: true },
  { label: "Library", icon: Boxes, desc: "Browse saved pages", to: "/library", primary: false },
  { label: "Retrieval lab", icon: Search, desc: "Test hybrid search", to: "/search", primary: false },
  { label: "Dashboard", icon: LayoutDashboard, desc: "Corpus health", to: "/dashboard", primary: false },
];

export function HomePage() {
  const navigate = useNavigate();
  const health = useHealth();
  const summary = useDocumentSummary();

  const checks = health.data?.checks;
  const database = checks?.database;
  const embeddings = checks?.embeddings;
  const llm = checks?.llm;
  const stackReady = Boolean(health.data);

  // Live corpus numbers, straight from the running backend.
  const corpus = [
    { label: "Documents", value: summary.data ? fmtNumber(summary.data.documents) : "—", hint: "pages saved" },
    { label: "Chunks", value: summary.data ? fmtNumber(summary.data.chunks) : "—", hint: "indexed passages" },
    { label: "Words", value: summary.data?.words_total != null ? fmtNumber(summary.data.words_total) : "—", hint: "searchable text" },
    {
      label: "Vectors",
      value: summary.data ? `${fmtNumber(summary.data.chunks_embedded)}/${fmtNumber(summary.data.chunks)}` : "—",
      hint: "chunks embedded",
    },
  ];

  // Backend trouble shows as an "offline" badge, not a toast: a landing page
  // should never shout at you on load.

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-canvas text-ink selection:bg-accent-soft selection:text-accent-ink">
      {/* ================= HERO ================= */}
      <section className="relative overflow-hidden border-b border-line bg-gradient-to-b from-canvas via-surface to-canvas/50">
        <div className="absolute top-[-10%] left-[-10%] size-[600px] rounded-full bg-brand/20 blur-[120px] animate-blob" aria-hidden />
        <div className="absolute right-[-10%] bottom-[-10%] size-[500px] rounded-full bg-accent/20 blur-[120px] animate-blob" style={{ animationDelay: "-2s" }} aria-hidden />
        <div className="absolute top-[20%] right-[15%] size-[400px] rounded-full bg-info/10 blur-[100px]" aria-hidden />

        <div className="relative z-10 mx-auto max-w-5xl px-4 py-16 sm:py-24 lg:px-6">
          <div className="text-center">
            <div className="inline-flex items-center gap-2 rounded-full border border-line bg-surface-2 px-3 py-1 text-[11px] font-medium tracking-wider text-muted uppercase">
              <Logo size={16} title="Browser Intelligence" />
              Browser Intelligence RAG
            </div>
            <h1 className="mt-6 text-4xl font-bold tracking-tight text-ink leading-[1.1] sm:text-6xl">
              <span className="block">Save the web. Ask it</span>
              <span className="block text-transparent bg-clip-text bg-gradient-to-r from-brand via-accent to-info">questions.</span>
            </h1>
            <p className="mx-auto mt-4 max-w-2xl text-lg leading-relaxed text-muted sm:text-xl">
              A personal, local-first knowledge base. Save pages from your browser, embed them with
              <span className="font-medium text-ink"> bge-m3</span>, and get grounded answers with
              <span className="font-medium text-ink"> citations back to the exact passage.</span>
            </p>

            <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
              <Button
                variant="primary"
                size="lg"
                icon={<Sparkles className="size-5" />}
                onClick={() => navigate("/chat")}
                className="shadow-lg shadow-brand/25 hover:shadow-brand/40"
              >
                Start a new chat
              </Button>
              <Button variant="outline" size="lg" icon={<Boxes className="size-5" />} onClick={() => navigate("/library")}>
                Open library
              </Button>
            </div>

            <div className="mt-10 flex flex-wrap items-center justify-center gap-x-6 gap-y-2 text-[12px] text-muted">
              <span className="flex items-center gap-1.5">
                <span className="size-1.5 rounded-full bg-ok" aria-hidden />
                Local-first
              </span>
              <span aria-hidden>·</span>
              <span className="flex items-center gap-1.5">
                <span className="size-1.5 rounded-full bg-ok" aria-hidden />
                No accounts
              </span>
              <span aria-hidden>·</span>
              <span className="flex items-center gap-1.5">
                <span className="size-1.5 rounded-full bg-ok" aria-hidden />
                100% offline capable
              </span>
            </div>

            {/* Live stack: this page describes your machine, not a demo. */}
            <div className="mx-auto mt-10 max-w-2xl">
              {health.isLoading ? (
                <SkeletonRows rows={2} className="mx-auto max-w-md" />
              ) : (
                <Card className="flex flex-wrap items-center justify-center gap-x-5 gap-y-2 px-4 py-3 text-left">
                  <Badge tone={stackReady && checks?.database?.ok ? "ok" : "danger"}>
                    {checks?.database?.ok ? "Backend healthy" : "Backend offline"}
                  </Badge>
                  <span className="flex items-center gap-1.5 text-[12px] text-muted">
                    <BrainCircuit className="size-3.5 text-brand" aria-hidden />
                    Embeddings
                    <span className="font-mono text-ink">
                      {embeddings?.model ?? "—"}
                      {embeddings?.dimension ? ` · ${embeddings.dimension}d` : ""}
                    </span>
                  </span>
                  <span className="flex items-center gap-1.5 text-[12px] text-muted">
                    <MessageSquare className="size-3.5 text-brand" aria-hidden />
                    Chat model
                    <span className="font-mono text-ink">{llm?.model ?? "—"}</span>
                  </span>
                  <span className="flex items-center gap-1.5 text-[12px] text-muted">
                    <Database className="size-3.5 text-brand" aria-hidden />
                    pgvector <span className="font-mono text-ink">{database?.pgvector ?? "—"}</span>
                  </span>
                </Card>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* ================= LIVE CORPUS ================= */}
      <section className="mx-auto w-full max-w-6xl px-4 py-10 sm:px-6">
        <div className="mb-4 flex items-end justify-between gap-4">
          <div>
            <h2 className="text-[11px] font-bold tracking-wider text-muted uppercase">Your corpus right now</h2>
            <p className="mt-1 text-[13px] text-muted">Counted live from the local database.</p>
          </div>
          <Button size="sm" variant="ghost" icon={<LayoutDashboard className="size-3.5" />} onClick={() => navigate("/dashboard")}>
            Dashboard
          </Button>
        </div>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {corpus.map((stat) => (
            <Card key={stat.label} className="p-5 transition-colors hover:border-brand/40">
              <p className="text-[11px] font-semibold tracking-wide text-muted uppercase">{stat.label}</p>
              <p className="mt-1 text-2xl font-bold text-ink">{summary.isLoading ? "—" : stat.value}</p>
              <p className="mt-0.5 text-[11px] text-muted">{stat.hint}</p>
            </Card>
          ))}
        </div>
      </section>

      {/* ================= HOW IT WORKS ================= */}
      <section className="mx-auto w-full max-w-6xl px-4 py-16 sm:px-6">
        <div className="max-w-3xl">
          <h2 className="text-3xl font-bold tracking-tight text-ink sm:text-4xl">From a saved page to a cited answer</h2>
          <p className="mt-3 text-lg leading-relaxed text-muted">
            Five stages, all on your machine. This is the whole pipeline — nothing is hidden behind a service you cannot inspect.
          </p>
        </div>

        <ol className="mt-10 grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {PIPELINE.map((stage, index) => {
            const Icon = stage.icon;
            return (
              <motion.li
                key={stage.step}
                initial={{ opacity: 0, y: 16 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: index * 0.06 }}
                // The final stage gets the emphasis: two columns from `md` up, one on mobile.
                className={cn(
                  "panel relative p-5",
                  index === PIPELINE.length - 1 && "border-brand/30 bg-brand-soft/10 md:col-span-2",
                )}
              >
                <div className="flex items-center gap-2.5">
                  <div className="grid size-9 shrink-0 place-items-center rounded-xl bg-surface-2 text-brand">
                    <Icon className="size-4.5" aria-hidden />
                  </div>
                  <span className="font-mono text-[11px] text-muted">{stage.step}</span>
                </div>
                <h3 className="mt-3 text-[15px] font-semibold text-ink">{stage.title}</h3>
                <p className="mt-1.5 text-[13px] leading-relaxed text-muted">{stage.description}</p>
              </motion.li>
            );
          })}
        </ol>
      </section>

      {/* ================= FEATURES ================= */}
      <section className="border-y border-line bg-surface-2/50">
        <div className="mx-auto w-full max-w-6xl px-4 py-16 sm:px-6">
          <div className="max-w-3xl">
            <h2 className="text-3xl font-bold tracking-tight text-ink sm:text-4xl">
              Everything you need to <span className="text-brand">research</span>, not just read
            </h2>
            <p className="mt-3 text-lg leading-relaxed text-muted">
              Each feature does one thing well — capture, search, ask, review. Nothing is hidden behind menus, nothing is crammed onto one screen.
            </p>
          </div>

          <div className="mt-10 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {FEATURES.map((feature, index) => {
              const Icon = feature.icon;
              return (
                <motion.div
                  key={feature.title}
                  initial={{ opacity: 0, y: 16 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: index * 0.05 }}
                  whileHover={{ y: -4 }}
                  className="panel group p-6 transition-all duration-300 hover:border-accent/40 hover:shadow-accent/10"
                >
                  <div className="mb-3 grid size-10 place-items-center rounded-xl bg-brand-soft/60 text-brand transition-colors group-hover:bg-brand group-hover:text-accent-ink">
                    <Icon className="size-5" aria-hidden />
                  </div>
                  <h3 className="mb-1.5 text-lg font-semibold text-ink">{feature.title}</h3>
                  <p className="text-sm leading-relaxed text-muted">{feature.description}</p>
                </motion.div>
              );
            })}
          </div>
        </div>
      </section>

      {/* ================= WHAT'S INSIDE ================= */}
      <section className="mx-auto w-full max-w-6xl px-4 py-16 sm:px-6">
        <div className="max-w-3xl">
          <h2 className="text-3xl font-bold tracking-tight text-ink sm:text-4xl">What's inside</h2>
          <p className="mt-3 text-lg leading-relaxed text-muted">
            Five sections, one job each. Click any card to jump straight there.
          </p>
        </div>

        <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {SECTIONS.map((section) => {
            const Icon = section.icon;
            return (
              <motion.button
                key={section.to}
                type="button"
                whileHover={{ y: -3 }}
                whileTap={{ scale: 0.99 }}
                onClick={() => navigate(section.to)}
                className="panel group flex flex-col items-start gap-2 p-5 text-left transition-colors hover:border-brand/50"
              >
                <div className="flex w-full items-center gap-2.5">
                  <div className="grid size-9 shrink-0 place-items-center rounded-xl bg-surface-2 text-ink-soft transition-colors group-hover:bg-brand group-hover:text-accent-ink">
                    <Icon className="size-4.5" aria-hidden />
                  </div>
                  <h3 className="text-[15px] font-semibold text-ink">{section.title}</h3>
                  <ArrowRight className="ms-auto size-4 text-muted transition-transform group-hover:translate-x-0.5 group-hover:text-brand" aria-hidden />
                </div>
                <p className="text-[13px] leading-relaxed text-muted">{section.blurb}</p>
              </motion.button>
            );
          })}
        </div>
      </section>

      {/* ================= QUICK START ================= */}
      <section className="border-t border-line bg-surface-2/50">
        <div className="mx-auto w-full max-w-6xl px-4 py-20 sm:px-6">
          <div className="max-w-3xl">
            <h2 className="text-3xl font-bold tracking-tight text-ink sm:text-4xl">Ready to start?</h2>
            <p className="mt-3 text-lg leading-relaxed text-muted">
              Pick your first step. Everything else is one click away in the sidebar — or use the logo to come back here.
            </p>
          </div>

          <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {QUICK_ACTIONS.map((item) => {
              const Icon = item.icon;
              return (
                <motion.button
                  key={item.label}
                  type="button"
                  whileHover={{ scale: 1.02 }}
                  whileTap={{ scale: 0.98 }}
                  onClick={() => navigate(item.to)}
                  className={cn(
                    "panel flex flex-col items-start gap-2 p-6 text-left transition-all duration-300",
                    item.primary
                      ? "border-brand/30 bg-brand-soft/20 hover:border-brand hover:bg-brand/30"
                      : "border-line hover:border-accent hover:bg-surface-2",
                  )}
                >
                  <div className="mb-2 grid size-10 shrink-0 place-items-center rounded-xl bg-surface-2 text-ink-soft transition-colors group-hover:bg-brand group-hover:text-accent-ink">
                    <Icon className="size-5" aria-hidden />
                  </div>
                  <h3 className="text-lg font-semibold text-ink">{item.label}</h3>
                  <p className="text-sm text-muted">{item.desc}</p>
                  <span className="mt-auto flex items-center gap-1 text-[11px] font-medium text-brand">
                    Go
                    <ArrowRight className="size-3.5" />
                  </span>
                </motion.button>
              );
            })}
          </div>
        </div>
      </section>
    </div>
  );
}

export default HomePage;