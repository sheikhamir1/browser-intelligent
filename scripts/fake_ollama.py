"""
Run the test-suite's fake Ollama daemon as a long-lived local process.

This exists so the *local* provider arm can be smoke-tested end to end (FastAPI ->
langchain-ollama -> pgvector -> chat) on a machine with no GPU and no Ollama
install: the fake speaks Ollama's HTTP protocol, so the backend cannot tell the
difference, and every layer under test is the real one. It is a dev/verification
tool, not part of the product - and it is a good way to sanity-check your own
``OLLAMA_*`` settings before pointing anything important at a real daemon.

    python3 scripts/fake_ollama.py --port 11434
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "backend"), str(ROOT / "backend" / "tests")]

from fake_ollama import FakeOllamaServer  # noqa: E402 - path set up above


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=11434)
    parser.add_argument("--embed-dim", type=int, default=768)
    parser.add_argument(
        "--models",
        nargs="*",
        default=["llama3.1:8b", "llama3.2:1b", "nomic-embed-text", "mxbai-embed-large"],
        help="Names to advertise on /api/tags",
    )
    parser.add_argument(
        "--reply",
        default=(
            "Retrieval augmented generation grounds each answer in retrieved passages [1], "
            "which is why the citations point at your own library [2]. With a local model the "
            "retrieval step and the generation step both stay on this machine, so nothing leaves "
            "the box [1]."
        ),
        help="Canned assistant reply (one word per streamed chunk)",
    )
    args = parser.parse_args()

    server = FakeOllamaServer(models=tuple(args.models), reply=args.reply, embed_dim=args.embed_dim, port=args.port)
    print(f"fake ollama on http://127.0.0.1:{args.port} | models: {', '.join(args.models)}", flush=True)
    print("Ctrl-C to stop", flush=True)
    try:
        with server:
            server.httpd.serve_forever()
    except KeyboardInterrupt:
        print("stopped", flush=True)


if __name__ == "__main__":
    main()
