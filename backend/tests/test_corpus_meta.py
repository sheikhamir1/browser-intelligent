"""
Corpus-metadata Q&A: the classifier must be *precise*.

The whole point of ``corpus_meta`` is "answer questions about the LIBRARY, leave
questions about the CONTENT to RAG". So these tests focus on that boundary: the same
kinds of sentence that look similar must be separated correctly, because a false
positive returns a metadata answer when the user wanted a grounded, cited one.
"""
from __future__ import annotations

import pytest

from app.services.rag import corpus_meta, service
from app.services.rag.corpus_meta import CORPUS_META_MODEL


@pytest.mark.parametrize(
    "question",
    [
        "how many data comes from url source and which one of them",
        "which of my pages come from a URL?",
        "how many documents do I have",
        "how many pages are from a website",
        "what did I save recently?",
        "what have I saved most recently",
        "show my documents",
        "list all my saved pages",
        "what is my ingestion status",
        "give me a breakdown of my library",
        "where are my documents stored",
    ],
)
def test_metadata_questions_route_to_the_library(question):
    assert corpus_meta.is_corpus_meta(question) is True


@pytest.mark.parametrize(
    "question",
    [
        "what did i save about docker",
        "summarize the HNSW page",
        "what does my github note say about vectors",
        "explain the WAL section",
        "tell me about FastAPI in my saved repo",
        "what is hybrid search in my notes",
        "how does Ollama work",  # not even about the library
        "hi",
    ],
)
def test_content_questions_stay_with_rag(question):
    assert corpus_meta.is_corpus_meta(question) is False


def test_recent_and_source_intents_are_detected():
    assert "recent" in corpus_meta._intents("what did i save recently")
    assert "sources" in corpus_meta._intents("which pages come from a url")
    assert "status" in corpus_meta._intents("ingestion status")
    assert "count" in corpus_meta._intents("how many documents")


async def test_answer_query_returns_the_metadata_answer(monkeypatch):
    """A metadata question is answered from the table, not the model/retriever."""
    async def fake_db_call(fn, *args, **kwargs):
        return fn(None, *args, **kwargs)  # no real session; the builder is stubbed

    monkeypatch.setattr(service, "db_call", fake_db_call)
    monkeypatch.setattr(
        service.corpus_meta,
        "build_corpus_meta_answer",
        lambda session, question: "STUB-META-ANSWER",
    )

    answer = await service.answer_query(
        "which of my pages come from a URL", persist=False, want_suggestions=False
    )
    assert answer.answer == "STUB-META-ANSWER"
    assert answer.model == CORPUS_META_MODEL  # not misattributed to a chat engine
    assert answer.sources == []


@pytest.mark.parametrize(
    "question",
    [
        "Summarise everything in my knowledge base in one paragraph.",
        "give me an overview of my library",
        "summary of everything i saved",
        "summarize all of my whole knowledge base",
    ],
)
def test_whole_corpus_summary_is_detected(question):
    assert corpus_meta.is_corpus_summary(question) is True


@pytest.mark.parametrize(
    "question",
    [
        "summarise my saved pages on docker",  # a topic, not the whole library
        "what did i save about docker",
        "tell me the summary hwat i have",
        "how many documents do i have",  # metadata, not a summary
    ],
)
def test_topic_and_other_questions_are_not_whole_corpus_summaries(question):
    assert corpus_meta.is_corpus_summary(question) is False