# 0006 · Gemini Live conversations

## Decision

Use a same-origin WebSocket relay to Gemini Live 1. It adds one network hop but keeps the provider credential, model, allowed messages and budgets on the server. The text chat pipeline remains independent. Browser dictation followed by text-to-speech would depend on device language support and lose turn-taking during playback.

The server checks the origin, session cookie and requested workspace. The first message confirms consent and selects Thai or English. After setup the client sends 40 ms frames of 16 kHz PCM16 mono and an explicit end signal. The browser plays 24 kHz PCM and clears queued buffers when Gemini detects an interruption. Muting disables the track and pauses transport. Permission failure never starts a socket. A dropped call requires an explicit restart.

The original standalone call design was revised to support voice continuity. The client explicitly accepts transcript storage and supplies the current conversation ID. The server checks ownership and temporary status and loads recent completed text using the same budget as chat. The Live 1 endpoint receives a single user-role reference with speaker labels and turnComplete false. Profile settings and messages from other chats stay out of the call. [ADR 0007](0007-voice-files.md) extends this protocol to selected attachments.

The server commits provider transcripts to the usual chat_turns and messages tables at turn completion or interruption. It creates a conversation on the first nonempty turn. No browser-supplied transcript is accepted. The browser stops capture immediately on hang-up and waits for the server to confirm the final write before fetching the chat. Captions received before disconnection can survive as interrupted replies. Untranscribed speech and audio are not stored. Temporary and project chats follow the same rules as text.

 Google processes the audio under its [free-tier terms](https://ai.google.dev/gemini-api/terms). As with Gemini file uploads, eligibility relies on user confirmation. Keep billing disabled.

## Limits and release checks

A start reserves one request and 12,000 token units in existing daily counters. This is a budgeting estimate, not metered usage. The relay limits calls to 180 seconds, one per workspace and three per API process. The current deployment uses one worker. Before scaling out, move concurrent leases to shared storage.

Run the default demo checks with simulated audio and upstream responses. On private TLS, then production, use synthetic Thai speech to check two arithmetic turns in one connection. Interrupt a long reply with a new question. Verify audible sample data, captions, mute, track shutdown, a saved transcript after reload, no duplicate turns, isolation across guests and a typed follow-up. Never capture real microphone input in fixtures or logs.

Disable GEMINI_LIVE_ENABLED and recreate the API if calls fail or usage is unexpected. Refresh clients. Roll back both images together for proxy regressions. No migration is required.
