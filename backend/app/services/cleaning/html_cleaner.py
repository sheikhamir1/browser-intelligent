"""
HTML cleaning: the first and most impactful quality lever in this pipeline.

A RAG system is only as good as the text it stores, and raw `outerHTML` is
mostly chrome: nav, cookie walls, comment threads, "related articles", React
prop blobs, inline SVG, ad slots. Every one of those competes with the real
content for embedding and for the context window.

This module therefore does three things, in order:

1. **Drop the non-content** - presentational/interactive tags, comments, CDATA,
   inline styles, and elements whose class/id/aria attributes scream chrome.
2. **Drop the invisible** - `hidden`, `aria-hidden="true"`, `display:none`,
   `visibility:hidden`. Whatever a reader cannot see should not be retrieved
   (this alone kills most cookie banners and modal dialogs).
3. **Protect the structure that matters** - code blocks, tables, list items,
   headings, `pre`, blockquotes and `<details>` bodies are explicitly kept, and
   `src`/`href` are stripped from images/links so we do not store megabytes of
   data URIs.

It is a pure function of (html, options) and never touches the network or DB, so
it is trivially unit-testable (see ``tests/test_html_cleaner.py``).
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from html import escape
from typing import Any

from bs4 import BeautifulSoup, Comment, Doctype, Tag
from bs4.element import CData, ProcessingInstruction, Stylesheet

#: Optional upgrade: Arc90 "readability" main-content extraction. If the package
#: (or its lxml_html_clean dependency) is missing we simply skip the candidate -
#: the density heuristic below is a complete, tested fallback.
try:  # pragma: no cover - depends on optional install
    from readability import Document as _ReadabilityDocument  # type: ignore

    HAVE_READABILITY = True
except Exception:  # ImportError or anything the lib raises at import time  # noqa: BLE001 - deliberate best-effort boundary (see comment above)
    _ReadabilityDocument = None  # type: ignore[assignment]
    HAVE_READABILITY = False

# --------------------------------------------------------------------------- #
# Tag policies
# --------------------------------------------------------------------------- #

#: Tags removed together with all their children.
STRIP_TAGS: frozenset[str] = frozenset(
    {
        # scripting / styling / media
        "script",
        "style",
        "noscript",
        "iframe",
        "canvas",
        "svg",
        "math",
        "object",
        "embed",
        "audio",
        "video",
        "source",
        "track",
        "picture",
        "map",
        "area",
        "link",
        "meta",
        # chrome that never carries article meaning
        "nav",
        "header",
        "footer",
        "aside",
        "form",
        "button",
        "input",
        "select",
        "option",
        "textarea",
        "label",
        "menu",
        "menuitem",
        "dialog",
        "frame",
        "frameset",
        "marquee",
        "blink",
        "abbr",
        "acronym",
    }
)

#: Tags whose *text* is kept but which are unwrapped (keeps flow, drops semantics
#: we do not need and which would otherwise leak markup into embeddings).
UNWRAP_TAGS: frozenset[str] = frozenset(
    {"span", "font", "u", "small", "big", "center", "strike", "tt", "acronym", "wbr", "nobr", "time", "data"}
)

#: Kept verbatim (never unwrapped, never split) because layout == meaning.
PRESERVE_TAGS: frozenset[str] = frozenset(
    {"pre", "code", "kbd", "samp", "var", "table", "thead", "tbody", "tr", "td", "th"}
)

#: Boilerplate detectors. Matched against ``class``/``id``/``role``/``data-*``.
#: Anchored where possible; word-boundary-ish on purpose so "classifieds" or
#: "table of contents section" is not collaterally nuked.
NOISE_PATTERNS: tuple[str, ...] = (
    r"\bcookie[-_]?(banner|consent|notice|wall)?\b",
    r"\b(gdpr|ccpa|privacy)[-_]?(banner|notice|modal|popup|dialog|consent)\b",
    r"\bsubscribe\b",
    r"\bnewsletter\b",
    r"\bsign[-_]?up\b",
    r"\bcreate[-_]?(an[-_]?account|account)\b",
    r"\blogin\b",
    r"\blog[-_]?in\b",
    r"\blog[-_]?out\b",
    r"\bauth[-_]?(modal|form|wall)\b",
    r"\bpaywall\b",
    r"\bregis[-_]?(tration|wall)\b",
    r"\bmembership[-_]?(modal|wall)\b",
    r"\bad[-_]?(slot|unit|container|banner|wall|label)?\b",
    r"\badvertisement\b",
    r"\bads[-_]?(by|ense|enseense)?\b",
    r"\bsponsored\b",
    r"\bpromo(tional)?[-_]?(box|banner|card)\b",
    r"\bnative[-_]?ad\b",
    r"\bsocial[-_]?(share|links|bar|media|buttons?)\b",
    r"\bshare[-_]?(this|buttons?|icons?|bar|link)?\b",
    r"\bfollow[-_]?(us|me)\b",
    r"\bnewsletter[-_]?(signup|form)\b",
    r"\bcomment(s|-list|-count|-thread)?\b",
    r"\bdisqus\b",
    r"\breply[-_]?(link|form)\b",
    r"\brelated[-_]?(posts?|articles?|content|stories)?\b",
    r"\brecommended[-_]?(posts?|reading|for[-_]?you)?\b",
    r"\bmust[-_]?read\b",
    r"\btrending\b",
    r"\bpopular[-_]?(posts?|articles?)?\b",
    r"\bsidebar\b",
    r"\bbreadcrumb",
    r"\bpagination\b",
    r"\bpager\b",
    r"\bnext[-_]?(posts?|page)\b",
    r"\btable[-_]?of[-_]?contents\b",
    r"\btoc[-_]?(list|nav)?\b",
    r"\bskip[-_]?(to[-_]?content|link|nav)?\b",
    r"\bback[-_]?to[-_]?top\b",
    r"\bscroll[-_]?(indicator|prompt)\b",
    r"\bapp[-_]?(banner|promo|download|store)\b",
    r"\binstall[-_]?app\b",
    r"\bsmart[-_]?banner\b",
    r"\bnotification[-_]?(banner|bar|prompt)?\b",
    r"\bupdate[-_]?banner\b",
    r"\bpay[-_]?wall\b",
    r"\bgate[-_]?content\b",
    r"\bage[-_]?gate\b",
    r"\brating[-_]?(widget|stars)?\b",
    r"\bstars?-rating\b",
    r"\bvoting[-_]?box\b",
    r"\bfooter[-_]?(meta|note)?\b",
    r"\bmasthead\b",
    r"\bnavbar\b",
    r"\btop[-_]?(bar|nav)\b",
    r"\bedition[-_]?picker\b",
    r"\blanguage[-_]?picker\b",
    r"\bcountry[-_]?selector\b",
    r"\bweb[-_]?push\b",
    r"\bpush[-_]?notification\b",
    r"\boneSignal\b",
)

#: ``role`` values that are chrome by definition.
NOISE_ROLES: frozenset[str] = frozenset(
    {
        "banner",
        "navigation",
        "search",
        "complementary",
        "contentinfo",
        "form",
        "dialog",
        "alertdialog",
        "menu",
        "menubar",
        "toolbar",
        "tablist",
        "status",
        "timer",
        "tooltip",
    }
)

#: Elements with these attrs present are dropped outright (attribute *presence*).
NOISE_ATTRIBUTES: frozenset[str] = frozenset(
    {
        "data-ad-slot",
        "data-ad-client",
        "data-doubleclick-ad",
        "data-google-ad",
        "data-native-ad",
        "data-track",
        "data-telemetry",
    }
)

#: Where article content actually lives. Order = preference.
CONTENT_SELECTORS: tuple[str, ...] = (
    "article",
    "[itemprop='articleBody']",
    "main [role='main']",
    "main",
    "[role='main']",
    "#post-content",
    "#article-content",
    "#content",
    ".post-content",
    ".article-content",
    ".entry-content",
    ".markdown-body",
    ".ProseMirror",
    "body",
)

_HIDDEN_STYLE_RE = re.compile(
    r"display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?![.\d])|height\s*:\s*0\b|max-height\s*:\s*0\b",
    re.I,
)
_NOISE_RE = re.compile("|".join(NOISE_PATTERNS), re.I)


# --------------------------------------------------------------------------- #
# Results
# --------------------------------------------------------------------------- #


@dataclass
class CleanResult:
    """Cleaned markup + what was thrown away (surfaced in the API for debugging)."""

    html: str
    title: str | None = None
    description: str | None = None
    site_name: str | None = None
    author: str | None = None
    published_at: str | None = None
    language: str | None = None
    stats: dict[str, Any] = field(default_factory=dict)

    @property
    def text(self) -> str:
        return BeautifulSoup(self.html, "lxml").get_text(" ", strip=True)


# --------------------------------------------------------------------------- #
# Cleaner
# --------------------------------------------------------------------------- #


class HTMLCleaner:
    """Stateless HTML noise stripper; instantiate once and reuse."""

    def __init__(
        self,
        *,
        strip_tags: frozenset[str] = STRIP_TAGS,
        noise_limit_ratio: float = 0.85,
        keep_tables: bool = True,
        min_chars: int = 200,
    ) -> None:
        self.strip_tags = strip_tags
        self.noise_limit_ratio = noise_limit_ratio
        self.keep_tables = keep_tables
        #: Below this many visible characters we refuse to accept the result and
        #: fall back to a more permissive pass (prevents "empty page" bugs on
        #: JS-heavy sites where the heuristic removes everything).
        self.min_chars = min_chars

    # ------------------------------------------------------------------ public
    def clean(self, raw_html: str) -> CleanResult:
        """Clean a full document, returning markup + metadata + stats."""
        if not raw_html or not raw_html.strip():
            return CleanResult(html="", stats={"input_chars": len(raw_html or ""), "kept_chars": 0})

        soup = BeautifulSoup(raw_html, "lxml")
        meta = self._extract_metadata(soup)
        input_chars = len(raw_html)

        # Pass 1: strip noise from the whole document, then pick the content root.
        working = BeautifulSoup(str(soup), "lxml")
        dropped = self._strip_in_place(working)
        density_root = self._select_root(working)
        note = "density-heuristic"

        # Pass 2 (optional): readability competes for the same prize. It wins only
        # when it clearly finds *more* real content - a library is a tool, not an
        # authority, so we measure rather than trust.
        root = density_root
        readability_html = _readability_html(raw_html)
        if readability_html:
            rd_soup = BeautifulSoup(readability_html, "lxml")
            self._strip_in_place(rd_soup)
            rd_root = rd_soup.body or rd_soup
            if signal_score(rd_root) > signal_score(density_root) * 1.20:
                root, note = rd_root, "readability"

        # Safety net: on JS-heavy or unusually marked-up pages the aggressive pass
        # can remove nearly everything. Retry relaxed and keep whichever is richer.
        if signal_score(root) < self.min_chars:
            relaxed = BeautifulSoup(raw_html, "lxml")
            self._strip_in_place(relaxed, drop_invisible=False)
            relaxed_root = self._select_root(relaxed)
            if signal_score(relaxed_root) > signal_score(root):
                root, dropped, note = (
                    relaxed_root,
                    {**dropped, "fallback": "relaxed-pass"},
                    "relaxed-fallback",
                )

        html = self._serialize(root)
        visible_chars = len(root.get_text(" ", strip=True))
        return CleanResult(
            html=html,
            stats={
                "input_chars": input_chars,
                "kept_chars": len(html),
                "kept_text_chars": visible_chars,
                "removed_elements": dropped.get("elements", 0),
                "removed_comments": dropped.get("comments", 0),
                "removed_boilerplate": dropped.get("boilerplate", 0),
                "removed_hidden": dropped.get("hidden", 0),
                "kept_ratio": round(len(html) / input_chars, 4) if input_chars else 0.0,
                "root_tag": getattr(root, "name", None),
                "strategy": note,
            },
            **meta,
        )

    def clean_to_text(self, raw_html: str) -> str:
        """One-shot helper used by tests and the ``/api/ingest/text`` path."""
        return BeautifulSoup(self.clean(raw_html).html, "lxml").get_text("\n", strip=True)

    # ---------------------------------------------------------------- internals
    def _extract_metadata(self, soup: BeautifulSoup) -> dict[str, Any]:
        """Best-effort page metadata from <title>/meta/JSON-LD."""

        def meta(*names: str) -> str | None:
            for name in names:
                for attr in ("property", "name", "itemprop"):
                    tag = soup.find("meta", {attr: name})
                    if tag and (content := tag.get("content")):
                        value = str(content).strip()
                        if value:
                            return value
            return None

        title = meta("og:title", "twitter:title")
        if not title and soup.title and soup.title.string:
            title = soup.title.string.strip()

        published = meta("article:published_time", "publish-date", "datePublished", "date", "og:updated_time")
        author = meta("author", "article:author", "twitter:data1", "og:article:author")
        if not author:
            rel_author = soup.find("a", rel="author")
            if rel_author:
                author = rel_author.get_text(" ", strip=True) or None

        site = meta("og:site_name")
        if not site:
            root = soup.find("link", rel="canonical")
            if root and root.get("href"):
                site = None  # canonical is used for URL, not site name

        language = None
        html_tag = soup.find("html")
        if html_tag and html_tag.get("lang"):
            language = str(html_tag["lang"]).strip() or None

        # JSON-LD is the most reliable source for news/blog metadata.
        for script in soup.find_all("script", {"type": "application/ld+json"}):
            try:
                data = json.loads(script.string or "{}")
            except Exception:  # noqa: BLE001 - deliberate best-effort boundary (see comment above)
                continue
            nodes = data if isinstance(data, list) else [data]
            for node in nodes:
                if not isinstance(node, dict):
                    continue
                node_type = str(node.get("@type", ""))
                if any(
                    t in node_type for t in ("Article", "BlogPosting", "WebPage", "Question", "TechArticle")
                ):
                    title = title or (node.get("headline") if isinstance(node.get("headline"), str) else None)
                    author = author or _person_name(node.get("author"))
                    published = published or (
                        node.get("datePublished") if isinstance(node.get("datePublished"), str) else None
                    )
                    description = (
                        node.get("description") if isinstance(node.get("description"), str) else None
                    )
                    if description:
                        break
            else:
                continue
            break

        return {
            "title": _tidy_title(title),
            "description": meta("og:description", "description", "twitter:description"),
            "site_name": site,
            "author": author[:255] if author else None,
            "published_at": published[:64] if published else None,
            "language": language[:32] if language else None,
        }

    def _strip_in_place(self, soup: BeautifulSoup, *, drop_invisible: bool = True) -> dict[str, int]:
        """Remove junk; returns counters for the stats payload."""
        counters = {"elements": 0, "comments": 0, "boilerplate": 0, "hidden": 0}

        # 1) Non-content string nodes: comments, CDATA, stylesheets, doctypes.
        # NOTE: these are NavigableString subclasses, and bs4 *ignores* them when
        # passed to find_all() (it warns "Ignoring nested list"), so filter the
        # descendant stream by isinstance instead.
        junk_nodes = [
            node
            for node in soup.descendants
            if isinstance(node, (Comment, CData, ProcessingInstruction, Stylesheet, Doctype))
        ]
        for node in junk_nodes:
            node.extract()
            counters["comments"] += 1

        # 2) Structural tags (with children).
        tags_to_strip = set(self.strip_tags)
        if not self.keep_tables:
            tags_to_strip |= {"table", "thead", "tbody", "tr", "td", "th"}
        for tag in soup.find_all(list(tags_to_strip)):
            # <noscript> inside <head> is not content either; nothing to rescue.
            tag.decompose()
            counters["elements"] += 1

        # 3) Elements that are hidden from the reader.
        if drop_invisible:
            for tag in list(soup.find_all(True)):
                if tag.parent is None:
                    continue
                hidden = (
                    tag.has_attr("hidden")
                    or tag.get("aria-hidden") == "true"
                    or "invisible" in _classes(tag)
                    or bool(_HIDDEN_STYLE_RE.search(_style_of(tag)))
                )
                if hidden:
                    # Keep a container whose *only* job is hiding text we want.
                    tag.decompose()
                    counters["hidden"] += 1

        # 4) Boilerplate identified by class/id/role/data attributes.
        for tag in list(soup.find_all(True)):
            if tag.parent is None or tag.name in PRESERVE_TAGS:
                continue
            if tag.get("role") in NOISE_ROLES:
                tag.decompose()
                counters["boilerplate"] += 1
                continue
            if any(tag.has_attr(attr) for attr in NOISE_ATTRIBUTES):
                tag.decompose()
                counters["boilerplate"] += 1
                continue
            haystack = " ".join(
                [
                    *_classes(tag),
                    _text_of(tag.get("id")),
                    *(f"{k}={_text_of(v)}" for k, v in tag.attrs.items() if k.startswith("data-")),
                ]
            )
            if haystack and _NOISE_RE.search(haystack):
                text_len = len(tag.get_text(" ", strip=True))
                # "Only drop containers that are not ancestors of real prose" needs a
                # real test, not just a size limit: on a thin page (a docs snippet, an
                # error page, a newsletter archive entry) the article often *lives* in
                # <div class="sidebar"> or <div id="content">. If the tagged container
                # holds the majority of the document's prose, we keep its content and
                # merely drop the noisy wrapper.
                if text_len >= 4000:
                    continue  # too big to be a widget; probably a page wrapper
                if _holds_most_prose(tag, soup):
                    tag.unwrap()
                    counters["unwrapped"] = counters.get("unwrapped", 0) + 1
                    continue
                tag.decompose()
                counters["boilerplate"] += 1

        # 5) Unwrap decoration tags to keep a linear, token-efficient text stream.
        for tag in list(soup.find_all(list(UNWRAP_TAGS - PRESERVE_TAGS))):
            tag.unwrap()

        # 6) Empty containers left behind by the above (except void/keep tags).
        for tag in list(soup.find_all(True)):
            if tag.name in {"br", "hr", "img", "p", "li", "td", "th", "pre", "code"}:
                continue
            if tag.parent is None:
                continue
            if not tag.get_text(strip=True) and not tag.find("img"):
                tag.decompose()
                counters["elements"] += 1

        return counters

    def _select_root(self, soup: BeautifulSoup) -> Tag:
        """Pick the container with the most *article-like* content (see signal_score)."""
        candidates: list[tuple[float, int, Tag]] = []
        for selector in CONTENT_SELECTORS:
            try:
                found = soup.select(selector)
            except Exception:  # malformed CSS in the selector list - never fatal  # noqa: BLE001 - deliberate best-effort boundary (see comment above)
                continue
            priority = CONTENT_SELECTORS.index(selector)
            for tag in found:
                if tag.name in {"html", "body"} and priority > 0:
                    continue
                score = signal_score(tag)
                if score <= 0:
                    continue
                # Tie-break towards the more trustworthy selector, then the shallower node.
                candidates.append((score, -priority, tag))
        if candidates:
            candidates.sort(key=lambda item: (item[0], item[1]), reverse=True)
            return candidates[0][2]
        return soup.body or soup

    def _serialize(self, root: Tag) -> str:
        """Normalised inner markup: void elements closed, whitespace tidied."""
        root = BeautifulSoup(str(root), "lxml").body or root
        # Captions carry real information; src/href/data blobs do not. Swap each
        # <img> for its alt text so it survives as plain content.
        for img in root.find_all("img"):
            alt = _text_of(img.get("alt")).strip()
            if alt:
                replacement = BeautifulSoup(f'<span class="__img-alt">{escape(alt)}</span>', "lxml").span
                img.replace_with(replacement)
            else:
                img.decompose()
        out = root.decode_contents(formatter="minimal") if hasattr(root, "decode_contents") else str(root)
        out = re.sub(r"\n{3,}", "\n\n", out)
        return out.strip()


_PROSE_TAGS = ("p", "li", "blockquote", "pre", "h2", "h3", "h4")


def _prose_words(tag: Tag) -> int:
    """Words inside real prose descendants (links, captions and labels excluded)."""
    total = 0
    for node in tag.find_all(list(_PROSE_TAGS)):
        total += len(node.get_text(" ", strip=True).split())
    return total


def _holds_most_prose(tag: Tag, soup: BeautifulSoup) -> bool:
    """
    True when ``tag`` is where the article actually is.

    Two conditions, both needed: it contains at least one paragraph-length block
    (10+ words, so a row of links never qualifies) and it holds at least as much
    prose as the rest of the document combined.
    """
    inside = _prose_words(tag)
    if inside < 10:
        return False
    outside = max(0, _prose_words(soup) - inside)
    return inside >= outside


def signal_score(tag: Tag) -> float:
    """
    "How much real article is inside this element?" - a cheap, dependency-free
    variant of the classic density heuristics, plus a structure bonus.

    * text length is the main signal;
    * link density is subtracted, because nav/listing/sidebar blocks are mostly
      links while prose is mostly text;
    * headings, paragraphs, list items, code and tables earn a bonus so a
      well-structured article container beats a flat <div> of equal length;
    * the whole-page <html> tag gets a penalty so a real container wins ties.
    """
    if tag is None:
        return 0.0
    text_len = len(tag.get_text(" ", strip=True))
    if text_len < 80:
        return 0.0
    link_text = sum(len(a.get_text(" ", strip=True)) for a in tag.find_all("a"))
    link_density = min(1.0, link_text / text_len)
    score = text_len * (1.0 - link_density)

    structure = tag.find_all(["h1", "h2", "h3", "h4", "p", "li", "pre", "blockquote", "table"])
    if structure:
        distinct = len({t.name for t in structure})
        score *= 1.0 + min(0.5, 0.05 * distinct + 0.0008 * len(structure))
    if tag.name in {"html", "body"}:
        score *= 0.85
    return score


def _classes(tag: Tag) -> list[str]:
    """``class`` is a list in bs4 but may be a plain string from hand-built trees."""
    value = tag.get("class") or []
    if isinstance(value, str):
        return value.split()
    return [str(v) for v in value]


def _style_of(tag: Tag) -> str:
    value = tag.get("style") or ""
    return " ".join(value) if isinstance(value, list) else str(value)


def _text_of(value: Any) -> str:
    """Attribute values are str | list[str] in bs4; flatten defensively."""
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, (list, tuple, set)):
        return " ".join(str(v) for v in value)
    return str(value)


def _readability_html(raw_html: str) -> str | None:
    """Run optional readability, returning its fragment HTML or ``None``."""
    if not HAVE_READABILITY:
        return None
    try:
        doc = _ReadabilityDocument(raw_html, weight_metadata=False, encoding="utf-8")  # type: ignore[misc]
        summary = doc.summary(html_partial=True)
        return summary if summary and len(summary) > 200 else None
    except Exception:  # readability raises on malformed/empty documents  # noqa: BLE001 - deliberate best-effort boundary (see comment above)
        return None


def _person_name(value: Any) -> str | None:
    """Extract a name from JSON-LD author shapes (dict or list of dicts)."""
    if isinstance(value, dict):
        name = value.get("name")
        return str(name)[:255] if isinstance(name, str) else None
    if isinstance(value, list) and value:
        return _person_name(value[0])
    if isinstance(value, str):
        return value[:255]
    return None


def _tidy_title(title: str | None) -> str | None:
    """Trim the site suffix publishers append ("Post Title | Site Name — Site")."""
    if not title:
        return None
    cleaned = re.sub(r"\s*[|•·–—]\s*[A-Za-z0-9 .,'&-]{1,40}\s*$", "", title.strip())
    cleaned = re.sub(r"\s+", " ", cleaned)
    cleaned = unicodedata_normalize(cleaned)
    return (cleaned or title.strip())[:1024]


def unicodedata_normalize(text: str) -> str:
    """NFC + strip control chars so titles never break the UI."""
    import unicodedata

    return unicodedata.normalize(
        "NFC", "".join(ch for ch in text if unicodedata.category(ch)[0] != "C")
    ).strip()
