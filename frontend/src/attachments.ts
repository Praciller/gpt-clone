export const LIVE_INPUT_BYTE_LIMIT = 3_500

export function appendTextAttachment(draft: string, fileName: string, text: string) {
  const content = `${draft}${draft.trim() ? '\n\n' : ''}[Attached file: ${fileName}]\n${text}`
  return {
    content,
    utf8Bytes: new TextEncoder().encode(content).byteLength,
  }
}

// Re-encode a single frame to bound the payload and strip camera metadata.
export async function prepareImage(file: File) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 5_000_000) {
    throw new Error('Choose a JPEG, PNG or WebP image up to 5 MB.')
  }
  const bitmap = await createImageBitmap(file).catch(() => { throw new Error('This image could not be opened.') })
  try {
    const canvas = document.createElement('canvas')
    const scale = Math.min(1, 896 / Math.max(bitmap.width, bitmap.height))
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Image processing is unavailable on this browser.')
    context.fillStyle = 'white'
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    for (const quality of [0.86, 0.68, 0.45]) {
      const jpeg = canvas.toDataURL('image/jpeg', quality)
      if (jpeg.length <= 600_000 && jpeg.startsWith('data:image/jpeg;base64,')) return jpeg
    }
    throw new Error('Please crop this image or choose a smaller one.')
  } finally {
    bitmap.close()
  }
}

export type DraftAttachment = {
  name: string
  text: string
  image?: string
  pdf?: string
  keepForVoice?: boolean
}

export async function preparePdf(file: File): Promise<string> {
  if (file.size > 4_000_000) throw new Error('Choose a PDF smaller than 4 MB.')
  const bytes = await file.arrayBuffer()
  const content = new TextDecoder('latin1').decode(bytes)
  if (!content.startsWith('%PDF-') || !content.slice(-1024).includes('%%EOF')) {
    throw new Error('This file does not appear to be a complete PDF.')
  }
  if (content.includes('/Encrypt')) throw new Error('Please upload an unencrypted PDF.')
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('Could not read this PDF.'))
    reader.readAsDataURL(new Blob([bytes], { type: 'application/pdf' }))
  })
}
