export type VoiceDestination = {
  conversationId: string | null
  temporary: boolean
  projectId: string | null
  imageMessageId?: string
  pdfMessageId?: string
}

type CallEvents = {
  saved: (conversationId: string) => void
  ended: () => void
  ready: (seconds: number) => void
  speaking: (value: boolean) => void
  reading: (value: boolean) => void
  caption: (role: 'input' | 'output', text: string) => void
  error: (message: string) => void
}

const reasons: Record<number, string> = {
  4401: 'Your session changed. Reload the page to continue.',
  4404: 'This chat is unavailable. Reload and select another chat.',
  4410: 'A file expired or is unavailable. Deselect it or reload this chat.',
  4413: 'Chat or transcript limit reached. Start a new chat to continue.',
  4408: 'Time’s up. Start another call to keep talking.',
  4423: 'Voice is busy. End any other call or try again shortly.',
  4429: 'Gemini Live has reached a usage limit. Try later or use text chat.',
}

// A call owns its audio graph, socket and scheduled buffers, including during permission prompts.
export class LiveAudio {
  private context?: AudioContext
  private stream?: MediaStream
  private socket?: WebSocket
  private capture?: AudioWorkletNode
  private playing = new Set<AudioBufferSourceNode>()
  private next = 0
  private closed = false
  private ending = false
  private timer?: number
  private events: CallEvents

  constructor(events: CallEvents) {
    this.events = events
  }

  async start(workspace: string, language: string, destination: VoiceDestination) {
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) {
      this.fail('Voice requires a modern browser with microphone access over HTTPS.')
      return
    }
    try {
      const ctx = this.context = new AudioContext({ latencyHint: 'interactive' })
      await ctx.resume()
      if (this.closed) return
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      })
      if (this.closed) {
        stream.getTracks().forEach(t => t.stop())
        return
      }
      this.stream = stream
      stream.getAudioTracks()[0].onended = () => this.fail('The microphone was disconnected.')
      await ctx.audioWorklet.addModule('/voice-capture.js')
      if (this.closed) return
      const capture = this.capture = new AudioWorkletNode(ctx, 'voice-capture')
      const url = new URL('/api/voice', location.href)
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
      const socket = this.socket = new WebSocket(url)
      socket.binaryType = 'arraybuffer'
      this.timer = window.setTimeout(() => this.fail('Voice connection timed out. Try again.'), 22000)
      socket.onopen = () => socket.send(JSON.stringify({ consent: true, saveTranscript: true, workspace, language, ...destination }))
      socket.onclose = e => this.fail(reasons[e.code] ?? 'Gemini Live disconnected. Check your network and try again.')
      capture.port.onmessage = ({ data }) => {
        if (stream.getAudioTracks()[0]?.enabled && socket.readyState === WebSocket.OPEN &&
            socket.bufferedAmount < 16000) socket.send(data)
      }
      socket.onmessage = ({ data }) => {
        if (this.closed) return
        if (this.ending && typeof data !== 'string') return
        if (data instanceof ArrayBuffer) {
          this.play(ctx, data)
          return
        }
        const event = JSON.parse(data)
        switch (event.type) {
          case 'saved':
            this.events.saved(event.conversationId)
            break
          case 'ended':
            this.stop()
            this.events.ended()
            break
          case 'ready':
            if (this.ending) return
            clearTimeout(this.timer)
            this.timer = window.setTimeout(() => this.fail(reasons[4408]), event.seconds * 1000 + 3000)
            ctx.createMediaStreamSource(stream).connect(capture)
            capture.connect(ctx.destination) // Processor emits silence locally, never microphone audio.
            this.events.ready(event.seconds)
            break
          case 'readingPdf':
            this.events.reading(true)
            break
          case 'pdfDone':
            this.events.reading(false)
            break
          case 'interrupted':
            this.events.reading(false)
            this.flush()
            this.events.speaking(false)
            break
          case 'input':
          case 'output':
            this.events.caption(event.type, event.text)
            break
        }
      }
    } catch {
      this.fail('Could not start voice. Allow microphone access and check your audio device.')
    }
  }

  mute(value: boolean) {
    this.stream?.getAudioTracks().forEach(track => { track.enabled = !value })
  }

  private play(ctx: AudioContext, data: ArrayBuffer) {
    const samples = new Int16Array(data)
    const buffer = ctx.createBuffer(1, samples.length, 24000)
    const channel = buffer.getChannelData(0)
    for (let i = 0; i < samples.length; i++) channel[i] = samples[i] / 32768
    const source = ctx.createBufferSource()
    source.buffer = buffer
    source.connect(ctx.destination)
    source.onended = () => {
      if (this.playing.delete(source) && !this.playing.size) this.events.speaking(false)
    }
    if (!this.playing.size) this.events.speaking(true)
    this.playing.add(source)
    this.next = Math.max(this.next, ctx.currentTime + 0.025)
    source.start(this.next)
    this.next += buffer.duration
  }

  private flush() {
    this.playing.forEach(source => source.stop())
    this.playing.clear()
    this.next = 0
  }

  private fail(message: string) {
    if (this.closed) return
    this.stop()
    this.events.error(message)
  }

  end() {
    if (this.ending || this.closed) return
    if (this.socket?.readyState !== WebSocket.OPEN) {
      this.stop()
      this.events.ended()
      return
    }
    this.ending = true
    this.releaseAudio()
    clearTimeout(this.timer)
    this.timer = window.setTimeout(() => this.fail('Could not confirm the last transcript. Check your chat.'), 6000)
    this.socket.send('end')
  }

  private releaseAudio() {
    this.stream?.getTracks().forEach(t => t.stop())
    this.capture?.port.close()
    this.capture?.disconnect()
    this.flush()
    void this.context?.close()
    this.context = undefined
  }

  stop() {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.timer)
    if (!this.ending) this.releaseAudio()
    this.socket?.close()
  }
}
