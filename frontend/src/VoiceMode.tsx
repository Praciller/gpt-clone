import { useEffect, useRef, useState } from 'react'
import { Modal } from './ChatDialogs'
import { Icon } from './Icon'
import { LiveAudio, type VoiceDestination } from './liveAudio'
import './voice.css'

type Caption = { role: 'input' | 'output'; text: string }

export function VoiceMode({ workspace, destination, close, tools }: {
  workspace: string
  destination: VoiceDestination
  close: (chat?: string, warning?: string) => void
  tools: () => void
}) {
  const call = useRef<LiveAudio | null>(null)
  const saved = useRef<string | undefined>(undefined)
  const log = useRef<HTMLDivElement>(null)
  const [language, setLanguage] = useState('th')
  const [phase, setPhase] = useState<'idle' | 'connecting' | 'active' | 'saving'>('idle')
  const [speaking, setSpeaking] = useState(false)
  const [muted, setMuted] = useState(false)
  const [remaining, setRemaining] = useState(0)
  const [captions, setCaptions] = useState<Caption[]>([])
  const [error, setError] = useState('')

  useEffect(() => {
    function stop() { call.current?.stop() }
    function hide() {
      if (!document.hidden || !call.current) return
      setPhase('saving')
      call.current.end()
    }
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('pagehide', stop)
    return () => {
      document.removeEventListener('visibilitychange', hide)
      window.removeEventListener('pagehide', stop)
      stop()
    }
  }, [])

  useEffect(() => {
    if (phase !== 'active') return
    const timer = window.setInterval(() => setRemaining(t => Math.max(0, t - 1)), 1000)
    return () => clearInterval(timer)
  }, [phase])

  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight
  }, [captions])

  function hangUp() {
    if (!call.current || phase === 'connecting') {
      call.current?.stop()
      close(saved.current)
      return
    }
    setPhase('saving')
    call.current.end()
  }

  function start() {
    if (call.current) return
    setPhase('connecting')
    setError('')
    setMuted(false)
    setSpeaking(false)
    setCaptions([])
    call.current = new LiveAudio({
      saved(id) { saved.current = id },
      ended() { close(saved.current) },
      ready(seconds) { setRemaining(seconds); setPhase('active') },
      speaking: setSpeaking,
      caption(role, text) {
        setCaptions(lines => {
          const last = lines.at(-1)
          if (last?.role === role) return [...lines.slice(0, -1), { role, text: last.text + text }]
          return [...lines.slice(-39), { role, text }]
        })
      },
      error(message) {
        call.current = null
        if (saved.current) {
          close(saved.current, message)
          return
        }
        setPhase('idle')
        setError(message)
      },
    })
    void call.current.start(workspace, language, destination)
  }

  const status = phase === 'saving' ? 'Saving…' : phase === 'connecting' ? 'Connecting…' : speaking ? 'Speaking' : muted ? 'Muted' : 'Listening'
  return <Modal title="Voice mode" close={hangUp}>
    <div className="live-call">
      <div className="live-orb" data-status={phase === 'idle' ? 'idle' : status} aria-hidden="true" />
      {phase === 'idle' ? <>
        <strong>Gemini Live · 3 min</strong>
        <div className="live-language" role="group" aria-label="Reply language">
          {['th', 'en'].map(value => <button key={value} lang={value} aria-pressed={language === value}
            onClick={() => setLanguage(value)}>{value === 'th' ? 'ไทย' : 'English'}</button>)}
        </div>
        <p>{language === 'th'
          ? 'Google จะได้รับเสียงและข้อความล่าสุดในแชตนี้ แอปบันทึกเฉพาะคำถอดเสียงของทั้งสองฝ่ายลงในแชต'
          : 'Google receives audio and recent text from this chat. Both sides are saved here as text only.'}
          {destination.temporary && (language === 'th'
            ? ' แชตชั่วคราวจะไม่ปรากฏในประวัติและหมดอายุใน 24 ชั่วโมง'
            : ' Temporary chats stay out of history and expire after 24 hours.')}</p>
        {language === 'th' ? <p className="live-notice">Google อาจตรวจสอบและใช้เสียงกับคำถอดเสียงเพื่อปรับปรุงบริการ โปรดหลีกเลี่ยงข้อมูลส่วนตัวและข้อมูลลับ เมื่อเริ่มคุย คุณยืนยันว่าเป็นผู้ใหญ่ที่ทดลองใช้งานเพื่อการทำงานใน <a href="https://ai.google.dev/gemini-api/docs/available-regions" target="_blank" rel="noreferrer">พื้นที่ที่รองรับ</a> นอก EEA สหราชอาณาจักรและสวิตเซอร์แลนด์</p> :
        <p className="live-notice">Google may review and use audio and transcripts to improve products.
          Avoid personal or sensitive data. By starting, you confirm you’re an adult using this professional demo
          in a <a href="https://ai.google.dev/gemini-api/docs/available-regions" target="_blank" rel="noreferrer">supported region</a> outside the EEA, UK and Switzerland.</p>}
        {error && <p role="alert">{error}</p>}
        <button className="live-start" onClick={start}><Icon name="waveform" size={18} />{language === 'th' ? 'ยอมรับและเริ่มคุย' : 'Agree and start'}</button>
        <button className="live-tools" onClick={tools}>Dictation &amp; read aloud</button>
      </> : <>
        <strong role="status">{status}</strong>
        <small>Gemini Live · {language === 'th' ? 'ไทย' : 'English'}{phase === 'active' &&
          ' · ' + Math.floor(remaining / 60) + ':' + String(remaining % 60).padStart(2, '0')}</small>
        <div ref={log} className="live-captions">
          {captions.length === 0 && <p>{language === 'th' ? 'ลองพูดว่า “สวัสดี”' : 'Try saying “Hello”'}</p>}
          {captions.map((line, i) => <p key={i}><b>{line.role === 'input' ? 'You' : 'Gemini'}</b>{line.text}</p>)}
        </div>
        <div className="live-controls">
          <button disabled={phase !== 'active'} aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}
            aria-pressed={muted} onClick={() => { call.current?.mute(!muted); setMuted(!muted) }}>
            <Icon name="mic" size={21} />{muted ? 'Unmute' : 'Mute'}
          </button>
          <button className="live-end" disabled={phase === 'saving'} onClick={hangUp}><Icon name="close" size={20} />End call</button>
        </div>
      </>}
    </div>
  </Modal>
}
