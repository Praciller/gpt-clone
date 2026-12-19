"""Small standard-library load check for the local no-cost demo mode."""

from __future__ import annotations

import argparse
import concurrent.futures
import http.cookiejar
import json
import math
import statistics
import time
import urllib.error
import urllib.request
import uuid


def make_request(
    opener: urllib.request.OpenerDirector,
    url: str,
    method: str = "GET",
    payload: dict[str, object] | None = None,
    timeout: float = 30,
) -> tuple[int, bytes, dict[str, str]]:
    data = None if payload is None else json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={"Accept": "application/json", "Content-Type": "application/json"},
    )
    try:
        with opener.open(request, timeout=timeout) as response:
            return response.status, response.read(), dict(response.headers.items())
    except urllib.error.HTTPError as error:
        body = error.read()
        raise RuntimeError(
            f"{method} {url} returned HTTP {error.code}: {body[:300].decode('utf-8', 'replace')}"
        ) from error


def worker(base_url: str, user_index: int, turns: int) -> list[tuple[float, float]]:
    cookie_jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cookie_jar))
    _, session_body, _ = make_request(opener, f"{base_url}/api/session")
    session = json.loads(session_body)
    if session.get("mode") != "demo":
        raise RuntimeError("Load smoke only runs in demo mode; no provider calls were made.")

    _, conversation_body, _ = make_request(
        opener, f"{base_url}/api/conversations", "POST", {}
    )
    conversation = json.loads(conversation_body)
    conversation_id = conversation["id"]
    timings: list[tuple[float, float]] = []

    for turn_index in range(turns):
        turn = {"clientTurnId": str(uuid.uuid4()), "content": f"Demo load prompt {user_index}-{turn_index}"}
        started = time.perf_counter()
        request = urllib.request.Request(
            f"{base_url}/api/conversations/{conversation_id}/turns",
            data=json.dumps(turn).encode("utf-8"),
            method="POST",
            headers={
                "Accept": "text/event-stream",
                "Content-Type": "application/json",
                "Cache-Control": "no-cache",
            },
        )
        events: list[dict[str, object]] = []
        first_delta_seconds: float | None = None
        with opener.open(request, timeout=30) as response:
            if response.status != 200:
                raise RuntimeError(f"Turn returned HTTP {response.status}")
            for raw_line in response:
                line = raw_line.decode("utf-8").strip()
                if line.startswith("data:"):
                    event = json.loads(line[5:].strip())
                    events.append(event)
                    if event.get("type") == "delta" and event.get("text") and first_delta_seconds is None:
                        first_delta_seconds = time.perf_counter() - started

        event_types = [event.get("type") for event in events]
        if "failed" in event_types:
            failure = next(event for event in events if event.get("type") == "failed")
            raise RuntimeError(f"Demo turn failed: {failure.get('detail', 'unknown error')}")
        if "accepted" not in event_types or "completed" not in event_types:
            raise RuntimeError(f"Incomplete SSE turn; received event types: {event_types}")
        if not any(event.get("type") == "delta" and event.get("text") for event in events):
            raise RuntimeError("Demo turn completed without any streamed text delta.")
        if first_delta_seconds is None:
            raise RuntimeError("Demo turn completed without a measurable first text delta.")
        timings.append((first_delta_seconds, time.perf_counter() - started))

    _, saved_body, _ = make_request(
        opener, f"{base_url}/api/conversations/{conversation_id}"
    )
    saved = json.loads(saved_body)
    if len(saved.get("messages", [])) != turns * 2:
        raise RuntimeError(f"Expected {turns * 2} persisted messages, got {len(saved.get('messages', []))}.")
    return timings


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", default="http://127.0.0.1:8080")
    parser.add_argument("--users", type=int, default=8, help="Concurrent demo sessions (1–20).")
    parser.add_argument("--turns", type=int, default=2, help="Turns per session (1–5).")
    args = parser.parse_args()
    if not 1 <= args.users <= 20:
        parser.error("--users must be between 1 and 20")
    if not 1 <= args.turns <= 5:
        parser.error("--turns must be between 1 and 5")

    base_url = args.base_url.rstrip("/")
    _, body, _ = make_request(urllib.request.build_opener(), f"{base_url}/api/session")
    if json.loads(body).get("mode") != "demo":
        parser.error("The app is in live mode. The no-cost load smoke check requires demo mode.")

    started = time.perf_counter()
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.users) as pool:
        futures = [pool.submit(worker, base_url, index, args.turns) for index in range(args.users)]
        timings = [timing for future in futures for timing in future.result()]
    total = time.perf_counter() - started
    first_delta = sorted(timing[0] for timing in timings)
    turn_total = sorted(timing[1] for timing in timings)
    p95_index = max(0, math.ceil(len(timings) * 0.95) - 1)
    print(
        f"PASS demo load: users={args.users}, turns={len(timings)}, "
        f"elapsed={total:.2f}s, mean_ttft={statistics.mean(timing[0] for timing in timings):.3f}s, "
        f"p95_ttft={first_delta[p95_index]:.3f}s, "
        f"mean_turn={statistics.mean(timing[1] for timing in timings):.3f}s, "
        f"p95_turn={turn_total[p95_index]:.3f}s"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
