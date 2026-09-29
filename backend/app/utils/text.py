"""
Text utilities: word/sentence handling and token estimation.

Why these are hand-written rather than a tokenizer dependency: the whole RAG
pipeline only needs *approximate* token counts (for context budgeting) and
reliable sentence boundaries (for chunking). A real BPE tokenizer for Gemini is
not published, would add hundreds of MB, and would be wrong anyway - so we use a
calibrated character heuristic for budgeting and a rule-based sentence splitter
for chunking. Retrieval quality is unaffected: the model tokenises for real.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass

# --------------------------------------------------------------------------- #
# Words / tokens
# --------------------------------------------------------------------------- #

#: A "word" is a run of letters/digits with at least one alphanumeric, or a
#: CJK character (which has no spaces). Matches the chunker's sizing unit.
WORD_RE = re.compile(
    r"[A-Za-z0-9]+(?:['\u2019\-][A-Za-z0-9]+)*|[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]"
)

#: Average characters per token for Gemini's tokenizer on English prose.
#: Deliberately conservative (4.0) so context budgeting errs towards too few
#: chunks rather than an over-long prompt.
CHARS_PER_TOKEN = 4.0

_SENTENCE_END = ".!?\u3002\uff01\uff1f"
_ABBREVIATIONS = {
    "mr",
    "mrs",
    "ms",
    "dr",
    "prof",
    "sr",
    "jr",
    "st",
    "vs",
    "etc",
    "e.g",
    "i.e",
    "fig",
    "no",
    "inc",
    "ltd",
    "co",
    "approx",
    "dept",
    "est",
    "min",
    "max",
    "vol",
    "jan",
    "feb",
    "mar",
    "apr",
    "jun",
    "jul",
    "aug",
    "sep",
    "sept",
    "oct",
    "nov",
    "dec",
}


def normalize_whitespace(text: str) -> str:
    """
    Collapse runs of whitespace and strip, neutralising invisible characters.

    The three cases differ semantically, so they are handled differently:
    * ``\u00a0`` (NBSP) is a *space* that must not break -> becomes a space.
    * ``\u200b`` (zero-width space) is an optional *word boundary* (used for CJK
      and long-token wrapping) -> becomes a space, otherwise word counts fuse.
    * joiners/marks/BOM (``\u200c\u200d\ufeff``) are invisible glue -> removed.
    """
    if not text:
        return ""
    text = text.replace("\u00a0", " ").replace("\u200b", " ")
    text = re.sub("[\u200c\u200d\u2060\ufeff]", "", text)
    return re.sub(r"[ \t\r\f\v]+", " ", text).strip()


def clean_text(text: str) -> str:
    """NFKC-normalise + tidy line endings. Stable input for hashing/dedupe."""
    text = unicodedata.normalize("NFKC", text or "")
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r" ?\n ?", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def count_words(text: str) -> int:
    """Word count that also works for spaceless scripts (Japanese/Chinese/Korean)."""
    if not text:
        return 0
    return len(WORD_RE.findall(text))


def estimate_tokens(text: str) -> int:
    """
    Cheap token estimate: max(chars/4, words*1.33).

    The words term keeps code, URLs and CJK from being under-counted (they burn
    far more tokens per character than prose).
    """
    if not text:
        return 0
    by_chars = len(text) / CHARS_PER_TOKEN
    by_words = count_words(text) * 1.33
    return max(1, int(max(by_chars, by_words)))


def reading_time_minutes(text: str) -> int:
    """Whole minutes at 200 wpm (min 1 for non-empty text)."""
    words = count_words(text)
    if words == 0:
        return 0
    return max(1, round(words / 200))


# --------------------------------------------------------------------------- #
# Sentences
# --------------------------------------------------------------------------- #

# Split after ., !, ? (or CJK full stop) when followed by whitespace + a quote,
# bracket or capital - the standard heuristic that avoids "Dr. No" style cuts.
_SENTENCE_SPLIT_RE = re.compile(
    r"""
    (?<=[.!?\u3002\uff01\uff1f])      # preceded by sentence-final punctuation
    (?=\s+)                            # followed by whitespace
    (?=\s*["'\u201c\u2018(\[A-Z0-9\u3040-\u30ff\u4e00-\u9fff])
    |
    (?<=[.!?])(?=\s{2,})               # two spaces = hard break in prose
    """,
    re.VERBOSE,
)


def split_into_sentences(text: str) -> list[str]:
    """Split into sentences, protecting URLs, common abbreviations and decimals."""
    text = (text or "").strip()
    if not text:
        return []

    # Placeholder-guard patterns that end in "." but do not close a sentence.
    protected = re.sub(
        r"(?i)\b(" + "|".join(re.escape(a) for a in _ABBREVIATIONS) + r")\.",
        lambda m: m.group(0).replace(".", "\u241a"),
        text,
    )
    protected = re.sub(r"https?://\S+", lambda m: m.group(0).replace(".", "\u241a"), protected)
    protected = re.sub(r"\b\d+\.\d+\b", lambda m: m.group(0).replace(".", "\u241a"), protected)

    parts = _SENTENCE_SPLIT_RE.split(protected)
    sentences = [p.replace("\u241a", ".").strip() for p in parts if p and p.strip()]
    return sentences or [protected.replace("\u241a", ".").strip()]


@dataclass(frozen=True)
class Sentence:
    """A sentence with its character span, used by overlap-aware chunking."""

    text: str
    start: int
    end: int


def sentences_with_offsets(text: str) -> list[Sentence]:
    """Sentences plus exact (start, end) offsets, so chunk boundaries stay lossless."""
    out: list[Sentence] = []
    cursor = 0
    for sentence in split_into_sentences(text):
        idx = text.find(sentence, cursor)
        if idx < 0:  # normalisation changed the string; fall back to a running cursor
            idx = cursor
        out.append(Sentence(text=sentence, start=idx, end=idx + len(sentence)))
        cursor = idx + len(sentence)
    return out


# --------------------------------------------------------------------------- #
# Snippets & similarity
# --------------------------------------------------------------------------- #


def make_snippet(text: str, query: str, *, max_chars: int = 320) -> str:
    """
    Query-aware excerpt for source cards/highlighting.

    Centers on the first shared keyword instead of the paragraph start, which is
    what actually helps a human verify a citation.
    """
    text = normalize_whitespace(text)
    if len(text) <= max_chars:
        return text

    lowered = text.lower()
    keywords = re.findall(r"[a-z0-9]{4,}", (query or "").lower())
    hit = next((lowered.find(word) for word in keywords if lowered.find(word) != -1), -1)
    if hit == -1:
        return text[:max_chars].rsplit(" ", 1)[0] + "…"

    start = max(0, hit - max_chars // 3)
    end = min(len(text), start + max_chars)
    prefix = "…" if start > 0 else ""
    suffix = "…" if end < len(text) else ""

    window = text[start:end]
    # Skip a partial word at each cut edge so the excerpt reads naturally.
    if prefix and " " in window[:24]:
        window = window.split(" ", 1)[1]
    if suffix and " " in window:
        window = window.rsplit(" ", 1)[0]
    return f"{prefix}{window.strip()}{suffix}"


def jaccard_similarity(a: str, b: str, *, shingle_size: int = 5) -> float:
    """
    Word-shingle Jaccard similarity in ``[0, 1]``.

    Used to drop near-duplicate chunks (nav boilerplate repeated across pages)
    before they eat the context budget. Cheap and language-agnostic.
    """
    ta = WORD_RE.findall((a or "").lower())
    tb = WORD_RE.findall((b or "").lower())
    if not ta or not tb:
        return 0.0
    if len(ta) < shingle_size or len(tb) < shingle_size:
        return 1.0 if set(ta) == set(tb) else 0.0
    sa = {tuple(ta[i : i + shingle_size]) for i in range(len(ta) - shingle_size + 1)}
    sb = {tuple(tb[i : i + shingle_size]) for i in range(len(tb) - shingle_size + 1)}
    union = len(sa | sb)
    return len(sa & sb) / union if union else 0.0


def highlight_terms(text: str, query: str, *, wrap: str = "**{}**", max_hits: int = 8) -> str:
    """
    Bold the query terms inside an excerpt (the frontend renders markdown).

    Implemented as a single pass over merged match spans rather than repeated
    ``re.sub`` calls: successive substitutions would otherwise rewrite text that
    a previous term already wrapped. Only terms of 4+ characters count, and the
    number of highlights is capped, so boilerplate pages do not turn into an
    unreadable wall of bold.
    """
    terms = sorted(
        set(re.findall(r"[a-z0-9]{4,}", (query or "").lower())),
        key=len,
        reverse=True,
    )[:8]
    if not terms or not text:
        return text

    # ``\w*`` after the term so "vector" also highlights "vectors"/"Vector's":
    # partial highlighting reads as a bug, and case-insensitivity means the first
    # capitalised occurrence is wrapped like any other.
    spans: list[tuple[int, int]] = []
    for term in terms:
        for match in re.finditer(rf"(?<!\w){re.escape(term)}\w*", text, flags=re.I):
            spans.append((match.start(), match.end()))
    if not spans:
        return text

    # Merge overlapping spans (e.g. "model" inside "models") then apply.
    spans.sort()
    merged: list[tuple[int, int]] = [spans[0]]
    for start, end in spans[1:]:
        last_start, last_end = merged[-1]
        if start <= last_end:
            merged[-1] = (last_start, max(last_end, end))
        else:
            merged.append((start, end))

    out: list[str] = []
    cursor = 0
    for start, end in merged[:max_hits]:
        out.append(text[cursor:start])
        out.append(wrap.format(text[start:end]))
        cursor = end
    out.append(text[cursor:])
    return "".join(out)


def truncate(text: str, max_chars: int, *, suffix: str = "…") -> str:
    """Single-line-friendly truncation that never cuts a word in half."""
    text = text or ""
    if len(text) <= max_chars:
        return text
    cut = text[: max(0, max_chars - len(suffix))]
    return (cut.rsplit(" ", 1)[0] if " " in cut else cut) + suffix
