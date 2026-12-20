# 0005 · One-turn files and public source previews

## Decision

Keep Qwen as the default. Opt in to Gemini separately with a dedicated unbilled project. Accept a single JPEG or PDF inline, and forward it only to a compatible model after the Google disclosure is accepted. Do not silently route a failed request to another provider. An explicit choice avoids forwarding prior conversation text to an unexpected recipient.

Inline files cost extra memory for base64 and cannot be reused on regeneration. They avoid introducing an object store, a second access-control boundary and a retention job. The proxy allows 6 MiB only on turn requests. The API rejects mixed uploads, arbitrary URLs and oversized inputs before reserving an inference slot. PostgreSQL stores the request digest, attachment type flags, text and answer. The file must be reattached for a text retry. [ADR 0007](0007-voice-files.md) adds optional short-term storage for Gemini voice follow-ups. Answers may contain document content.

GitHub and Wikipedia are public, read-only lookups. The browser calls fixed HTTPS origins with credentials omitted. The preview stays editable through removal and replacement before sending. Source text is untrusted content in the user message. It never receives tool execution permissions.

## Release and rollback

Probe the staged model with synthetic JPEG and PDF inputs. Verify streamed output, model identity, a cross-model denial, history without binary data and no requests after cancellation. Check the public health endpoint and provider limits. If Google is unavailable, disable GEMINI_VISION_ENABLED and recreate the API. Clear saved model selection through a refresh. Migration 006 is additive and can remain in place on rollback.
