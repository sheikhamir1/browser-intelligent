/**
 * Markdown renderer for answers, chunk previews and notes.
 *
 * Pipeline (order matters):
 *   remark-gfm      -> tables, task lists, strikethrough (the model emits all three)
 *   rehype-sanitize -> strip anything hostile *before* we add classes/anchors
 *   rehype-highlight-> code colours (needs the hljs theme imported in main.jsx)
 *   rehypeCitations -> turns the model's `[2]` markers into clickable <span class="cite">
 *
 * Sanitising before highlighting is deliberate: the highlighter only adds `hljs`
 * class names to an already-safe tree, so user HTML cannot ride in through the
 * later stage, and the class names survive because nothing sanitises afterwards.
 */
import { memo, useCallback, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeSanitize from "rehype-sanitize";
import rehypeHighlight from "rehype-highlight";
import { Check, Copy, ExternalLink } from "lucide-react";

import { cn, copyText } from "@/lib/format.js";

/** `[1]`, `[1, 2]`, `[12]` - never inside code, never more than 2 digits. */
const CITATION_PATTERN = /\[(\d{1,2})(?:\s*[,;]\s*(\d{1,2}))?\]/g;

/** Concatenated text of a hast subtree (used to recover a code block's source). */
export function textOf(node) {
  if (!node) return "";
  if (node.type === "text") return node.value;
  return (node.children ?? []).map(textOf).join("");
}

/**
 * hast visitor: split text nodes so citation markers become their own elements.
 * `pre`/`code` subtrees are skipped - a literal `[1]` inside a code sample is not
 * a citation, and rewriting it would corrupt the snippet.
 */
function walk(node) {
  if (!node.children?.length) return;
  const next = [];
  for (const child of node.children) {
    if (child.type === "element" && (child.tagName === "pre" || child.tagName === "code")) {
      next.push(child);
      continue;
    }
    if (child.type !== "text") {
      next.push(child);
      walk(child);
      continue;
    }

    const value = child.value;
    CITATION_PATTERN.lastIndex = 0;
    let match = CITATION_PATTERN.exec(value);
    if (!match) {
      next.push(child);
      continue;
    }
    let cursor = 0;
    while (match) {
      if (match.index > cursor) next.push({ type: "text", value: value.slice(cursor, match.index) });
      for (const group of [match[1], match[2]]) {
        if (!group) continue;
        next.push({
          type: "element",
          tagName: "span",
          // `data-cite` + `.cite` are styled/handled by index.css and the click
          // delegate below; the number itself is regex-bounded, so it is inert.
          properties: { className: ["cite"], dataCite: group, role: "button", tabIndex: 0 },
          children: [{ type: "text", value: group }],
        });
      }
      cursor = match.index + match[0].length;
      match = CITATION_PATTERN.exec(value);
    }
    if (cursor < value.length) next.push({ type: "text", value: value.slice(cursor) });
  }
  node.children = next;
}

/** rehype plugin factory - pass as `[rehypeCitations]` so it gets no options. */
export function rehypeCitations() {
  return (tree) => walk(tree);
}

/**
 * GitHub-style slug for a heading's text: lowercase, drop punctuation, spaces to
 * hyphens. Used to give headings an `id` so a Markdown table-of-contents link
 * (`[Prerequisites](#prerequisites)`) scrolls to the section on the same page.
 */
export function slugify(text) {
  return String(text ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "") // keep letters, numbers, spaces, hyphens
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * rehype plugin: give every ``h1``–``h6`` a stable ``id`` (GitHub-style slug,
 * de-duplicated). Runs *after* ``rehypeSanitize`` so the ids are not stripped.
 */
export function rehypeHeadings() {
  return (tree) => {
    const seen = new Map();
    const visit = (node) => {
      if (node.type === "element" && /^h[1-6]$/.test(node.tagName)) {
        node.properties = node.properties || {};
        if (!node.properties.id) {
          const base = slugify(textOf(node)) || "section";
          let id = base;
          let n = 1;
          while (seen.has(id)) id = `${base}-${n++}`;
          seen.set(id, true);
          node.properties.id = id;
        }
      }
      for (const child of node.children ?? []) visit(child);
    };
    visit(tree);
  };
}

/** Copy affordance with its own transient state (no global store needed for 1.2 s). */
export function CopyButton({ text, getText, label = "Copy", className }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef(null);
  useEffect(() => () => timerRef.current && clearTimeout(timerRef.current), []);

  return (
    <button
      type="button"
      aria-label={`${label} to clipboard`}
      title={label}
      onClick={async (event) => {
        event.preventDefault();
        event.stopPropagation();
        const value = text !== undefined ? text : await getText?.();
        const ok = await copyText(String(value ?? ""));
        if (!ok) return;
        setCopied(true);
        clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setCopied(false), 1200);
      }}
      className={cn(
        "grid size-6 place-items-center rounded-md border border-line bg-surface text-muted transition-colors hover:text-ink",
        className,
      )}
    >
      {copied ? <Check className="size-3.5 text-[color:var(--ok)]" /> : <Copy className="size-3.5" />}
    </button>
  );
}

function CodeBlock({ node, className, children }) {
  const source = textOf(node).replace(/\n$/, "");
  return (
    <div className="group/code relative my-3">
      <pre className={cn("overflow-x-auto p-3 text-[12.5px] leading-relaxed", className)}>{children}</pre>
      <CopyButton
        getText={() => source}
        label="Copy code"
        className="absolute top-2 right-2 opacity-0 transition-opacity focus-visible:opacity-100 group-hover/code:opacity-100"
      />
    </div>
  );
}

/**
 * @param {{content: string, className?: string, onCitation?: (n: number) => void,
 *          size?: "sm"|"base"}} props
 */
function MarkdownImpl({ content, className, onCitation, size = "sm" }) {
  // Citation clicks are delegated from the container: the marker spans are created
  // by a rehype plugin (outside React), so they cannot carry a handler themselves.
  const activate = useCallback(
    (event, key) => {
      if (!onCitation) return false;
      const target = event.target instanceof Element ? event.target.closest("[data-cite]") : null;
      if (!target) return false;
      if (key && key !== "Enter" && key !== " ") return false;
      event.preventDefault();
      onCitation(Number(target.getAttribute("data-cite")));
      return true;
    },
    [onCitation],
  );

  return (
    <div
      className={cn(
        // No `prose-slate` / `dark:prose-invert` here on purpose: those are fixed
        // Tailwind palettes, so they would ignore the five themes. The `.answer`
        // block in index.css maps prose's own variables (--tw-prose-body, ...) to
        // our tokens instead, which makes every theme apply automatically.
        "answer prose max-w-none",
        size === "sm" ? "prose-sm" : "prose-base",
        className,
      )}
      onClick={(event) => activate(event)}
      onKeyDown={(event) => activate(event, event.key)}
    >
      <ReactMarkdown
        // Second line of defence: raw HTML in a model answer stays visible as text
        // instead of becoming markup.
        skipHtml
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[
          rehypeSanitize,
          [rehypeHighlight, { detect: true, ignoreMissing: true }],
          [rehypeCitations],
          // Headings get ids last, after sanitize, so a same-page table-of-contents
          // link (`#section`) has a target to scroll to.
          [rehypeHeadings],
        ]}
        components={{
          // NOTE: react-markdown v10 passes a `node` prop (the hast node) to every
          // custom renderer. It must NOT be spread onto a DOM element - doing so
          // renders a literal `node="[object Object]"` attribute (invalid HTML, and
          // visible in the docs tables). Each override therefore destructures only
          // the props it needs and drops the rest.
          a: ({ href, title, children }) => {
            // In-page anchor (table of contents): scroll to the section, do NOT open
            // a new tab and do NOT add the external-link icon.
            if (typeof href === "string" && href.startsWith("#")) {
              return (
                <a href={href} title={title}>
                  {children}
                </a>
              );
            }
            return (
              <a href={href} title={title} target="_blank" rel="noreferrer noopener">
                {children}
                <ExternalLink className="ms-1 inline-block size-3 align-baseline opacity-60" aria-hidden />
              </a>
            );
          },
          pre: CodeBlock,
          // Inline vs block code styling is done in CSS (`code:not(pre code)`),
          // which is exactly the distinction react-markdown v10 no longer passes as
          // a prop - so we do not override `code` at all.
          table: ({ children }) => (
            <div className="my-3 overflow-x-auto rounded-lg border border-line">
              <table>{children}</table>
            </div>
          ),
          // Cell padding via utilities (not the `.answer` component-layer rule):
          // Tailwind's `prose` utilities would otherwise win the cascade and leave
          // the text flush against the cell border. `style` carries GFM alignment.
          th: ({ style, children }) => (
            <th style={style} className="px-3.5 py-2 text-left font-semibold">
              {children}
            </th>
          ),
          td: ({ style, children }) => (
            <td style={style} className="px-3.5 py-2 align-top">
              {children}
            </td>
          ),
        }}
      >
        {content ?? ""}
      </ReactMarkdown>
    </div>
  );
}

export const Markdown = memo(
  MarkdownImpl,
  // During streaming only `content` changes per frame; the rest is stable.
  (previous, next) => previous.content === next.content && previous.onCitation === next.onCitation && previous.size === next.size,
);
