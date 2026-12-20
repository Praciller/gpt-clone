# 0006 · Temporary Gemini Live conversations

## Decision

Use a same-origin WebSocket relay to Gemini Live 1. It adds one network hop but keeps the provider credential, model, allowed messages and budgets on the server. The text chat pipeline remains independent. Browser dictation followed by text-to-speech would depend on device language support and lose turn-taking during playback.

The server checks the origin, session cookie and requested workspace. The first message confirms consent and selects Thai or English. Only 40 ms frames of 16 kHz PCM16 mono are accepted after setup. The browser plays 24 kHz PCM and clears queued buffers when Gemini detects an interruption. Muting disables the track and pauses transport. Permission failure never starts a socket. A dropped call requires an explicit restart.

Calls have no chat, attachment or profile context. Neither audio nor captions are written to the database. Google processes the audio under its [free-tier terms](https://ai.google.dev/gemini-api/terms). As with Gemini file uploads, eligibility relies on user confirmation. Keep billing disabled.

## Limits and release checks

A start reserves one request and 12,000 token units in existing daily counters. This is a budgeting estimate, not metered usage. The relay limits calls to 180 seconds, one per workspace and three per API process. The current deployment uses one worker. Before scaling out, move concurrent leases to shared storage.

Run the default demo checks with simulated audio and upstream responses. On private TLS, then production, use synthetic Thai speech to check two arithmetic turns in one connection. Interrupt a long reply with a new question. Verify audible sample data, captions, mute, track shutdown, no saved messages and healthy text chat. Never capture real microphone input in fixtures or logs.

Disable GEMINI_LIVE_ENABLED and recreate the API if calls fail or usage is unexpected. Refresh clients. Roll back both images together for proxy regressions. No migration is required.
