# 0007 · Reuse selected attachments in a voice call

## Decision

A typed answer may omit details that a speaker asks about later. Store the actual submitted JPEG or PDF only when the Gemini turn requests `keepForVoice`. The composer shows a checked option under each eligible file. The confirmation summarizes the selection. Cancelling keeps the draft and its choice, while replacing the file starts a new choice. Older clients omit it and retain nothing. Existing text-only history cannot reconstruct a file.

Use a private PostgreSQL table keyed to the original message. It participates in the same transaction and deletion cascade. This supports signed-in devices without adding a storage service. A transaction advisory lock serializes size checks against 16 MB per workspace and 256 MB across active files. Exceeding either rejects the upload with 413. Expiry is the earlier of 24 hours and the temporary chat deadline. Reads enforce expiry independently of hourly cleanup. Exclude `voice_files` data from logical backups. These limits concern active payloads. PostgreSQL storage overhead, dead tuples and WAL require additional disk space.

## Call contract

History returns `voiceFileUntil` on available attachments. The opening frame can select one `imageMessageId` and one `pdfMessageId`. Validate the workspace, chat, type and expiry before opening the provider connection. Unavailable files close with 4410. The browser can retry without those selections. No file download endpoint is exposed.

Live 1 accepts the image as inline context. A native PDF part was rejected in a provider test. Instead expose a single read_pdf function only for a selected PDF. Recheck the session and file before reading. Gemini Flash-Lite receives the document and question on demand. Limit each call to four reads with individual 18-second timeouts and existing provider admission and usage budgets. Treat file contents as untrusted. The model can ask a question but cannot choose a file path, URL or another chat. Ignore the intermediate tool completion when saving transcripts. Cancel pending work on interruption or hang-up.

## Verification and recovery

Use synthetic files whose answers are absent from typed history. Reload, ask both questions by voice, confirm spoken answers and verify one transcript pair per turn after reload. Check expiry, workspace isolation, deletion, capacity and one-time uploads separately. Watch for relay errors, 413 responses, PDF read failures and database growth.

Migration 007 is additive. To revert, restore the previous API and web images together and keep the schema. The previous API has no expiry worker for this table. Schedule deletion of expired rows until cleanup resumes.
