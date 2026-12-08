"""
A minimal but faithful in-process Ollama daemon for the test suite.

Why a fake *server* instead of mocking ``langchain_ollama``: the whole risk of this
feature lives in the integration seam - what our settings do to the JSON body that
``ChatOllama``/``OllamaEmbeddings`` POST to ``/api/chat`` and ``/api/embed``, and how
NDJSON streaming is parsed back. A mock of the LangChain class tests our guess about
that library; an HTTP server that speaks Ollama's wire protocol tests the real
thing. The endpoint shapes below follow Ollama's documented API:

    GET  /api/version   {"version": "..."}
    GET  /api/tags      {"models": [{"name": "..."}, ...]}
    POST /api/show      {"model": ..., "model_info": {...}, "capabilities": [...]}
    POST /api/embed     {"model", "input": [..], "dimensions"?, "options"?, "keep_alive"?}
                        -> {"embeddings": [[floats], ...]}
    POST /api/chat      {"model", "messages", "options"?, "stream", "keep_alive"?}
                        -> one JSON object, or NDJSON objects ending with {"done": true}

Every request is recorded on ``server.requests`` so tests can assert what we actually
sent (``num_ctx``, ``num_predict``, prefixes, batch sizes), not merely what we asked
LangChain to send.
"""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any


def _vector_for(text: str, dim: int) -> list[float]:
    """
    A deterministic vector that *identifies its input*.

    ``v[0]`` encodes the input length and ``v[1]`` a cheap checksum, so a test can
    prove input/output ordering and detect a shuffled or mis-batched response - the
    silent-corruption bugs that a constant ``[0.1]*768`` stub would hide.
    """
    checksum = sum(ord(char) for char in text) % 1000
    return [float(len(text)), checksum / 1000.0] + [0.0] * max(0, dim - 2)


class _Handler(BaseHTTPRequestHandler):
    """Request handler bound to the state carried by its server instance."""

    protocol_version = "HTTP/1.1"

    # ---------------------------------------------------------------- plumbing
    def _body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            return json.loads(raw or b"{}")
        except json.JSONDecodeError:  # pragma: no cover - guards against a bad client
            self.server.requests.append(
                {"path": self.path, "invalid_json": raw[:100].decode(errors="replace")}
            )
            return {}

    def _json(self, payload: dict[str, Any], code: int = 200) -> None:
        data = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _ndjson(self, lines: list[dict[str, Any]]) -> None:
        data = "".join(json.dumps(line) + "\n" for line in lines).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args: Any) -> None:
        pass

    # ----------------------------------------------------------------- routes
    def do_GET(self) -> None:
        if self.path == "/api/version":
            self._json({"version": self.server.state["version"]})
        elif self.path == "/api/tags":
            self._json({"models": [{"name": name} for name in self.server.state["models"]]})
        elif self.path == "/api/ps":
            # Models resident in memory. Tests can set ``state["running"] = []`` to
            # simulate a cold daemon (installed but not loaded) and prove that the
            # LLM health probe does not cold-load a model.
            self._json({"models": [{"name": name} for name in self.server.state["running"]]})
        else:
            self._json({"error": "not found"}, 404)

    def do_POST(self) -> None:
        body = self._body()
        # `self.server` is the HTTP server object (which carries `.requests` and
        # `.state`), not the FakeOllamaServer wrapper - a mix-up here shows up as the
        # daemon "closing the connection", so keep the attribute names obvious.
        self.server.requests.append({"path": self.path, **body})
        state = self.server.state

        if self.path == "/api/show":
            self._json(
                {
                    "model": body.get("model", ""),
                    "license": "test",
                    "modelfile": "FROM test",
                    "parameters": "",
                    "template": "",
                    "details": {"family": "fake"},
                    "model_info": {
                        "general.architecture": "fake",
                        "fake.embedding_length": state["embed_dim"],
                    },
                    "capabilities": ["completion", "embeddings"],
                }
            )
            return

        if self.path == "/api/embed":
            if state["fail_embed_times"] > 0:
                state["fail_embed_times"] -= 1
                self._json({"error": "temporary failure (injected)"}, 500)
                return
            inputs = body.get("input") or []
            if isinstance(inputs, str):
                inputs = [inputs]
            dim = int(body.get("dimensions") or state["embed_dim"])
            self._json({"embeddings": [_vector_for(str(text), dim) for text in inputs]})
            return

        if self.path == "/api/chat":
            model = body.get("model", "")
            if model not in state["models"] and f"{model}:latest" not in state["models"]:
                # Real Ollama answers 404 with {"error":"model not found"}; matching
                # that is what makes our healthcheck's "pull it first" message fire.
                self._json({"error": "model not found"}, 404)
                return
            reply = state["reply"]
            if body.get("stream"):
                words = reply.split()
                lines = [
                    {
                        "model": model,
                        "created_at": "2026-01-01T00:00:00.000000Z",
                        "message": {
                            "role": "assistant",
                            "content": word + (" " if index < len(words) - 1 else ""),
                        },
                        "done": False,
                    }
                    for index, word in enumerate(words)
                ]
                lines.append(
                    {
                        "model": model,
                        "created_at": "2026-01-01T00:00:00.000000Z",
                        "message": {"role": "assistant", "content": ""},
                        "done": True,
                        "done_reason": "stop",
                        "prompt_eval_count": 12,
                        "eval_count": len(words),
                    }
                )
                self._ndjson(lines)
                return
            self._json(
                {
                    "model": model,
                    "created_at": "2026-01-01T00:00:00.000000Z",
                    "message": {"role": "assistant", "content": reply},
                    "done": True,
                    "done_reason": "stop",
                    "prompt_eval_count": 12,
                    "eval_count": len(reply.split()),
                }
            )
            return

        self._json({"error": "not found"}, 404)


class FakeOllamaServer:
    """
    Context manager around ``ThreadingHTTPServer`` with mutable test state.

    ``embed_dim`` and ``fail_embed_times`` exist so a test can create the two failure
    modes that matter operationally - a model whose vector width disagrees with the
    column, and a daemon that blips mid-batch - without any network trickery.
    """

    def __init__(
        self,
        models: tuple[str, ...] = ("llama3.1:8b", "nomic-embed-text"),
        *,
        reply: str = "RAG uses retrieved passages [1].",
        embed_dim: int = 768,
        port: int = 0,
        host: str = "127.0.0.1",
    ) -> None:
        # port=0 (the default) asks the OS for a free one, so parallel tests never
        # collide; a fixed port is what scripts/fake_ollama.py uses to land on
        # Ollama's standard 11434 and need no backend configuration at all.
        self.httpd = ThreadingHTTPServer((host, port), _Handler)
        self.httpd.daemon_threads = True
        self.httpd.state: dict[str, Any] = {  # type: ignore[attr-defined]
            "version": "0.9.9-fake",
            "models": list(models),
            #: Models currently "loaded". Default: the installed set (a warm daemon).
            "running": list(models),
            "reply": reply,
            "embed_dim": embed_dim,
            "fail_embed_times": 0,
        }
        self.httpd.requests: list[dict[str, Any]] = []  # type: ignore[attr-defined]
        self._thread: threading.Thread | None = None

    # ------------------------------------------------------------ lifecycle
    def __enter__(self) -> FakeOllamaServer:
        self._thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *exc: object) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        if self._thread:
            self._thread.join(timeout=2)

    # ------------------------------------------------------------- accessors
    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.httpd.server_address[1]}"

    @property
    def dead_url(self) -> str:
        """A port we have already closed - for the unreachable-daemon tests."""
        spare = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        port = spare.server_address[1]
        spare.server_close()
        return f"http://127.0.0.1:{port}"

    @property
    def requests(self) -> list[dict[str, Any]]:
        return self.httpd.requests  # type: ignore[attr-defined]

    def calls(self, path: str) -> list[dict[str, Any]]:
        return [r for r in self.requests if r.get("path") == path]

    @property
    def state(self) -> dict[str, Any]:
        return self.httpd.state  # type: ignore[attr-defined]
