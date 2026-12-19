import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react'
import { api, ApiError, readEventStream } from './api'
import { appendTextAttachment, LIVE_INPUT_BYTE_LIMIT } from './attachments'
import { useConversationDrafts } from './useConversationDrafts'
import { Icon } from './Icon'
import { Markdown } from './Markdown'
import type { ConversationSummary, Message, Session, TurnEvent } from './types'

type ThemeChoice = 'dark' | 'light' | 'system'
type DialogState = { kind: 'rename' | 'delete'; conversation: ConversationSummary } | null
type ActiveStream = { conversationId: string; assistantId: string; controller: AbortController; terminal: boolean; content: string }
type TurnError = {
  detail: string
  status?: number
  scope?: 'model' | 'global'
  retryAfterSeconds?: number
  model?: string
}

function shortModelLabel(model: string) {
  return model.split(/[/:]/).at(-1)?.replace(/-\d{4}-\d{2}-\d{2}$/, '') || model
}

function waitLabel(seconds?: number) {
  if (!seconds || seconds < 1) return 'Please try again shortly.'
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  if (minutes > 0 && remainder > 0) return `Try again in about ${minutes}m ${remainder}s.`
  if (minutes > 0) return `Try again in about ${minutes} minute${minutes === 1 ? '' : 's'}.`
  return `Try again in about ${remainder} second${remainder === 1 ? '' : 's'}.`
}

const suggestions = [
  {
    icon: 'sparkle' as const,
    title: 'Explain a complex idea simply',
    prompt: 'Explain a complex idea in plain language, with a simple example.',
  },
  {
    icon: 'edit' as const,
    title: 'Help me make this email clearer',
    prompt: 'Help me write a clear, thoughtful email asking to move a meeting to next week.',
  },
  {
    icon: 'globe' as const,
    title: 'ช่วยวางแผนเที่ยวกรุงเทพฯ แบบสบาย ๆ',
    prompt: 'ช่วยวางแผนเที่ยวกรุงเทพฯ แบบสบาย ๆ หนึ่งวัน มีร้านอาหารและการเดินทางด้วย',
  },
  {
    icon: 'sparkle' as const,
    title: 'ช่วยอธิบายเรื่องยาก พร้อมยกตัวอย่าง',
    prompt: 'ช่วยอธิบายเรื่องที่ซับซ้อนให้เข้าใจง่าย พร้อมยกตัวอย่างสั้น ๆ',
  },
]

function conversationIdFromPath(pathname: string) {
  const match = /^\/c\/([^/]+)\/?$/.exec(pathname)
  if (!match) return null
  try {
    return decodeURIComponent(match[1])
  } catch {
    return match[1]
  }
}

function newId() {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

function asError(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.'
}

function conversationGroup(updatedAt: string) {
  const date = new Date(updatedAt)
  if (Number.isNaN(date.getTime())) return 'Older'
  const now = new Date()
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const startOfThatDay = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  const days = Math.floor((startOfToday.getTime() - startOfThatDay.getTime()) / 86_400_000)
  if (days <= 0) return 'Today'
  if (days === 1) return 'Yesterday'
  if (days <= 7) return 'Previous 7 days'
  if (days <= 30) return 'Previous 30 days'
  return 'Older'
}

function sortedConversations(items: ConversationSummary[]) {
  return [...items].sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
}

function removeAttachedFileSection(value: string, fileName: string) {
  const markerIndex = value.lastIndexOf(`[Attached file: ${fileName}]`)
  if (markerIndex < 0) return value
  let start = markerIndex
  while (start > 0 && value[start - 1] === '\n') start -= 1
  return value.slice(0, start).trimEnd()
}

function LogoMark() {
  return (
    <span className="logo-mark" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none">
        <path d="M12 2.8 14.1 9.9 21.2 12l-7.1 2.1L12 21.2l-2.1-7.1L2.8 12l7.1-2.1L12 2.8Z" />
        <circle cx="18.6" cy="5.4" r="1.15" />
      </svg>
    </span>
  )
}

function SideConversation({
  conversation,
  active,
  menuOpen,
  onOpen,
  onMenu,
  onRename,
  onDelete,
}: {
  conversation: ConversationSummary
  active: boolean
  menuOpen: boolean
  onOpen: () => void
  onMenu: () => void
  onRename: () => void
  onDelete: () => void
}) {
  return (
    <div className={`conversation-row ${active ? 'is-active' : ''}`} data-testid="conversation-item" data-conversation-id={conversation.id}>
      <button className="conversation-open" type="button" onClick={onOpen} title={conversation.title}>
        <span className="conversation-label">{conversation.title || 'New conversation'}</span>
      </button>
      <div className="conversation-actions" data-popover-root>
        <button
          className="icon-button conversation-more"
          type="button"
          aria-label={`More options for ${conversation.title}`}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={onMenu}
          data-testid="conversation-menu"
        >
          <Icon name="more" size={17} />
        </button>
        {menuOpen && (
          <div className="popover history-menu" role="menu">
            <button type="button" role="menuitem" onClick={onRename} data-testid="rename-conversation">
              <Icon name="edit" size={16} /> Rename
            </button>
            <button className="danger-option" type="button" role="menuitem" onClick={onDelete} data-testid="delete-conversation">
              <Icon name="trash" size={16} /> Delete
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

function ModelPicker({
  model,
  mode,
  models,
  onChooseModel,
  open,
  onToggle,
}: {
  model: string
  mode: Session['mode']
  models: string[]
  onChooseModel: (model: string) => void
  open: boolean
  onToggle: () => void
}) {
  const canChoose = mode === 'live' && models.length > 1
  return (
    <div className="model-selector composer-model-selector" data-popover-root>
      <button className="model-button" type="button" aria-label={`Current model: ${model}`} aria-haspopup="dialog" aria-expanded={open} onClick={onToggle} data-testid="model-selector">
        <span>{shortModelLabel(model)}</span><Icon name="chevron" size={14} />
      </button>
      {open && (
        <div className="popover model-info" role="dialog" aria-label="Model selection and session information">
          <div className="model-info-title"><LogoMark /><span>{canChoose ? 'Choose a model' : shortModelLabel(model)}</span></div>
          <p>{mode === 'live' ? 'Live mode is active. Your selection applies to the next message.' : 'Demo mode is active for this session.'}</p>
          {canChoose ? (
            <div className="model-options" role="radiogroup" aria-label="Available models">
              {models.map((availableModel) => (
                <button className="model-option" key={availableModel} type="button" role="radio" aria-checked={model === availableModel} onClick={() => {
                  onChooseModel(availableModel)
                }} data-testid="model-option">
                  <span className="model-option-copy"><strong>{shortModelLabel(availableModel)}</strong><small>{availableModel}</small></span>
                  {model === availableModel && <Icon name="check" size={16} />}
                </button>
              ))}
            </div>
          ) : (
            <div className="model-meta"><span>Current model</span><strong>{model}</strong></div>
          )}
          <div className="model-meta"><span>Session mode</span><strong>{mode}</strong></div>
          {mode === 'demo' && <p className="model-note">Demo replies come from the local demo service. This session has one available model.</p>}
          {canChoose && <p className="model-note">Switching does not send a message. Choose a model, then send when ready.</p>}
        </div>
      )}
    </div>
  )
}

function Composer({
  value,
  onChange,
  onSubmit,
  onStop,
  isSending,
  canSend,
  listening,
  voiceAvailable,
  onVoice,
  onAttach,
  addOpen,
  onToggleAdd,
  inputRef,
  onKeyDown,
  model,
  mode,
  models,
  onChooseModel,
  modelOpen,
  onToggleModel,
}: {
  value: string
  onChange: (value: string) => void
  onSubmit: () => void
  onStop: () => void
  isSending: boolean
  canSend: boolean
  listening: boolean
  voiceAvailable: boolean
  onVoice: () => void
  onAttach: () => void
  addOpen: boolean
  onToggleAdd: () => void
  inputRef: RefObject<HTMLTextAreaElement | null>
  onKeyDown: (event: ReactKeyboardEvent<HTMLTextAreaElement>) => void
  model: string
  mode: Session['mode']
  models: string[]
  onChooseModel: (model: string) => void
  modelOpen: boolean
  onToggleModel: () => void
}) {
  const resizeInput = useCallback((element: HTMLTextAreaElement | null) => {
    if (!element) return
    element.style.height = '0px'
    element.style.height = `${Math.min(element.scrollHeight, 200)}px`
  }, [])

  return (
    <div className="composer-shell">
      <div className="composer" data-testid="composer">
        <div className="composer-left" data-popover-root>
          <button
            className="icon-button composer-add"
            type="button"
            aria-label="Add context"
            aria-haspopup="menu"
            aria-expanded={addOpen}
            onClick={onToggleAdd}
          >
            <Icon name="plus" size={20} />
          </button>
          {addOpen && (
            <div className="popover add-menu" role="menu">
              <button type="button" role="menuitem" onClick={onAttach}>
                <Icon name="paperclip" size={16} /> Attach a text file
              </button>
              <p>Text, Markdown, CSV, or JSON · up to 100 KB</p>
            </div>
          )}
        </div>
        <textarea
          ref={inputRef}
          value={value}
          onChange={(event) => {
            onChange(event.target.value)
            resizeInput(event.target)
          }}
          onKeyDown={onKeyDown}
          rows={1}
          aria-label="Message Luma"
          placeholder="Ask anything"
          data-testid="composer-input"
        />
        <div className="composer-right">
          <ModelPicker model={model} mode={mode} models={models} onChooseModel={onChooseModel} open={modelOpen} onToggle={onToggleModel} />
          {isSending ? (
            <button className="icon-button stop-button" type="button" aria-label="Stop response" onClick={onStop} data-testid="stop-button">
              <Icon name="stop" size={17} />
            </button>
          ) : (
            <>
              <button
                className={`icon-button voice-button ${listening ? 'is-listening' : ''}`}
                type="button"
                aria-label={listening ? 'Stop voice input' : 'Start voice input'}
                title={voiceAvailable ? (listening ? 'Stop voice input' : 'Voice input') : 'Voice input is unavailable in this browser'}
                onClick={onVoice}
                disabled={!voiceAvailable}
              >
                <Icon name="mic" size={18} />
              </button>
              <button
                className={`send-button ${canSend ? 'is-ready' : ''}`}
                type="button"
                aria-label="Send message"
                onClick={onSubmit}
                disabled={!canSend}
                data-testid="send-button"
              >
                <Icon name="send" size={17} />
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

function MessageActions({
  message,
  canRegenerate,
  onCopy,
  onRegenerate,
}: {
  message: Message
  canRegenerate: boolean
  onCopy: (text: string) => void
  onRegenerate: () => void
}) {
  const [copied, setCopied] = useState(false)

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(message.content)
      setCopied(true)
      onCopy('Copied to clipboard.')
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      onCopy('Clipboard access is unavailable. Select the response to copy it.')
    }
  }

  return (
    <div className="message-tools">
      {message.model && <span className="message-model-label" data-testid="message-model">{shortModelLabel(message.model)}</span>}
      <button className="icon-button message-tool" type="button" onClick={() => void copy()} aria-label="Copy response" title="Copy response">
        <Icon name={copied ? 'check' : 'copy'} size={15} />
      </button>
      {canRegenerate && message.status !== 'streaming' && (
        <button className="icon-button message-tool" type="button" onClick={onRegenerate} aria-label="Regenerate response" title="Regenerate response" data-testid="regenerate-button">
          <Icon name="refresh" size={16} />
        </button>
      )}
    </div>
  )
}

function TurnErrorNotice({
  error,
  currentModel,
  alternativeModel,
  onSwitchModel,
  onDismiss,
}: {
  error: TurnError
  currentModel: string
  alternativeModel?: string
  onSwitchModel: (model: string) => void
  onDismiss: () => void
}) {
  const affectedModel = error.model || currentModel
  const isGlobal = error.scope === 'global'
  const isTooLong = error.status === 413
  return (
    <div className="turn-error" role="alert" data-testid="turn-limit-error">
      <div className="turn-error-icon"><Icon name="info" size={17} /></div>
      <div className="turn-error-copy">
        <strong>{isTooLong ? 'This message is too long' : isGlobal ? 'Luma is temporarily at capacity' : `${affectedModel} is temporarily limited`}</strong>
        <p>{error.detail}</p>
        {isTooLong ? (
          <p className="turn-error-meta">Shorten the text or remove part of the attached file, then send again. Your draft is still here.</p>
        ) : (
          <p className="turn-error-meta">
            {isGlobal ? 'This limit affects every model. ' : `Affected model: ${affectedModel}. `}
            {waitLabel(error.retryAfterSeconds)} Nothing was retried automatically.
          </p>
        )}
        {alternativeModel && !isGlobal && (
          <div className="turn-error-actions">
            <button type="button" className="switch-model-button" onClick={() => onSwitchModel(alternativeModel)} data-testid="switch-model">
              Switch to {shortModelLabel(alternativeModel)}
            </button>
            <span>Switching will not resend your message. Send or regenerate when ready.</span>
          </div>
        )}
      </div>
      <button className="icon-button turn-error-close" type="button" aria-label="Dismiss error" onClick={onDismiss}><Icon name="close" size={16} /></button>
    </div>
  )
}

export default function App() {
  const [session, setSession] = useState<Session | null>(null)
  const sessionReadyRef = useRef(false)
  const [selectedModel, setSelectedModel] = useState(() => localStorage.getItem('luma-model') ?? '')
  const [turnError, setTurnError] = useState<TurnError | null>(null)
  const [sessionError, setSessionError] = useState('')
  const [conversations, setConversations] = useState<ConversationSummary[]>([])
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null)
  const activeIdRef = useRef<string | null>(null)
  const navigationSequenceRef = useRef(0)
  const conversationLoadSequenceRef = useRef(0)
  const [messages, setMessages] = useState<Message[]>([])
  const [isLoadingConversation, setIsLoadingConversation] = useState(false)
  const [listError, setListError] = useState('')
  const [isSending, setIsSending] = useState(false)
  const [streamingConversationId, setStreamingConversationId] = useState<string | null>(null)
  const sendingRef = useRef(false)
  const activeStreamRef = useRef<ActiveStream | null>(null)
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const searchInputRef = useRef<HTMLInputElement>(null)
  const [openPopover, setOpenPopover] = useState<string | null>(null)
  const [dialog, setDialog] = useState<DialogState>(null)
  const [dialogValue, setDialogValue] = useState('')
  const [themeChoice, setThemeChoice] = useState<ThemeChoice>(() => {
    const saved = localStorage.getItem('luma-theme')
    return saved === 'light' || saved === 'system' ? saved : 'dark'
  })
  const [systemDark, setSystemDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches)
  const [toast, setToast] = useState('')
  const [isListening, setIsListening] = useState(false)
  const [attachedFileName, setAttachedFileName] = useState('')
  const textFileRef = useRef<HTMLInputElement>(null)
  const composerInputRef = useRef<HTMLTextAreaElement>(null)
  const { draft, setCurrentDraft, setDraftForConversation, activateDraft, getDraftForConversation, restoreDraft, clearConversationDraft } = useConversationDrafts(activeIdRef, composerInputRef)
  const messageScrollRef = useRef<HTMLDivElement>(null)
  const followMessagesRef = useRef(true)
  const searchSequenceRef = useRef(0)
  const recognitionRef = useRef<{ stop: () => void } | null>(null)
  const resolvedTheme = themeChoice === 'system' ? (systemDark ? 'dark' : 'light') : themeChoice

  const voiceAvailable = typeof window !== 'undefined' && Boolean(
    (window as Window & { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown }).SpeechRecognition
    || (window as Window & { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown }).webkitSpeechRecognition,
  )

  const notify = useCallback((message: string) => {
    setToast(message)
    window.setTimeout(() => setToast((current) => current === message ? '' : current), 3600)
  }, [])

  const navigate = useCallback((id: string | null, replace = false) => {
    navigationSequenceRef.current += 1
    const loadSequence = ++conversationLoadSequenceRef.current
    const target = id ? `/c/${encodeURIComponent(id)}` : '/'
    if (window.location.pathname !== target) {
      if (replace) window.history.replaceState({}, '', target)
      else window.history.pushState({}, '', target)
    }
    activateDraft(id)
    activeIdRef.current = id
    setActiveConversationId(id)
    setMobileNavOpen(false)
    setOpenPopover(null)
    setSearchOpen(false)
    setSearchQuery('')
    setAttachedFileName('')
    setTurnError(null)
    if (!id) {
      setMessages([])
      setIsLoadingConversation(false)
      return
    }
    setIsLoadingConversation(true)
    setMessages([])
    api.getConversation(id)
      .then((conversation) => {
        if (activeIdRef.current === id && conversationLoadSequenceRef.current === loadSequence) {
          const stream = activeStreamRef.current
          const messages = conversation.messages.map((message) => message.id === stream?.assistantId && stream.conversationId === id
            ? { ...message, content: stream.content.length > message.content.length ? stream.content : message.content, status: stream.terminal ? message.status : 'streaming' as const }
            : message)
          setMessages(messages)
        }
      })
      .catch((error: unknown) => {
        if (activeIdRef.current !== id || conversationLoadSequenceRef.current !== loadSequence) return
        notify(asError(error))
        activeIdRef.current = null
        setActiveConversationId(null)
        setMessages([])
        window.history.replaceState({}, '', '/')
      })
      .finally(() => {
        if (activeIdRef.current === id && conversationLoadSequenceRef.current === loadSequence) setIsLoadingConversation(false)
      })
  }, [activateDraft, notify])

  const refreshConversations = useCallback(async (query = '') => {
    if (!sessionReadyRef.current) return
    const result = await api.getConversations(query)
    setConversations(sortedConversations(result.conversations))
    setListError('')
  }, [])

  useEffect(() => {
    document.documentElement.dataset.theme = resolvedTheme
    localStorage.setItem('luma-theme', themeChoice)
  }, [resolvedTheme, themeChoice])

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const change = (event: MediaQueryListEvent) => setSystemDark(event.matches)
    media.addEventListener('change', change)
    return () => media.removeEventListener('change', change)
  }, [])

  useEffect(() => {
    let alive = true
    const routeId = conversationIdFromPath(window.location.pathname)
    const loadSequence = ++conversationLoadSequenceRef.current
    if (routeId) {
      activeIdRef.current = routeId
      setActiveConversationId(routeId)
      setIsLoadingConversation(true)
    }

    api.getSession()
      .then(async (result) => {
        if (!alive) return
        sessionReadyRef.current = true
        setSession(result)
        const storedModel = localStorage.getItem('luma-model')
        const availableModels = result.models?.length ? result.models : [result.model]
        const nextModel = storedModel && availableModels.includes(storedModel) ? storedModel : result.model
        setSelectedModel(nextModel)
        localStorage.setItem('luma-model', nextModel)

        const listPromise = api.getConversations()
          .then((list) => { if (alive) setConversations(sortedConversations(list.conversations)) })
          .catch((error: unknown) => { if (alive) setListError(asError(error)) })
        const conversationPromise = routeId && activeIdRef.current === routeId
          ? api.getConversation(routeId)
            .then((conversation) => {
              if (alive && activeIdRef.current === routeId && conversationLoadSequenceRef.current === loadSequence) setMessages(conversation.messages)
            })
            .catch((error: unknown) => {
              if (!alive || activeIdRef.current !== routeId || conversationLoadSequenceRef.current !== loadSequence) return
              notify(asError(error))
              activeIdRef.current = null
              setActiveConversationId(null)
              window.history.replaceState({}, '', '/')
            })
            .finally(() => {
              if (alive && activeIdRef.current === routeId && conversationLoadSequenceRef.current === loadSequence) setIsLoadingConversation(false)
            })
          : Promise.resolve()
        await Promise.all([listPromise, conversationPromise])
      })
      .catch((error: unknown) => {
        if (alive) setSessionError(asError(error))
      })

    const onPopState = () => navigate(conversationIdFromPath(window.location.pathname), true)
    window.addEventListener('popstate', onPopState)
    return () => {
      alive = false
      window.removeEventListener('popstate', onPopState)
    }
  }, [navigate, notify])

  useEffect(() => {
    if (!searchOpen || !session || !sessionReadyRef.current) return
    const timer = window.setTimeout(() => searchInputRef.current?.focus(), 30)
    return () => window.clearTimeout(timer)
  }, [searchOpen])

  useEffect(() => {
    if (!searchOpen) return
    const query = searchQuery.trim()
    const sequence = ++searchSequenceRef.current
    const timer = window.setTimeout(() => {
      api.getConversations(query)
        .then((result) => {
          if (searchSequenceRef.current === sequence) setConversations(sortedConversations(result.conversations))
        })
        .catch((error: unknown) => {
          if (searchSequenceRef.current === sequence) notify(asError(error))
        })
    }, query ? 240 : 0)
    return () => window.clearTimeout(timer)
  }, [notify, searchOpen, searchQuery, session])

  useEffect(() => {
    if (!openPopover && !dialog && !mobileNavOpen) return
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpenPopover(null)
        setDialog(null)
        setMobileNavOpen(false)
      }
    }
    const closeOnOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Element)) return
      if (!event.target.closest('[data-popover-root]')) setOpenPopover(null)
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', closeOnOutside)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', closeOnOutside)
    }
  }, [dialog, mobileNavOpen, openPopover])

  useEffect(() => {
    const onGlobalKeyDown = (event: globalThis.KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setSidebarOpen(true)
        setMobileNavOpen(window.matchMedia('(max-width: 760px)').matches)
        setSearchOpen(true)
      }
    }
    window.addEventListener('keydown', onGlobalKeyDown)
    return () => window.removeEventListener('keydown', onGlobalKeyDown)
  }, [navigate])

  useEffect(() => {
    const container = messageScrollRef.current
    if (container && followMessagesRef.current) container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' })
  }, [messages])

  const groupConversations = useMemo(() => {
    const groups: { title: string; items: ConversationSummary[] }[] = []
    for (const conversation of conversations) {
      const title = conversationGroup(conversation.updatedAt)
      let group = groups.find((item) => item.title === title)
      if (!group) {
        group = { title, items: [] }
        groups.push(group)
      }
      group.items.push(conversation)
    }
    const order = ['Today', 'Yesterday', 'Previous 7 days', 'Previous 30 days', 'Older']
    return groups.sort((a, b) => order.indexOf(a.title) - order.indexOf(b.title))
  }, [conversations])

  const setCurrentMessages = useCallback((conversationId: string, updater: (current: Message[]) => Message[]) => {
    if (activeIdRef.current === conversationId) setMessages((current) => updater(current))
  }, [])

  const updateAssistant = useCallback((conversationId: string, messageId: string, update: (message: Message) => Message) => {
    setCurrentMessages(conversationId, (current) => current.map((message) => message.id === messageId ? update(message) : message))
  }, [setCurrentMessages])

  const sendTurn = useCallback(async (content: string, regenerate: boolean) => {
    if (sendingRef.current) return
    if (!regenerate && !content.trim()) return
    setTurnError(null)
    sendingRef.current = true
    setIsSending(true)
    let conversationId = activeIdRef.current
    const startingConversationId = conversationId
    const startingNavigationSequence = navigationSequenceRef.current
    let optimisticAssistantId = newId()
    let existingAssistant: Message | undefined
    let turnController: AbortController | null = null
    let streamState: ActiveStream | null = null

    try {
      if (!conversationId) {
        const created = await api.createConversation()
        conversationId = created.id
        setConversations((current) => sortedConversations([created, ...current.filter((item) => item.id !== created.id)]))
        const mayFocusCreated = activeIdRef.current === startingConversationId
          && navigationSequenceRef.current === startingNavigationSequence
        if (mayFocusCreated) {
          activateDraft(conversationId)
          activeIdRef.current = conversationId
          setActiveConversationId(conversationId)
          window.history.pushState({}, '', `/c/${encodeURIComponent(conversationId)}`)
          setIsLoadingConversation(false)
        }
      }

      if (regenerate) {
        existingAssistant = [...messages].reverse().find((message) => message.role === 'assistant')
        if (!existingAssistant) throw new Error('There is no response to regenerate yet.')
        optimisticAssistantId = existingAssistant.id
        setCurrentMessages(conversationId, (current) => current.map((message) => message.id === optimisticAssistantId
          ? { ...message, content: '', status: 'streaming', model: selectedModel || session?.model }
          : message))
      } else {
        const now = new Date().toISOString()
        const userMessage: Message = { id: newId(), role: 'user', content, status: 'completed', createdAt: now }
        const assistantMessage: Message = { id: optimisticAssistantId, role: 'assistant', content: '', status: 'streaming', createdAt: now, model: selectedModel || session?.model }
        setCurrentMessages(conversationId, (current) => [...current, userMessage, assistantMessage])
      }

      const controller = new AbortController()
      turnController = controller
      streamState = { conversationId, assistantId: optimisticAssistantId, controller, terminal: false, content: '' }
      activeStreamRef.current = streamState
      setStreamingConversationId(conversationId)
      const clientTurnId = newId()
      const result = await api.startTurn(
        conversationId,
        regenerate
          ? { clientTurnId, regenerate: true, model: selectedModel || session?.model }
          : { clientTurnId, content, model: selectedModel || session?.model },
        controller.signal,
      )

      if (result instanceof Response) {
        let terminal = false
        await readEventStream(result, (event: TurnEvent) => {
          if (controller.signal.aborted || streamState?.terminal) return
          if (event.type === 'accepted') {
            if (streamState) streamState.assistantId = event.messageId
            const previousAssistantId = optimisticAssistantId
            setCurrentMessages(conversationId!, (current) => current.map((message) => message.id === previousAssistantId
              ? { ...message, id: event.messageId, model: event.model || selectedModel || session?.model }
              : message))
            if (activeIdRef.current === conversationId) setAttachedFileName('')
            optimisticAssistantId = event.messageId
          } else if (event.type === 'delta') {
            if (streamState) streamState.content += event.text
            setCurrentMessages(conversationId!, (current) => current.map((message) => message.id === optimisticAssistantId
              ? { ...message, content: message.content + event.text, status: 'streaming', model: event.model || message.model }
              : message))
          } else if (event.type === 'completed' || event.type === 'stopped') {
            terminal = true
            if (streamState) streamState.terminal = true
            updateAssistant(conversationId!, optimisticAssistantId, (message) => ({ ...message, status: event.type, model: event.model || message.model }))
          } else if (event.type === 'failed') {
            terminal = true
            if (streamState) streamState.terminal = true
            if (!regenerate) restoreDraft(conversationId, content)
            if ((event.scope || event.retryAfterSeconds) && activeIdRef.current === conversationId) {
              setTurnError({
                detail: event.detail,
                status: 429,
                scope: event.scope,
                retryAfterSeconds: event.retryAfterSeconds,
                model: event.model || selectedModel || session?.model,
              })
            }
            updateAssistant(conversationId!, optimisticAssistantId, (message) => ({
              ...message,
              content: message.content || `I couldn’t finish that response. ${event.detail}`,
              status: 'failed',
              model: event.model || message.model,
            }))
          }
        })
        if (!terminal && !controller.signal.aborted) {
          if (streamState) streamState.terminal = true
          if (!regenerate) restoreDraft(conversationId, content)
          updateAssistant(conversationId, optimisticAssistantId, (message) => ({
            ...message,
            content: message.content || 'The response ended before it was complete. Please try again.',
            status: 'failed',
          }))
          notify('The response ended before it was complete. Please try again.')
        }
      } else {
        if (streamState) streamState.terminal = true
        const previousAssistantId = optimisticAssistantId
        optimisticAssistantId = result.messageId
        setAttachedFileName('')
        setCurrentMessages(conversationId, (current) => {
          const hasAssistant = current.some((message) => message.id === previousAssistantId)
          if (hasAssistant) return current.map((message) => message.id === previousAssistantId
            ? { ...message, id: result.messageId, status: result.status, model: result.model || message.model }
            : message)
          if (regenerate) {
            const lastAssistant = [...current].reverse().find((message) => message.role === 'assistant')
            if (lastAssistant) return current.map((message) => message.id === lastAssistant.id
              ? { ...message, id: result.messageId, status: result.status }
              : message)
          }
          return [...current, {
            id: result.messageId,
            role: 'assistant',
            content: '',
            status: result.status,
            createdAt: new Date().toISOString(),
              model: result.model || selectedModel || session?.model,
          }]
        })
      }
    } catch (error) {
      if (turnController?.signal.aborted) {
        if (streamState) streamState.terminal = true
        updateAssistant(conversationId ?? '', optimisticAssistantId, (message) => ({ ...message, status: 'stopped' }))
      } else {
        const detail = asError(error)
        if (!regenerate) restoreDraft(conversationId ?? startingConversationId, content)
        if (error instanceof ApiError && [413, 429, 503].includes(error.status) && activeIdRef.current === (conversationId ?? startingConversationId)) {
          setTurnError({
            detail,
            status: error.status,
            scope: error.scope,
            retryAfterSeconds: error.retryAfterSeconds,
            model: error.model || selectedModel || session?.model,
          })
        }
        if (conversationId) updateAssistant(conversationId, optimisticAssistantId, (message) => ({
          ...message,
          content: message.content || `I couldn’t finish that response. ${detail}`,
          status: 'failed',
        }))
        notify(detail)
      }
    } finally {
      if (conversationId && activeIdRef.current === conversationId) {
        const loadSequence = ++conversationLoadSequenceRef.current
        try {
          const conversation = await api.getConversation(conversationId)
          if (activeIdRef.current === conversationId && conversationLoadSequenceRef.current === loadSequence) setMessages(conversation.messages)
        } catch {
          // Keep the response already rendered in the current view.
        }
      }
      try {
        await refreshConversations()
      } catch {
        // Keep the current sidebar contents if a refresh fails.
      }
      if (activeStreamRef.current === streamState) {
        activeStreamRef.current = null
        setStreamingConversationId(null)
      }
      sendingRef.current = false
      setIsSending(false)
    }
  }, [activateDraft, messages, notify, refreshConversations, restoreDraft, selectedModel, session?.model, setCurrentMessages, updateAssistant])

  const onSubmitDraft = () => {
    const content = draft.trim()
    if (!content || sendingRef.current) return
    setCurrentDraft('')
    setTurnError(null)
    if (composerInputRef.current) composerInputRef.current.style.height = '0px'
    void sendTurn(content, false)
  }

  const stopTurn = useCallback(async () => {
    const stream = activeStreamRef.current
    if (!stream || stream.terminal) return
    try {
      await api.stopConversation(stream.conversationId)
      if (activeStreamRef.current !== stream || stream.terminal) return
      stream.terminal = true
      stream.controller.abort()
      updateAssistant(stream.conversationId, stream.assistantId, (message) => ({ ...message, status: 'stopped' }))
      try {
        const conversation = await api.getConversation(stream.conversationId)
        const savedAssistant = conversation.messages.find((message) => message.id === stream.assistantId)
        if (savedAssistant && savedAssistant.status !== 'streaming') {
          setCurrentMessages(stream.conversationId, (current) => current.map((message) => message.id === savedAssistant.id ? savedAssistant : message))
        }
      } catch {
        // Keep the stop state accepted by the API if refresh is unavailable.
      }
    } catch (error) {
      notify(asError(error))
    }
  }, [notify, setCurrentMessages, updateAssistant])

  const chooseSuggestion = (prompt: string) => {
    if (sendingRef.current) return
    setCurrentDraft('')
    setAttachedFileName('')
    void sendTurn(prompt, false)
  }

  const openConversation = (id: string) => {
    if (id === activeIdRef.current) {
      setMobileNavOpen(false)
      return
    }
    navigate(id)
  }

  const submitRename = async (event: FormEvent) => {
    event.preventDefault()
    if (!dialog || dialog.kind !== 'rename') return
    const title = dialogValue.trim()
    if (!title) return
    try {
      const updated = await api.renameConversation(dialog.conversation.id, title)
      setConversations((current) => sortedConversations(current.map((item) => item.id === updated.id ? updated : item)))
      setDialog(null)
      setOpenPopover(null)
      notify('Conversation renamed.')
    } catch (error) {
      notify(asError(error))
    }
  }

  const submitDelete = async () => {
    if (!dialog || dialog.kind !== 'delete') return
    const id = dialog.conversation.id
    try {
      await api.deleteConversation(id)
      setConversations((current) => current.filter((item) => item.id !== id))
      setDialog(null)
      setOpenPopover(null)
      if (activeIdRef.current === id) navigate(null)
      clearConversationDraft(id)
      notify('Conversation deleted.')
    } catch (error) {
      notify(asError(error))
    }
  }

  const copyText = (text: string) => {
    notify(text)
  }

  const onComposerKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      onSubmitDraft()
    }
  }

  const toggleVoice = () => {
    if (isListening) {
      recognitionRef.current?.stop()
      setIsListening(false)
      return
    }
    const browserWindow = window as Window & {
      SpeechRecognition?: new () => {
        continuous: boolean
        interimResults: boolean
        lang: string
        onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null
        onerror: (() => void) | null
        onend: (() => void) | null
        start: () => void
        stop: () => void
      }
      webkitSpeechRecognition?: new () => {
        continuous: boolean
        interimResults: boolean
        lang: string
        onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null
        onerror: (() => void) | null
        onend: (() => void) | null
        start: () => void
        stop: () => void
      }
    }
    const SpeechRecognition = browserWindow.SpeechRecognition ?? browserWindow.webkitSpeechRecognition
    if (!SpeechRecognition) return
    try {
      const recognition = new SpeechRecognition()
      recognition.continuous = false
      recognition.interimResults = false
      recognition.lang = navigator.language || 'en-US'
      const recordingConversationId = activeIdRef.current
      recognition.onresult = (event) => {
        const transcript = event.results[0]?.[0]?.transcript
        if (transcript) setDraftForConversation(recordingConversationId, (current) => `${current}${current.trim() ? ' ' : ''}${transcript}`)
      }
      recognition.onerror = () => {
        setIsListening(false)
        notify('Voice input stopped. Check microphone access and try again.')
      }
      recognition.onend = () => setIsListening(false)
      recognitionRef.current = recognition
      recognition.start()
      setIsListening(true)
    } catch {
      notify('Voice input could not start. Check microphone access and try again.')
    }
  }

  const attachTextFile = () => {
    setOpenPopover(null)
    textFileRef.current?.click()
  }

  const onTextFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const targetConversationId = activeIdRef.current
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (file.size > 100_000) {
      notify('That file is larger than 100 KB. Choose a smaller text file.')
      return
    }
    const extension = file.name.split('.').pop()?.toLowerCase()
    if (!extension || !['txt', 'md', 'csv', 'json'].includes(extension)) {
      notify('Choose a TXT, Markdown, CSV, or JSON file.')
      return
    }
    try {
      const text = await file.text()
      const currentDraft = getDraftForConversation(targetConversationId)
      const attachment = appendTextAttachment(currentDraft, file.name, text)
      if (session?.mode === 'live' && attachment.utf8Bytes > LIVE_INPUT_BYTE_LIMIT) {
        notify(`${file.name} and your current draft exceed the 3,500-byte live input limit, including the file label. Shorten the excerpt or draft.`)
        return
      }
      if (session?.mode !== 'live' && text.length > 3500) {
        notify(`${file.name} has more than 3,500 characters. Choose a shorter excerpt to stay within the message limit.`)
        return
      }
      setDraftForConversation(targetConversationId, attachment.content)
      if (activeIdRef.current === targetConversationId) {
        setAttachedFileName(file.name)
        composerInputRef.current?.focus()
      }
      notify(`${file.name} added to your message.`)
    } catch {
      notify('That file could not be read. Try a different text file.')
    }
  }

  const retrySession = () => {
    setSessionError('')
    api.getSession()
      .then((result) => {
        sessionReadyRef.current = true
        setSession(result)
        const availableModels = result.models?.length ? result.models : [result.model]
        const savedModel = localStorage.getItem('luma-model')
        const model = savedModel && availableModels.includes(savedModel) ? savedModel : result.model
        setSelectedModel(model)
        localStorage.setItem('luma-model', model)
        void refreshConversations().catch((error: unknown) => setListError(asError(error)))
        const routeId = activeIdRef.current
        if (routeId) {
          const loadSequence = ++conversationLoadSequenceRef.current
          setIsLoadingConversation(true)
          void api.getConversation(routeId)
            .then((conversation) => {
              if (activeIdRef.current === routeId && conversationLoadSequenceRef.current === loadSequence) setMessages(conversation.messages)
            })
            .catch((error: unknown) => {
              if (activeIdRef.current === routeId && conversationLoadSequenceRef.current === loadSequence) notify(asError(error))
            })
            .finally(() => {
              if (activeIdRef.current === routeId && conversationLoadSequenceRef.current === loadSequence) setIsLoadingConversation(false)
            })
        }
      })
      .catch((error: unknown) => setSessionError(asError(error)))
  }

  const retryConversationList = () => {
    setListError('')
    void refreshConversations().catch((error: unknown) => setListError(asError(error)))
  }

  const currentTitle = conversations.find((item) => item.id === activeConversationId)?.title
  const availableModels = session?.models?.length ? session.models : session ? [session.model] : []
  const currentModel = selectedModel || session?.model || 'Luma'
  const alternateModel = turnError?.scope === 'model'
    ? availableModels.find((model) => model !== (turnError.model || currentModel))
    : undefined
  const streamInOtherConversation = isSending && streamingConversationId !== activeConversationId

  const chooseModel = (model: string) => {
    setSelectedModel(model)
    localStorage.setItem('luma-model', model)
    setTurnError(null)
    setOpenPopover(null)
    notify(`${shortModelLabel(model)} will be used for your next message.`)
  }

  return (
    <div className={`app-shell theme-${resolvedTheme}`}>
      {mobileNavOpen && <button className="mobile-scrim" type="button" aria-label="Close navigation" onClick={() => setMobileNavOpen(false)} />}
      <aside className={`sidebar ${sidebarOpen ? 'sidebar-open' : 'sidebar-closed'} ${mobileNavOpen ? 'mobile-open' : ''}`} aria-label="Conversation sidebar">
        <div className="sidebar-top">
          <button className="brand-button" type="button" onClick={() => navigate(null)} aria-label="Luma home">
            <LogoMark /><span>Luma</span>
          </button>
          <div className="sidebar-top-actions">
            <button className="icon-button sidebar-icon" type="button" aria-label="Search conversations" title="Search conversations · Ctrl K" onClick={() => {
              const nextOpen = !searchOpen
              setSearchOpen(nextOpen)
              setSearchQuery('')
              if (!nextOpen) void refreshConversations().catch((error: unknown) => notify(asError(error)))
            }} data-testid="search-toggle">
              <Icon name="search" size={18} />
            </button>
            <button className="icon-button sidebar-icon sidebar-collapse" type="button" aria-label="Hide sidebar" title="Hide sidebar" onClick={() => setSidebarOpen(false)}>
              <Icon name="menu" size={18} />
            </button>
          </div>
        </div>
        <button className="new-chat-button" type="button" onClick={() => navigate(null)} data-testid="new-chat">
          <Icon name="plus" size={18} /><span>New chat</span>
        </button>
        {searchOpen && (
          <div className="sidebar-search">
            <Icon name="search" size={16} />
            <input
              ref={searchInputRef}
              type="search"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="Search chats"
              aria-label="Search conversations"
              data-testid="search-input"
            />
            <button className="icon-button" type="button" aria-label="Close search" onClick={() => {
              setSearchOpen(false)
              setSearchQuery('')
              void refreshConversations().catch((error: unknown) => notify(asError(error)))
            }}><Icon name="close" size={16} /></button>
          </div>
        )}
        <div className="history-label">{searchOpen && searchQuery.trim() ? 'Search results' : 'Recent'}</div>
        <div className="conversation-list" data-testid="conversation-list">
          {listError ? (
            <div className="sidebar-empty sidebar-error">
              <span>{listError}</span><button type="button" onClick={retryConversationList}>Try again</button>
            </div>
          ) : groupConversations.length ? groupConversations.map((group) => (
            <section className="history-group" key={group.title} aria-label={group.title}>
              {!searchOpen && <h2>{group.title}</h2>}
              {group.items.map((conversation) => (
                <SideConversation
                  key={conversation.id}
                  conversation={conversation}
                  active={activeConversationId === conversation.id}
                  menuOpen={openPopover === `history:${conversation.id}`}
                  onOpen={() => openConversation(conversation.id)}
                  onMenu={() => setOpenPopover((current) => current === `history:${conversation.id}` ? null : `history:${conversation.id}`)}
                  onRename={() => {
                    setDialog({ kind: 'rename', conversation })
                    setDialogValue(conversation.title)
                    setOpenPopover(null)
                  }}
                  onDelete={() => {
                    setDialog({ kind: 'delete', conversation })
                    setOpenPopover(null)
                  }}
                />
              ))}
            </section>
          )) : (
            <div className="sidebar-empty">
              <span>{searchOpen && searchQuery.trim() ? 'No conversations match that search.' : 'Your conversations will appear here.'}</span>
            </div>
          )}
        </div>
        <div className="sidebar-footer" data-popover-root>
          {streamInOtherConversation && (
            <div className="streaming-notice">
              <span className="status-dot" /> A response is running
              <button type="button" onClick={() => void stopTurn()} aria-label="Stop the running response"><Icon name="stop" size={14} /></button>
            </div>
          )}
          <button className="profile-button" type="button" aria-haspopup="menu" aria-expanded={openPopover === 'profile'} onClick={() => setOpenPopover((value) => value === 'profile' ? null : 'profile')} data-testid="profile-menu-trigger">
            <span className="profile-avatar">P</span>
            <span className="profile-copy"><strong>Personal</strong><small>Workspace</small></span>
            <Icon className="profile-more" name="more" size={17} />
          </button>
          {openPopover === 'profile' && (
            <div className="popover profile-menu" role="menu" data-testid="theme-menu">
              <div className="profile-menu-heading">Appearance</div>
              {([
                ['light', 'Light', 'sun'],
                ['dark', 'Dark', 'moon'],
                ['system', 'System', 'monitor'],
              ] as const).map(([value, label, icon]) => (
                <button key={value} type="button" role="menuitemradio" aria-checked={themeChoice === value} onClick={() => setThemeChoice(value)}>
                  <Icon name={icon} size={16} /> {label}
                  {themeChoice === value && <Icon className="menu-check" name="check" size={15} />}
                </button>
              ))}
              <div className="profile-menu-note">Theme preference is saved on this device.</div>
            </div>
          )}
        </div>
      </aside>

      <main className={`main-panel ${sidebarOpen ? '' : 'main-expanded'}`}>
        <header className="topbar">
          <div className="topbar-left">
            {!sidebarOpen && (
              <button className="icon-button topbar-menu" type="button" aria-label="Show sidebar" title="Show sidebar" onClick={() => setSidebarOpen(true)}>
                <Icon name="menu" size={19} />
              </button>
            )}
            <button className="mobile-menu-button icon-button" type="button" aria-label="Open conversations" onClick={() => setMobileNavOpen(true)}>
              <Icon name="menu" size={19} />
            </button>
          </div>
          <div className="topbar-right">
            {currentTitle && <span className="topbar-conversation-title" title={currentTitle}>{currentTitle}</span>}
          </div>
        </header>

        {sessionError ? (
          <div className="connection-state" role="alert">
            <div className="connection-card">
              <LogoMark /><h1>Can’t connect to Luma</h1>
              <p>{sessionError}</p>
              <button className="primary-button" type="button" onClick={retrySession}>Try again</button>
            </div>
          </div>
        ) : !session ? (
          <div className="connection-state" aria-label="Connecting to Luma"><div className="loading-mark"><LogoMark /><span className="loading-pulse" /></div></div>
        ) : activeConversationId ? (
          <section className="chat-stage chat-stage-conversation" aria-label="Conversation">
            <div className="conversation-scroll" ref={messageScrollRef} onScroll={(event) => {
              const target = event.currentTarget
              followMessagesRef.current = target.scrollHeight - target.scrollTop - target.clientHeight < 100
            }}>
              <div className="message-list" data-testid="message-list">
                {isLoadingConversation ? (
                  <div className="message-loading" role="status"><span className="loading-dots"><i /><i /><i /></span> Loading conversation</div>
                ) : messages.length ? messages.map((message, index) => (
                  <article className={`message message-${message.role}`} key={message.id} data-testid={`${message.role}-message`}>
                    {message.role === 'user' ? (
                      <div className="user-message-content">{message.content}</div>
                    ) : (
                      <div className="assistant-message-content">
                        {message.content ? (
                          <Markdown value={message.content} onCopy={copyText} />
                        ) : message.status === 'streaming' ? (
                          <div className="thinking-state" role="status"><span className="loading-dots"><i /><i /><i /></span><span>Thinking</span></div>
                        ) : message.status === 'failed' ? (
                          <p className="failed-empty">This response couldn’t be completed.</p>
                        ) : null}
                        {message.status === 'stopped' && <span className="message-status">Response stopped</span>}
                        {message.status === 'interrupted' && <span className="message-status">This response was interrupted.</span>}
                        {message.status === 'failed' && <span className="message-status">Response failed</span>}
                      </div>
                    )}
                    {message.role === 'assistant' && message.content && message.status !== 'streaming' && (
                      <MessageActions
                        message={message}
                        canRegenerate={index === messages.length - 1}
                        onCopy={copyText}
                        onRegenerate={() => void sendTurn('', true)}
                      />
                    )}
                  </article>
                )) : !isLoadingConversation ? (
                  <div className="empty-conversation">This conversation is empty. Send a message to begin.</div>
                ) : null}
              </div>
            </div>
            <div className="conversation-composer-wrap">
              {turnError && <TurnErrorNotice error={turnError} currentModel={currentModel} alternativeModel={alternateModel} onSwitchModel={chooseModel} onDismiss={() => setTurnError(null)} />}
              {attachedFileName && <div className="attachment-chip"><Icon name="file" size={14} /> {attachedFileName}<button type="button" aria-label="Remove attached file" onClick={() => {
                setCurrentDraft((current) => removeAttachedFileSection(current, attachedFileName))
                setAttachedFileName('')
              }}><Icon name="close" size={14} /></button></div>}
              <Composer
                value={draft}
                onChange={setCurrentDraft}
                onSubmit={onSubmitDraft}
                onStop={() => void stopTurn()}
                isSending={isSending}
                canSend={Boolean(draft.trim())}
                listening={isListening}
                voiceAvailable={voiceAvailable}
                onVoice={toggleVoice}
                onAttach={attachTextFile}
                addOpen={openPopover === 'add'}
                onToggleAdd={() => setOpenPopover((value) => value === 'add' ? null : 'add')}
                inputRef={composerInputRef}
                onKeyDown={onComposerKeyDown}
                model={currentModel}
                mode={session.mode}
                models={availableModels}
                onChooseModel={chooseModel}
                modelOpen={openPopover === 'model'}
                onToggleModel={() => setOpenPopover((value) => value === 'model' ? null : 'model')}
              />
              <p className="disclaimer">Luma can make mistakes. Avoid sharing passwords or payment details.</p>
            </div>
          </section>
        ) : (
          <section className="chat-stage chat-stage-home" aria-label="Start a conversation">
            {streamInOtherConversation && <div className="active-stream-banner"><span className="status-dot" /> A response is running in another chat <button type="button" onClick={() => void stopTurn()}>Stop</button></div>}
            <div className="home-center">
              <h1>What’s on your mind today?</h1>
              <div className="home-composer">
                {turnError && <TurnErrorNotice error={turnError} currentModel={currentModel} alternativeModel={alternateModel} onSwitchModel={chooseModel} onDismiss={() => setTurnError(null)} />}
                {attachedFileName && <div className="attachment-chip"><Icon name="file" size={14} /> {attachedFileName}<button type="button" aria-label="Remove attached file" onClick={() => {
                  setCurrentDraft((current) => removeAttachedFileSection(current, attachedFileName))
                  setAttachedFileName('')
                }}><Icon name="close" size={14} /></button></div>}
                <Composer
                  value={draft}
                  onChange={setCurrentDraft}
                  onSubmit={onSubmitDraft}
                  onStop={() => void stopTurn()}
                  isSending={isSending}
                  canSend={Boolean(draft.trim())}
                  listening={isListening}
                  voiceAvailable={voiceAvailable}
                  onVoice={toggleVoice}
                  onAttach={attachTextFile}
                  addOpen={openPopover === 'add'}
                  onToggleAdd={() => setOpenPopover((value) => value === 'add' ? null : 'add')}
                  inputRef={composerInputRef}
                  onKeyDown={onComposerKeyDown}
                  model={currentModel}
                  mode={session.mode}
                  models={availableModels}
                  onChooseModel={chooseModel}
                  modelOpen={openPopover === 'model'}
                  onToggleModel={() => setOpenPopover((value) => value === 'model' ? null : 'model')}
                />
              </div>
              <div className="suggestion-grid" aria-label="Suggested prompts">
                {suggestions.map((suggestion) => (
                  <button className="suggestion-card" type="button" key={suggestion.title} onClick={() => chooseSuggestion(suggestion.prompt)} disabled={isSending}>
                    <span className="suggestion-icon"><Icon name={suggestion.icon} size={17} /></span>
                    <span className="suggestion-copy"><strong>{suggestion.title}</strong></span>
                    <Icon className="suggestion-arrow" name="arrow" size={15} />
                  </button>
                ))}
              </div>
            </div>
            <p className="disclaimer home-privacy-note">Luma can make mistakes. Avoid sharing passwords or payment details.</p>
          </section>
        )}
      </main>

      <input ref={textFileRef} className="sr-only" type="file" accept=".txt,.md,.csv,.json,text/plain,text/markdown,text/csv,application/json" onChange={(event) => void onTextFile(event)} />

      {dialog && (
        <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setDialog(null)
        }}>
          {dialog.kind === 'rename' ? (
            <form className="dialog-card" role="dialog" aria-modal="true" aria-labelledby="rename-heading" onSubmit={(event) => void submitRename(event)}>
              <h2 id="rename-heading">Rename conversation</h2>
              <p>Choose a clear name so you can find this chat later.</p>
              <label htmlFor="conversation-title">Conversation name</label>
              <input id="conversation-title" type="text" maxLength={120} value={dialogValue} onChange={(event) => setDialogValue(event.target.value)} autoFocus data-testid="conversation-title" />
              <div className="dialog-actions">
                <button className="secondary-button" type="button" onClick={() => setDialog(null)}>Cancel</button>
                <button className="primary-button" type="submit" disabled={!dialogValue.trim()}>Save</button>
              </div>
            </form>
          ) : (
            <div className="dialog-card" role="dialog" aria-modal="true" aria-labelledby="delete-heading">
              <div className="dialog-icon danger-icon"><Icon name="trash" size={20} /></div>
              <h2 id="delete-heading">Delete this conversation?</h2>
              <p>“{dialog.conversation.title}” will be removed from your history.</p>
              <div className="dialog-actions">
                <button className="secondary-button" type="button" onClick={() => setDialog(null)}>Cancel</button>
                <button className="danger-button" type="button" onClick={() => void submitDelete()}>Delete conversation</button>
              </div>
            </div>
          )}
        </div>
      )}

      {toast && <div className="toast" role="status" aria-live="polite">{toast}</div>}
    </div>
  )
}
