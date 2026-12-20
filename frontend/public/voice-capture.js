// Average over one 16 kHz sample interval, including fractional boundaries at 44.1 kHz.
class VoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super()
    this.width = sampleRate / 16000
    this.remaining = this.width
    this.sum = 0
    this.frame = new Int16Array(640)
    this.index = 0
  }

  process(inputs) {
    const channel = inputs[0]?.[0]
    if (!channel) return true
    for (const sample of channel) {
      const take = Math.min(this.remaining, 1)
      this.sum += sample * take
      this.remaining -= take
      if (this.remaining > 0) continue
      const value = Math.max(-1, Math.min(1, this.sum / this.width))
      this.frame[this.index++] = Math.round(value * 32767)
      if (this.index === this.frame.length) {
        this.port.postMessage(this.frame.buffer, [this.frame.buffer])
        this.frame = new Int16Array(640)
        this.index = 0
      }
      this.remaining = this.width - (1 - take)
      this.sum = sample * (1 - take)
    }
    return true
  }
}
registerProcessor('voice-capture', VoiceCapture)
