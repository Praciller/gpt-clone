export const LIVE_INPUT_BYTE_LIMIT = 3_500

export function appendTextAttachment(draft: string, fileName: string, text: string) {
  const content = `${draft}${draft.trim() ? '\n\n' : ''}[Attached file: ${fileName}]\n${text}`
  return {
    content,
    utf8Bytes: new TextEncoder().encode(content).byteLength,
  }
}
