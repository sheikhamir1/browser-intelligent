/**
 * Page extraction, injected into the active tab with `chrome.scripting.executeScript`.
 *
 * IMPORTANT: `extractPage` is serialized by Chrome and re-created inside the page,
 * so it must be *self-contained* - no imports, no module scope, and it may only
 * return plain serializable data (no DOM nodes). Hence the nested helpers.
 *
 * Strategy, and why:
 *   - We deliberately hand the backend `outerHTML` of a *guessed content root*
 *     rather than the whole document: the server's cleaner is good, but shipping
 *     the site chrome (nav, comments, cookie walls) wastes the request and makes
 *     chunk boundaries worse.
 *   - The root is chosen by text density (paragraph length plus comma count), the
 *     same cheap heuristic readability itself uses. It beats a CSS-selector
 *     whitelist because every site is different.
 *   - `capture: "text"` sends `innerText` instead, which is smaller and enough for
 *     a quick note; HTML is the default because it keeps headings, which the
 *     backend turns into `heading_path` metadata that citations then display.
 */

/**
 * @param {{capture?: "html"|"text", maxChars?: number, wantSelection?: boolean}} [options]
 * @returns {{ok: boolean, url: string, finalUrl: string, title: string, byline: string,
 *            siteName: string, language: string, description: string, html: string,
 *            text: string, selection: string, wordCount: number, truncated: boolean,
 *            rootSelector: string, skipped?: string}}
 */
export function extractPage(options = {}) {
  const capture = options.capture === "text" ? "text" : "html";
  const maxChars = Math.max(2_000, Number(options.maxChars) || 400_000);

  // Chrome that is never the article. Selector list, not a class-name guess.
  const CHROME_SELECTORS = [
    "nav",
    "header",
    "footer",
    "aside",
    "form",
    "dialog",
    "noscript",
    "svg",
    "iframe",
    "canvas",
    "video",
    "audio",
    "template",
    "[aria-hidden='true' i]",
    "[role='navigation' i]",
    "[role='banner' i]",
    "[role='contentinfo' i]",
    "[role='search' i]",
    "[role='dialog' i]",
    "[aria-label='comments' i]",
    ".sidebar",
    ".menu",
    ".nav",
    ".navbar",
    ".breadcrumb",
    ".breadcrumbs",
    ".pagination",
    ".share",
    ".social",
    ".newsletter",
    ".subscribe",
    ".cookie",
    ".consent",
    ".ad",
    ".ads",
    ".advert",
    ".comments",
    "#comments",
    ".related",
    ".recommended",
    ".promo",
    ".footer",
    ".header",
  ];

  // Strong hints first: if one of these has real content, take it without scoring.
  const PREFERRED = ["article", "main", "[role='main' i]", "#main", "#content", "#article", ".post-content", ".article-body", ".entry-content"];

  const textLength = (node) => (node?.textContent ?? "").replace(/\s+/g, " ").trim().length;

  function cloneWithoutChrome() {
    const root = document.body ? document.body.cloneNode(true) : null;
    if (!root) return null;
    for (const selector of CHROME_SELECTORS) {
      // One bad selector must not lose the whole page, so each is guarded.
      try {
        root.querySelectorAll(selector).forEach((node) => node.remove());
      } catch {
        /* ignore */
      }
    }
    // Scripts/styles carry no readable text but dominate outerHTML size.
    root.querySelectorAll("script,style,link,meta").forEach((node) => node.remove());
    return root;
  }

  function score(node) {
    // Paragraph-dense beats link-dense: menus are long in characters but short in
    // sentences, which is exactly what this ratio separates.
    const paragraphs = node.querySelectorAll("p, li, blockquote, pre, h2, h3, td");
    let words = 0;
    let commas = 0;
    for (const p of paragraphs) {
      const text = p.textContent ?? "";
      words += text.split(/\s+/).filter(Boolean).length;
      commas += (text.match(/,/g) ?? []).length;
    }
    const linkText = [...node.querySelectorAll("a")].reduce((sum, a) => sum + textLength(a), 0);
    const own = Math.max(1, textLength(node));
    const linkRatio = Math.min(1, linkText / own);
    const density = words * (1 + Math.min(4, commas / Math.max(1, words / 40)));
    return density * (1 - linkRatio * 0.85);
  }

  function pickRoot(clean) {
    let best = null;
    let bestSelector = "body";
    let bestScore = 0;

    for (const selector of PREFERRED) {
      try {
        for (const node of clean.querySelectorAll(selector)) {
          const value = score(node);
          if (value > bestScore) {
            bestScore = value;
            best = node;
            bestSelector = selector;
          }
        }
      } catch {
        /* ignore */
      }
      // A preferred container with genuine prose wins outright - no point scoring
      // the rest of the document (and `main` wrappers are usually right).
      if (best && bestScore > 400) return { node: best, selector: bestSelector };
    }

    // Fallback: score every reasonably large container and keep the winner.
    for (const node of clean.querySelectorAll("div, section, [class]")) {
      const own = textLength(node);
      if (own < 200) continue;
      const value = score(node) / Math.max(1, node.querySelectorAll("div,section").length * 0.15 + 1);
      if (value > bestScore) {
        bestScore = value;
        best = node;
        bestSelector = node.tagName.toLowerCase() + (node.id ? `#${node.id}` : "");
      }
    }
    return { node: best ?? clean, selector: best ? bestSelector : "body" };
  }

  const meta = (name) =>
    (
      document.querySelector(`meta[name='${name}']`) ??
      document.querySelector(`meta[property='${name}']`) ??
      document.querySelector(`meta[itemprop='${name}']`)
    )?.getAttribute("content")?.trim() || "";

  const clean = cloneWithoutChrome();
  if (!clean || textLength(clean) < 40) {
    return {
      ok: false,
      skipped: "empty",
      url: location.href,
      finalUrl: location.href,
      title: document.title || "",
      html: "",
      text: "",
      selection: "",
      wordCount: 0,
      truncated: false,
      rootSelector: "",
      byline: "",
      siteName: "",
      language: document.documentElement.lang || "",
      description: "",
    };
  }

  const { node: root, selector: rootSelector } = pickRoot(clean);

  const words = (root.textContent ?? "").split(/\s+/).filter(Boolean).length;
  let html = capture === "html" ? root.outerHTML : "";
  let text = (root.innerText ?? root.textContent ?? "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();

  const truncated = html.length > maxChars || text.length > maxChars;
  if (html.length > maxChars) html = html.slice(0, maxChars);
  if (text.length > maxChars) text = text.slice(0, maxChars);

  let selection = "";
  if (options.wantSelection !== false) {
    try {
      selection = (window.getSelection()?.toString() ?? "").trim();
    } catch {
      selection = "";
    }
  }

  return {
    ok: true,
    url: meta("og:url") || document.querySelector("link[rel='canonical']")?.href || location.href,
    finalUrl: location.href,
    title: document.title || meta("og:title") || root.querySelector("h1")?.textContent?.trim() || location.hostname,
    byline: meta("author") || meta("article:author") || document.querySelector("address, [rel='author'], .byline")?.textContent?.trim().slice(0, 200) || "",
    siteName: meta("og:site_name") || location.hostname.replace(/^www\./, ""),
    language: document.documentElement.lang || navigator.language || "",
    description: meta("description") || meta("og:description"),
    html,
    text,
    selection: selection.slice(0, 20_000),
    wordCount: words,
    truncated,
    rootSelector,
  };
}
