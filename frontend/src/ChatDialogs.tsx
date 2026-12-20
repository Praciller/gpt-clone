import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Icon } from './Icon'
import { lookup, type Plugin, type Source } from './plugins'

export function Modal({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return <dialog ref={ref} className="chat-modal" aria-label={title} onCancel={close} onClick={e => {
    if (e.target === ref.current) close()
  }}>
    <section>
      <header><h2>{title}</h2><button type="button" className="icon-button" aria-label="Close" onClick={close}><Icon name="close" size={18} /></button></header>
      {children}
    </section>
  </dialog>
}

export function GoogleNotice({ close, accept, canKeep }: {
  close: () => void
  accept: (keep: boolean) => void
  canKeep: boolean
}) {
  const [keep, setKeep] = useState(canKeep)
  return <Modal title="Send to Gemini?" close={close}>
    <p>Google receives your prompt, attachment, recent messages and applicable custom instructions. Google may use them to improve its products, including through human review. Use sample data only.</p>
    <p>This professional demo is for adults in <a href="https://ai.google.dev/gemini-api/docs/available-regions" target="_blank" rel="noreferrer">supported regions</a> outside the EEA, UK and Switzerland. By continuing, you confirm you meet these conditions and are sharing no personal or confidential data.</p>
    {canKeep && <label className="voice-keep">
      <input type="checkbox" checked={keep} onChange={event => setKeep(event.target.checked)} />
      <span>Keep this file for Voice Mode
        <small>Stored on this server for up to 24 hours in this chat. Uncheck to use it once.</small>
      </span>
    </label>}
    <footer><button onClick={close}>Cancel</button><button className="primary" onClick={() => accept(canKeep && keep)}>Agree and send</button></footer>
  </Modal>
}

export function PluginDialog({ initial, close, attach, replacing }: {
  initial: Plugin | 'Plugins'; close: () => void; attach: (source: Source) => void; replacing: boolean
}) {
  const [plugin, select] = useState(initial)
  const [query, setQuery] = useState('')
  const [source, setSource] = useState<Source>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const active = useRef<AbortController | null>(null)
  const github = plugin === 'GitHub'
  useEffect(() => () => active.current?.abort(), [])

  async function preview(event: FormEvent) {
    event.preventDefault()
    if (plugin === 'Plugins' || busy) return
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setError('')
    const timeout = window.setTimeout(() => controller.abort(), 15000)
    try {
      setSource(await lookup(plugin, query, controller.signal))
    } catch (e) {
      setError(controller.signal.aborted ? 'Request timed out. Please try again.'
        : e instanceof TypeError ? 'Connection failed. Check your network and retry.'
        : e instanceof Error ? e.message : 'Could not fetch this source.')
    } finally {
      clearTimeout(timeout)
      setBusy(false)
    }
  }

  return <Modal title={plugin} close={close}>
    {plugin === 'Plugins' ? <>
      <p>Bring a public source into your next message. Preview it before attaching.</p>
      {(['GitHub', 'Wikipedia'] as const).map(item => <button key={item} className="plugin-pick" onClick={() => select(item)}>
        <Icon name={item === 'GitHub' ? 'github' : 'globe'} size={23} />
        <span><strong>{item}</strong><small>{item === 'GitHub' ? 'Public repository details and activity' : 'Article introductions in English or Thai'}</small></span>
        <Icon name="chevron" className="nav-trailing" size={14} />
      </button>)}
    </> : <form onSubmit={preview}>
      <p>Only your lookup goes to {plugin}. The selected model receives the source when you send your message.</p>
      <label>{github ? 'Public repository' : 'Article title'}
        <input autoFocus value={query} maxLength={160} required disabled={busy} placeholder={github ? 'owner/repository' : 'Bangkok'} onChange={e => {
          setQuery(e.target.value)
          setError('')
          setSource(undefined)
        }} />
      </label>
      {source && <div className="source-preview"><a href={source.url} rel="noreferrer" target="_blank">{source.name} ↗</a><p>{source.text.split('\n').slice(1).join('\n')}</p></div>}
      {error && <p role="alert">{error}</p>}
      <footer>
        {!source && <button type="button" disabled={busy} onClick={() => { setError(''); setQuery(github ? 'Praciller/gpt-clone' : 'Bangkok') }}>Use example</button>}
        {source ? <button type="button" className="primary" onClick={() => attach(source)}>{replacing ? 'Replace attachment' : 'Add to chat'}</button>
          : <button type="submit" className="primary" disabled={!query.trim() || busy}>{busy ? 'Connecting…' : 'Preview'}</button>}
      </footer>
    </form>}
  </Modal>
}
