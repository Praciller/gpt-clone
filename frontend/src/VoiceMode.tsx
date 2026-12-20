import { useEffect, useRef, useState } from 'react'
import { Modal } from './ChatDialogs'
import { Icon } from './Icon'
import { LiveAudio } from './liveAudio'
import './voice.css'

type Caption = { role: 'input' | 'output'; text: string }

export function VoiceMode({ workspace, close, tools }: {
  workspace: string
  close: () => void
  tools: () => void
}) {
  const call = useRef<LiveAudio | null>(null)
  const log = useRef<HTMLDivElement>(null)
  const [language, setLanguage] = useState('th')
  const [phase, setPhase] = useState<'idle' | 'connecting' | 'active'>('idle')
  const [speaking, setSpeaking] = useState(false)
  const [muted, setMuted] = useState(false)
  const [remaining, setRemaining] = useState(0)
  const [captions, setCaptions] = useState<Caption[]>([])
  const [error, setError] = useState('')

  useEffect(() => {
    function stop() { call.current?.stop() }
    function hide() {
      if (!document.hidden || !call.current) return
      stop()
      call.current = null
      setPhase('idle')
      setError('Call ended when you left the tab. Your microphone is off.')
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

  function start() {
    if (call.current) return
    setPhase('connecting')
    setError('')
    setMuted(false)
    setSpeaking(false)
    setCaptions([])
    call.current = new LiveAudio({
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
        setPhase('idle')
        setError(message)
      },
    })
    void call.current.start(workspace, language)
  }

  const status = phase === 'connecting' ? 'Connecting…' : speaking ? 'Speaking' : muted ? 'Muted' : 'Listening'
  return <Modal title="Voice mode" close={close}>
    <div className="live-call">
      <div className="live-orb" data-status={phase === 'idle' ? 'idle' : status} aria-hidden="true" />
      {phase === 'idle' ? <>
        <strong>Gemini Live · 3 min</strong>
        <div className="live-language" role="group" aria-label="Reply language">
          {['th', 'en'].map(value => <button key={value} lang={value} aria-pressed={language === value}
            onClick={() => setLanguage(value)}>{value === 'th' ? 'ไทย' : 'English'}</button>)}
        </div>
        <p>{language === 'th' ? 'พูดได้ต่อเนื่องและพูดแทรกได้ ระบบจะส่งเสียงให้ Google และไม่เก็บสายนี้ในประวัติแชต' :
          'Talk naturally or interrupt at any time. Audio goes to Google. This call stays out of chat history.'}</p>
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
          <button className="live-end" onClick={close}><Icon name="close" size={20} />End call</button>
        </div>
      </>}
    </div>
  </Modal>
}
