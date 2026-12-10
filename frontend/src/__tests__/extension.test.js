/**
 * Tests for the code the Chrome extension runs *before* any I/O: the in-page
 * extraction heuristic and the tag builder.
 *
 * These are the two pieces worth covering without a browser. `extractPage` is
 * injected into arbitrary pages, so a regression there is invisible until a user's
 * save comes back with a nav menu as the "article"; and the backend rejects
 * malformed tags, so the normalisation contract has to hold. Both are pure
 * functions over a DOM, which jsdom provides.
 *
 * The extension lives outside `frontend/` and is imported through the
 * `@extension` alias - the same file Chrome loads, unmodified.
 */
import { describe, expect, it } from "vitest";

import { extractPage } from "@extension/shared/extract.js";
import { DEFAULT_SETTINGS, buildTags, hostOf, truncate } from "@extension/shared/defaults.js";

/** Install a page and run the injected function against it. */
function withDom(html, run) {
  document.body.innerHTML = "";
  document.title = "Chunking strategies for RAG - Sample Blog";
  document.documentElement.lang = "en";
  document.body.innerHTML = html;
  // `extractPage` is written to run in a tab, where `document.body` exists before
  // anything else; setting innerHTML is enough.
  return run();
}

const ARTICLE_PAGE = `
  <header id="site-header">
    <nav><a href="/">Home</a><a href="/blog">Blog</a><a href="/about">About</a></nav>
    <form><input name="email" placeholder="Newsletter signup" /></form>
  </header>
  <div id="content">
    <article class="post">
      <h1>Chunking strategies for RAG</h1>
      <p class="byline">by Dana Reyes</p>
      <p>Chunking decides what the retriever can find. Fixed windows are simple, but they cut sentences in half, so a chunk boundary can hide the one sentence that answers the question.</p>
      <p>Overlap is the cheap fix: a 15 percent overlap keeps sentences intact across boundaries, at the cost of storing almost the same text twice and letting two near-identical chunks win the top-k slots.</p>
      <h2>Structure-aware splitting</h2>
      <p>Splitting on headings, then paragraphs, then sentences keeps each chunk inside one topic. The penalty is uneven chunk sizes, so a giant table can dominate a batch on its own.</p>
      <p>Semantic chunking embeds sentences and cuts where the cosine similarity drops. It produces the best chunks and costs an embedding pass over everything, which is the opposite of what a cheap indexing job should do.</p>
      <pre><code>def split(text): return [text[i:i+400] for i in range(0, len(text), 400 - 80)]</code></pre>
    </article>
    <section class="comments">
      <h3>3 comments</h3>
      <p>Great post! Where do I find the source code? Click here to buy an essay mill subscription right now.</p>
      <p>+1 I also came across this while browsing, thanks for sharing the details with us all today.</p>
      <p>Spam spam spam, visit my site for the best deals on anything you can imagine today.</p>
    </section>
  </div>
  <footer><a href="/privacy">Privacy</a><a href="/terms">Terms</a><span>© 2026 Sample Blog, all rights reserved</span></footer>
`;

describe("extension extractPage", () => {
  it("keeps the article and drops the site chrome", () => {
    const result = withDom(ARTICLE_PAGE, () => extractPage({ capture: "html" }));

    expect(result.ok).toBe(true);
    expect(result.title).toBe("Chunking strategies for RAG - Sample Blog");
    expect(result.byline).toContain("Dana Reyes");
    expect(result.siteName).toBeTruthy();
    expect(result.wordCount).toBeGreaterThan(60);

    // The chosen container is a real content root, not the whole body, and the
    // popup shows this value so a wrong guess is visible instead of silent.
    expect(result.rootSelector).toBeTruthy();
    expect(result.rootSelector).not.toBe("body");
    expect(result.html).toContain("Structure-aware splitting");
    expect(result.html).toContain("<h1>");
    expect(result.html).toContain("<pre><code>");

    // Chrome and comments must not reach the index: they are the reason retrieval
    // quality silently rots when a whole page is stored.
    expect(result.html).not.toContain("Newsletter signup");
    expect(result.html).not.toContain("essay mill");
    expect(result.html).not.toContain("© 2026");
    expect(result.text).toContain("15 percent overlap");
    expect(result.text).not.toContain("came across this while browsing");
  });

  it("scores prose over links when there are no semantic hints", () => {
    const noSemanticTags = `
      <div class="wrapper">
        <div class="rail">${Array.from({ length: 14 }, (_, i) => `<a href="/p${i}">Navigation link ${i}</a>`).join("")}</div>
        <div class="entry">
          <p>Chunking decides what the retriever can find. Fixed windows are simple, but they cut sentences in half, so a boundary can hide the answer.</p>
          <p>Overlap is the cheap fix, at the cost of storing nearly the same text twice and letting two duplicates win the top slots.</p>
          <p>Structure-aware splitting keeps every chunk inside one topic, which is why heading boundaries are preferred over character counts.</p>
        </div>
      </div>
    `;
    const result = withDom(noSemanticTags, () => extractPage({ capture: "html" }));

    expect(result.ok).toBe(true);
    // Both blocks are `div`s, so only the text-density score can pick the right one.
    expect(result.html).toContain("Structure-aware splitting");
    expect(result.html).not.toContain("Navigation link");
    expect(result.rootSelector).toBe("div");
  });

  it("treats a nav-only page as nothing worth saving", () => {
    const linkFarm = `
      <nav>${Array.from({ length: 12 }, (_, i) => `<a href="/p${i}">Page ${i} links</a>`).join("")}</nav>
      <div class="menu">${Array.from({ length: 12 }, (_, i) => `<a href="/q${i}">Menu ${i} links</a>`).join("")}</div>
    `;
    const result = withDom(linkFarm, () => extractPage({ capture: "text" }));

    // Every element here is site chrome, so the honest answer is "empty" - saving
    // it would pollute the corpus with navigation text.
    expect(result.ok).toBe(false);
    expect(result.skipped).toBe("empty");
  });

  it("reports a page with no readable text as unsaveable", () => {
    const result = withDom(`<div id="root"><noscript>Enable JavaScript</noscript></div>`, () => extractPage({}));
    expect(result.ok).toBe(false);
    expect(result.skipped).toBe("empty");
  });

  it("honours the character budget and says it truncated", () => {
    const big = `<article><p>${"chunk the corpus until the embedding model is satisfied. ".repeat(400)}</p></article>`;
    const result = withDom(big, () => extractPage({ capture: "html", maxChars: 4_000 }));

    expect(result.truncated).toBe(true);
    expect(result.html.length).toBeLessThanOrEqual(4_000);
    expect(result.text.length).toBeLessThanOrEqual(4_000);
  });

  it("always returns a string selection field (jsdom may have no range)", () => {
    const result = withDom(ARTICLE_PAGE, () => extractPage({ selection: true }));
    expect(typeof result.selection).toBe("string");
  });
});

describe("extension tag builder", () => {
  it("merges, normalises and caps at the backend's limit of 12", () => {
    const tags = buildTags({
      manual: ["  Research ", "RAG!!", ""],
      defaults: "read-later, work/inbox",
      auto: ["example.com", "selection"],
    });

    expect(tags).toEqual(["research", "rag", "read-later", "work/inbox", "example.com", "selection"]);

    const many = buildTags({ manual: Array.from({ length: 30 }, (_, i) => `tag${i}`) });
    expect(many).toHaveLength(12);
  });

  it("deduplicates case-insensitively and drops punctuation-only tags", () => {
    expect(buildTags({ manual: ["AI", "ai", "!!!", "  "], defaults: "ai" })).toEqual(["ai"]);
  });

  it("keeps the characters the tag filter can actually match later", () => {
    // The backend compares tags exactly, and the UI's chips render them raw, so
    // only a conservative allow-list survives a round trip.
    expect(buildTags({ manual: ["a b", "c-d", "e_f", "g.h", "i/j", "k#l", "m+n", "<script>"] })).toEqual([
      "a b",
      "c-d",
      "e_f",
      "g.h",
      "i/j",
      "k#l",
      "m+n",
      "script",
    ]);
  });
});

describe("extension helpers", () => {
  it("parses hosts without throwing on junk input", () => {
    expect(hostOf("https://www.example.com/a?b=1")).toBe("example.com");
    expect(hostOf("not a url")).toBe("");
    expect(hostOf(undefined)).toBe("");
  });

  it("truncates for titles so a 5kB og:title cannot reach the API", () => {
    expect(truncate("x".repeat(100), 10)).toBe(`${"x".repeat(10)}...`);
    expect(truncate(null, 10)).toBe("");
  });

  it("ships defaults that match what the options page renders", () => {
    // A setting added to the form but not to DEFAULT_SETTINGS reads back as
    // undefined on a fresh install, which is a class of bug worth a cheap test.
    expect(Object.keys(DEFAULT_SETTINGS).sort()).toEqual(
      [
        "apiBase",
        "autoTags",
        "bulkMode",
        "capture",
        "confirmBulk",
        "dashboardUrl",
        "defaultCollectionId",
        "defaultTags",
        "maxHtmlChars",
        "neverSaveHosts",
        "theme",
      ].sort(),
    );
    // The shipped default is the Docker-published web origin (its nginx proxies
    // /api), so a stock Docker install works without touching Options; a native
    // backend points at :8003 instead (documented in use-extension.md).
    expect(DEFAULT_SETTINGS.apiBase).toBe("http://localhost:3002");
  });
});
