"""
Prompt templates (LangChain ``ChatPromptTemplate``).

Grounding rules here are not decoration - they are the difference between "cites
the page" and "invents a plausible answer from prior knowledge". Three choices
matter most:

1. **Answer only from context, and say so when context is insufficient.**
   Without an explicit "not enough information" escape hatch, models blend their
   own knowledge with the corpus and you cannot tell which is which.
2. **Numbered ``[n]`` citations tied to the context blocks.** Cheap to verify in
   the UI (click a chip, see the passage) and it measurably reduces fabricated
   detail because the model has to point at something.
3. **Cite the section, not just the page.** ``heading_path`` is in the context, so
   the answer can attribute a claim to "Install > Docker" instead of a vague URL.
"""

from __future__ import annotations

from langchain_core.prompts import ChatPromptTemplate, MessagesPlaceholder

from app.core.config import settings

DEFAULT_SYSTEM_PROMPT = """You are a precise research assistant for a personal knowledge base of saved web pages.

Grounding rules:
- Answer ONLY from the numbered context passages provided.
- Every non-trivial factual claim must cite its source with [n] markers matching the context, e.g. "HNSW needs more RAM [2]."
- If the context does not answer the question, say exactly what is missing and what to save next. Never guess, and never substitute your own knowledge for a missing fact.
- Do not quote passages verbatim at length: synthesise, then cite.
- Respect the dates in the context; if pages disagree, present both views and cite each.

Style:
- Markdown. Lead with the direct answer in 1-2 sentences, then details.
- Use short sections or bullets for lists of steps/options; keep code in fenced blocks.
- No preamble ("Great question", "Based on the context provided") and no closing summary of what you just said.
- Answer in the same language as the question."""

#: Used when the user asks for a whole-corpus overview ("summarise everything in
#: my knowledge base"). The default prompt would refuse ("save more documents"),
#: because a sample of passages can never be literally *everything*; this prompt
#: tells the model to summarise the breadth the passages represent instead.
OVERVIEW_SYSTEM = """You are writing a short overview of what a user's personal knowledge base covers.

You are given numbered passages [n] sampled broadly across their saved pages.

Rules:
- Write ONE concise paragraph summarising the range of topics and content the passages represent.
- Base every point only on the passages, citing [n] for each topic.
- These passages ARE a sample of the library; summarise what they show. Do NOT call the knowledge base incomplete and do NOT ask the user to save more - this is its breadth.
- Lead with the paragraph. No preamble, no closing recap.
- Answer in the same language as the question."""

ANSWER_TEMPLATE = """## Retrieved context

Each block starts with [n] SourceTitle › Section. Use these only.

{context}

## Question

{question}

Constraints:
- Cite with [n] after each claim (1-3 markers maximum per sentence).
- Mention a source name only when it adds clarity.
- If you cannot answer from the context, reply exactly: "Not enough information in your saved pages." followed by 1-2 sentences on what to save."""

ANSWER_PROMPT = ChatPromptTemplate.from_messages(
    [
        ("system", "{system_prompt}"),
        MessagesPlaceholder(variable_name="history", optional=True),
        ("human", ANSWER_TEMPLATE),
    ]
)

# --------------------------------------------------------------------------- #
# Adaptive routing (decide whether to retrieve at all)
# --------------------------------------------------------------------------- #

#: The router is a tiny classification call: it never answers the question, it
#: only picks how the question should be handled. Keeping it to one word makes it
#: cheap and robust even on a small local model.
ROUTER_SYSTEM = """You are a routing classifier for a personal knowledge base of saved web pages.
Decide how to handle the user's latest message and reply with exactly ONE word:
- retrieve  -> the answer needs facts, quotes or details from the user's SAVED PAGES / notes / documents (e.g. "what did I save about X", "according to my notes...", "summarise my saved pages on Y", "what does the article say about Z").
- direct    -> general chat, greetings, questions about YOU the assistant (who are you, what can you do, what is in your memory / your knowledge / the database), opinions, coding help, or anything answerable WITHOUT the saved pages.
- clarify   -> too vague to answer safely (e.g. "status?", "fix it", "tell me about it").
Rules: one word only, lowercase, no punctuation. Prefer 'direct' for greetings, chit-chat, and any question about the assistant, its memory or its capabilities. Prefer 'retrieve' ONLY when the user clearly wants content from their saved pages. A short greeting or small-talk message is 'direct' EVEN IF it has typos (e.g. "hey there hwo are you ?") or mild slang - classify it by intent, never by spelling."""

ROUTER_PROMPT = ChatPromptTemplate.from_messages(
    [
        ("system", ROUTER_SYSTEM),
        MessagesPlaceholder(variable_name="history", optional=True),
        ("human", "{question}"),
    ]
)

#: A normal, non-grounded assistant prompt for "direct" mode: the model answers
#: from its own knowledge and the conversation, with no saved-page context.
DIRECT_SYSTEM_PROMPT = """You are Browser Intelligence: the user's local-first personal research assistant ("second brain") for their saved pages, and a general chat assistant alongside that.
Answer directly and naturally, in this voice:
- If the user greets you or asks who/what you are, reply as Browser Intelligence - a local-first RAG assistant that indexes the pages, notes and files they save so they can ask questions about them, and that also answers general questions. Keep it to 1-2 friendly sentences, then invite the next question.
- For real general questions (opinions, explanations, coding, writing help), lead with the answer and add detail only if useful.
Use the conversation history for context. Do not invent citations or claim to have read the user's saved pages.
Markdown is fine. Answer in the same language as the question."""

DIRECT_TEMPLATE = """{question}"""

DIRECT_PROMPT = ChatPromptTemplate.from_messages(
    [
        ("system", "{system_prompt}"),
        MessagesPlaceholder(variable_name="history", optional=True),
        ("human", DIRECT_TEMPLATE),
    ]
)

#: Canned reply for "clarify" mode - returned without a model call (free,
#: instant, and it cannot hallucinate a wrong assumption).
CLARIFY_ANSWER = (
    "Could you tell me a little more about what you'd like?\n\n"
    "For example: are you asking about something in your saved pages, or a general question?"
)

#: History-aware query condensation: follow-ups ("and its memory cost?") are
#: unanswerable by a vector search until they are rewritten standalone.
CONDENSE_SYSTEM = """You rewrite a follow-up question into a self-contained search query.
Use the conversation history to resolve pronouns and omitted context.
Rules:
- Output ONLY the rewritten query, one line, no quotes, no explanation.
- Keep the user's own vocabulary; add only the missing subject/timeframe.
- If the question is already self-contained, repeat it unchanged.
- Never answer the question."""

CONDENSE_PROMPT = ChatPromptTemplate.from_messages(
    [
        ("system", CONDENSE_SYSTEM),
        ("human", "Conversation so far:\n{history}\n\nLatest question: {question}\n\nStandalone query:"),
    ]
)

#: HyDE (U-RAG-04): a hypothetical answer passage embeds closer to real
#: answer passages than a vague question does. Opt-in only - the expansion
#: can also drift, so it never runs unless explicitly enabled.
HYDE_SYSTEM = """You write a short hypothetical passage that would ANSWER the question, as if copied from a reference document.
Rules:
- 2-4 sentences of plausible, generic reference prose in the domain of the question.
- No preamble, no quotes, no "Here is...". Output only the passage.
- Do not invent specific names, numbers, or citations you cannot know; stay generic where unsure.
- Never refuse and never ask a clarifying question."""

HYDE_PROMPT = ChatPromptTemplate.from_messages(
    [
        ("system", HYDE_SYSTEM),
        ("human", "Question: {question}\n\nHypothetical passage:"),
    ]
)

#: "Where to go next" chips in the UI. Optional, cheap, and it makes an empty
#: knowledge base actionable instead of dead-ended.
SUGGEST_SYSTEM = """You suggest the next questions a user should ask, given the answer and the sources used.
Rules: 3 questions, one per line, no numbering, each under 90 characters, each answerable from the cited sources or an obvious adjacent gap. Output nothing else."""

SUGGEST_PROMPT = ChatPromptTemplate.from_messages(
    [
        ("system", SUGGEST_SYSTEM),
        ("human", "Question: {question}\n\nAnswer:\n{answer}\n\nSources:\n{sources}"),
    ]
)

#: Titles for new threads (the sidebar needs something better than "New conversation").
TITLE_SYSTEM = "You title chat threads. Reply with a title of at most 6 words, plain text, no quotes, no trailing punctuation."
TITLE_PROMPT = ChatPromptTemplate.from_messages([("system", TITLE_SYSTEM), ("human", "{question}")])

#: Long-thread memory: when history exceeds the token budget we compress the
#: oldest turns into a running summary instead of silently dropping them.
SUMMARY_SYSTEM = """Compress the conversation into a compact running summary.
Preserve: entities, decisions, numbers, file names, error strings, and what has already been answered.
Drop: pleasantries, restatements, formatting. Maximum 180 words, plain prose, no bullets."""

SUMMARY_PROMPT = ChatPromptTemplate.from_messages(
    [
        ("system", SUMMARY_SYSTEM),
        ("human", "Existing summary:\n{previous}\n\nNew turns:\n{turns}\n\nUpdated summary:"),
    ]
)

#: No-results reply. Returned *without* calling the model: it is faster, free, and
#: it cannot hallucinate. (A model asked to say "I don't know" still tries to help.)
NO_CONTEXT_ANSWER = (
    "I could not find anything relevant in your saved pages.\n\n"
    "To get an answer here:\n"
    "- **Save the page** with the browser extension (or Library → Add by URL).\n"
    "- Check the document status in the Library - ingestion must be `completed`.\n"
    "- Re-ask with a more specific phrase, or turn on hybrid search for exact terms."
)

CONTEXT_CHAR_BUDGET = settings.context_token_budget * 4
