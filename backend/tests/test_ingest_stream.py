"""Live ingestion progress stream test (U-ING-04).

The SSE endpoint must emit an immediate ``data:`` snapshot in the same shape
as ``GET /api/ingest/jobs`` so the frontend watcher can swap polling for the
stream without changing consumers.
"""

import json


def test_jobs_stream_emits_first_snapshot(client) -> None:
    with client.stream("GET", "/api/ingest/jobs/stream") as response:
        assert response.status_code == 200
        assert response.headers["content-type"].startswith("text/event-stream")
        for line in response.iter_lines():
            if line.startswith("data:"):
                payload = json.loads(line.removeprefix("data:").strip())
                assert "items" in payload and "count" in payload
                break
        else:  # pragma: no cover - loop exhausted without a frame
            raise AssertionError("stream closed before emitting a snapshot")
