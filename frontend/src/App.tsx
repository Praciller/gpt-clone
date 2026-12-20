import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type CSSProperties, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { api, ApiError, broadcastAuthChange, readEventStream } from './api'
import { GoogleNotice, PluginDialog } from './ChatDialogs'
import { VoiceMode } from './VoiceMode'
import type { Plugin } from './plugins'
import { type DraftAttachment, preparePdf, prepareImage, appendTextAttachment, LIVE_INPUT_BYTE_LIMIT } from './attachments'
import { useConversationDrafts } from './useConversationDrafts'
import { Icon } from './Icon'
import { Composer } from './ChatComposer'
import { shortModelLabel } from './modelLabel'
import { Markdown } from './Markdown'
import type { AuthBootstrap, ConversationSummary, Message, Profile, Project, Session, TurnEvent, Usage, UserPreferences } from './types'
import { Settings, type SettingsSection } from './Settings'
import { AuthDialog } from './AuthDialog'

type ThemeChoice = 'dark' | 'light' | 'system'
type DraftUpdate = string | ((current: string) => string)
type DialogState = { kind: 'rename' | 'delete'; conversation: ConversationSummary } | null
type ProjectDialogState = { kind: 'create' } | { kind: 'rename' | 'delete'; project: Project } | null
type ActiveStream = { conversationId: string; assistantId: string; controller: AbortController; terminal: boolean; content: string }
type TurnError = {
  detail: string
  status?: number
  scope?: 'model' | 'global'
  retryAfterSeconds?: number
  model?: string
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

function revealHistoryMenu(menu: HTMLDivElement | null) {
  const list = menu?.closest('.conversation-list')
  if (!menu || !list) return
  menu.style.maxHeight = Math.min(460, list.clientHeight - 12) + 'px'
  menu.scrollIntoView({ block: 'nearest' })
}

function SideConversation({
  conversation,
  active,
  menuOpen,
  onOpen,
  onMenu,
  onRename,
  onDelete,
  onPin,
  onArchive,
  onMoveTo,
  projects,
}: {
  conversation: ConversationSummary
  active: boolean
  menuOpen: boolean
  onOpen: () => void
  onMenu: () => void
  onRename: () => void
  onDelete: () => void
  onPin: () => void
  onArchive: () => void
  onMoveTo: (projectId: string | null) => void
  projects: Project[]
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
          <div className="popover history-menu" role="menu" ref={revealHistoryMenu}>
            <button type="button" role="menuitem" onClick={onRename} data-testid="rename-conversation">
              <Icon name="edit" size={16} /> Rename
            </button>
            <button type="button" role="menuitem" onClick={onPin} data-testid="pin-conversation">
              <Icon name="pin" size={16} /> {conversation.pinned ? 'Unpin' : 'Pin'}
            </button>
            <div className="history-menu-divider" />
            <div className="history-menu-label">Move to project</div>
            <button type="button" role="menuitemradio" aria-checked={conversation.projectId === null} onClick={() => onMoveTo(null)}>
              <span className="project-menu-check">{conversation.projectId === null ? '✓' : ''}</span> No project
            </button>
            {projects.map((project) => (
              <button type="button" role="menuitemradio" key={project.id} aria-checked={conversation.projectId === project.id} onClick={() => onMoveTo(project.id)}>
                <span className="project-menu-check">{conversation.projectId === project.id ? '✓' : ''}</span> {project.name}
              </button>
            ))}
            <div className="history-menu-divider" />
            <button type="button" role="menuitem" onClick={onArchive} data-testid="archive-conversation">
              <Icon name="archive" size={16} /> Archive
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
        <strong>{isTooLong ? 'This message is too long' : isGlobal ? 'The chat service is temporarily at capacity' : `${affectedModel} is temporarily limited`}</strong>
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
  const [authBootstrap, setAuthBootstrap] = useState<AuthBootstrap | null>(null)
  const user = authBootstrap?.user ?? null
  const [authLoading, setAuthLoading] = useState(true)
  const [authDialogOpen, setAuthDialogOpen] = useState(window.location.hash === '#sign-in')
  const [preferences, setPreferences] = useState<UserPreferences | null>(null)
  const [profile, setProfile] = useState<Profile | null>(null)
  const [usage, setUsage] = useState<Usage | null>(null)
  const [projects, setProjects] = useState<Project[]>([])
  const sessionReadyRef = useRef(false)
  const [selectedModel, setSelectedModel] = useState(() => localStorage.getItem('luma-model') ?? '')
  const [turnError, setTurnError] = useState<TurnError | null>(null)
  const [sessionError, setSessionError] = useState('')
  const [conversations, setConversations] = useState<ConversationSummary[]>([])
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null)
  const [temporaryConversationId, setTemporaryConversationId] = useState<string | null>(null)
  const temporaryConversationRef = useRef<string | null>(null)
  const [temporaryMode, setTemporaryMode] = useState(false)
  const temporaryModeRef = useRef(false)
  const temporaryGenerationRef = useRef(0)
  const [temporaryDraft, setTemporaryDraft] = useState('')
  const [showSettings, setShowSettings] = useState(false)
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('account')
  const [projectDialog, setProjectDialog] = useState<ProjectDialogState>(null)
  const projectsRef = useRef<HTMLElement>(null)
  const [collapsedSections, setCollapsedSections] = useState({ pinned: true, projects: true, recents: false })
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({})
  const [newConversationProjectId, setNewConversationProjectId] = useState<string | null>(null)
  const activeIdRef = useRef<string | null>(null)
  const navigationSequenceRef = useRef(0)
  const conversationLoadSequenceRef = useRef(0)
  const [messages, setMessages] = useState<Message[]>([])
  const [isLoadingConversation, setIsLoadingConversation] = useState(false)
  const [listError, setListError] = useState('')
  const [isSending, setIsSending] = useState(false)
  const [streamingConversationId, setStreamingConversationId] = useState<string | null>(null)
  const sendingRef = useRef(false)
  const pendingTurnRef = useRef<{ cancelled: boolean } | null>(null)
  const activeStreamRef = useRef<ActiveStream | null>(null)
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const searchInputRef = useRef<HTMLInputElement>(null)
  const [openPopover, setOpenPopover] = useState<string | null>(null)
  const [inCall, setInCall] = useState(false)
  const [dialog, setDialog] = useState<DialogState>(null)
  const [dialogValue, setDialogValue] = useState('')
  const [themeChoice, setThemeChoice] = useState<ThemeChoice>(() => {
    const saved = localStorage.getItem('luma-theme')
    return saved === 'light' || saved === 'system' ? saved : 'dark'
  })
  const [systemDark, setSystemDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches)
  const [toast, setToast] = useState('')
  const [isListening, setIsListening] = useState(false)
  const [files, setFiles] = useState<Record<string, DraftAttachment>>({})
  const [plugin, setPlugin] = useState<Plugin | 'Plugins' | null>(null)
  const [pendingGoogle, setPendingGoogle] = useState<{
    action: () => void
    keepForVoice?: boolean
  } | null>(null)
  const acceptedGoogle = useRef(false)
  const draftKey = temporaryMode ? 'temporary' : activeConversationId ?? 'new'
  const attached = files[draftKey]
  const currentModel = selectedModel || session?.model || 'GPT'
  const voiceOption = Boolean(session?.liveVoice && session.geminiModel && (attached?.image || attached?.pdf))
  const canKeep = voiceOption && currentModel === session?.geminiModel
  const keepForVoice = canKeep && attached?.keepForVoice === true
  const removeAttachment = useCallback((key: string) => {
    setFiles((current) => {
      if (!current[key]) return current
      const next = { ...current }
      delete next[key]
      return next
    })
  }, [])
  const imageFileRef = useRef<HTMLInputElement>(null)
  const textFileRef = useRef<HTMLInputElement>(null)
  const composerInputRef = useRef<HTMLTextAreaElement>(null)
  const { draft: storedDraft, setCurrentDraft: setStoredDraft, setDraftForConversation, activateDraft, getDraftForConversation, restoreDraft, clearConversationDraft } = useConversationDrafts(activeIdRef, composerInputRef)
  const draft = temporaryMode ? temporaryDraft : storedDraft
  const setCurrentDraft = useCallback((next: DraftUpdate) => {
    if (temporaryModeRef.current) setTemporaryDraft((current) => typeof next === 'function' ? next(current) : next)
    else setStoredDraft(next)
  }, [setStoredDraft])
  const messageScrollRef = useRef<HTMLDivElement>(null)
  const followMessagesRef = useRef(true)
  const [historyRevision, setHistoryRevision] = useState(0)
  const recognitionRef = useRef<{ stop: () => void } | null>(null)
  const resolvedTheme = themeChoice === 'system' ? (systemDark ? 'dark' : 'light') : themeChoice
  const visibleConversationId = temporaryMode ? temporaryConversationId : activeConversationId
  const isTemporaryConversation = temporaryMode && Boolean(temporaryConversationId)
  const readAloudEnabled = user ? Boolean(preferences?.readAloudEnabled) : localStorage.getItem('luma-voice-read-aloud') === 'true'
  const preferredVoiceName = user ? preferences?.voiceName ?? '' : localStorage.getItem('luma-voice-name') ?? ''
  const preferredVoiceRate = user ? preferences?.voiceRate ?? 1 : Number(localStorage.getItem('luma-voice-rate') ?? '1')
  const canSpeakLatest = typeof window !== 'undefined' && 'speechSynthesis' in window && messages.some((message) => message.role === 'assistant' && message.content.trim())

  const voiceInputEnabled = user ? preferences?.voiceInputEnabled ?? true : localStorage.getItem('luma-voice-input-enabled') !== 'false'
  const voiceRecognitionSupported = typeof window !== 'undefined' && Boolean(
    (window as Window & { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown }).SpeechRecognition
    || (window as Window & { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown }).webkitSpeechRecognition,
  )
  const voiceAvailable = voiceInputEnabled && voiceRecognitionSupported

  const notify = useCallback((message: string) => {
    setToast(message)
    window.setTimeout(() => setToast((current) => current === message ? '' : current), 3600)
  }, [])

  const reloadWorkspace = useCallback(() => {
    sessionReadyRef.current = false
    api.clearWorkspace()
    const stream = activeStreamRef.current
    if (stream && !stream.terminal) {
      stream.terminal = true
      stream.controller.abort()
    }
    activeStreamRef.current = null
    sendingRef.current = false
    temporaryConversationRef.current = null
    temporaryModeRef.current = false
    temporaryGenerationRef.current += 1
    activeIdRef.current = null
    setAuthLoading(true)
    setInCall(false)
    setSession(null)
    setAuthBootstrap(null)
    setPreferences(null)
    setProfile(null)
    setUsage(null)
    setProjects([])
    setFiles({})
    setPlugin(null)
    setPendingGoogle(null)
    acceptedGoogle.current = false
    setConversations([])
    setMessages([])
    setTemporaryConversationId(null)
    setTemporaryMode(false)
    setTemporaryDraft('')
    setActiveConversationId(null)
    setIsSending(false)
    setStreamingConversationId(null)
    setShowSettings(false)
    setAuthDialogOpen(false)
    setOpenPopover(null)
    setToast('')
    window.history.replaceState({}, '', '/')
    document.documentElement.dataset.workspaceStale = 'true'
    window.location.replace('/')
  }, [])

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === 'luma-auth-change') reloadWorkspace()
    }
    const onPageHide = (event: PageTransitionEvent) => {
      if (event.persisted) document.documentElement.dataset.workspaceStale = 'true'
    }
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) reloadWorkspace()
    }
    window.addEventListener('storage', onStorage)
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('pageshow', onPageShow)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('pageshow', onPageShow)
    }
  }, [reloadWorkspace])

  const clearTemporary = useCallback(() => {
    temporaryGenerationRef.current += 1
    const id = temporaryConversationRef.current
    const stream = activeStreamRef.current
    if (id && stream?.conversationId === id && !stream.terminal) {
      stream.terminal = true
      stream.controller.abort()
      void api.stopConversation(id).catch(() => {})
      activeStreamRef.current = null
      setStreamingConversationId(null)
      sendingRef.current = false
      setIsSending(false)
    }
    temporaryConversationRef.current = null
    setTemporaryConversationId(null)
    setTemporaryDraft('')
    setTemporaryMode(false)
    temporaryModeRef.current = false
    setMessages([])
    setTurnError(null)
    removeAttachment('temporary')
  }, [removeAttachment])

  const navigate = useCallback((id: string | null, replace = false) => {
    setInCall(false)
    if (temporaryModeRef.current) clearTemporary()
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
    setTurnError(null)
    if (!id) {
      setMessages([])
      setIsLoadingConversation(false)
      return
    }
    if (!sessionReadyRef.current) {
      setMessages([])
      setIsLoadingConversation(true)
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
        setIsLoadingConversation(false)
        activeIdRef.current = null
        setActiveConversationId(null)
        setMessages([])
        window.history.replaceState({}, '', '/')
      })
      .finally(() => {
        if (conversationLoadSequenceRef.current === loadSequence) setIsLoadingConversation(false)
      })
  }, [activateDraft, clearTemporary, notify])

  const refreshConversations = useCallback(async (query = '') => {
    if (!sessionReadyRef.current) return
    const result = await api.getConversations(query)
    setConversations(sortedConversations(result.conversations))
    setListError('')
  }, [])

  const refreshProjects = useCallback(async () => {
    if (!sessionReadyRef.current) return
    const result = await api.getProjects()
    setProjects(result.projects)
  }, [])

  const refreshWorkspaceData = useCallback(async (alive: () => boolean = () => true) => {
    if (!sessionReadyRef.current) return
    const results = await Promise.allSettled([
      api.getUsage().then((value) => { if (alive()) setUsage(value) }),
      api.getProjects().then((value) => { if (alive()) setProjects(value.projects) }),
    ])
    const projectFailure = results[1]
    if (projectFailure.status === 'rejected' && alive()) setProjects([])
  }, [])

  useEffect(() => {
    document.documentElement.dataset.theme = resolvedTheme
    if (!authLoading && !user) localStorage.setItem('luma-theme', themeChoice)
  }, [authLoading, resolvedTheme, themeChoice, user])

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
    sessionReadyRef.current = false
    setAuthLoading(true)
    setSessionError('')
    if (routeId) {
      activeIdRef.current = routeId
      setActiveConversationId(routeId)
      setIsLoadingConversation(true)
    }

    const bootstrap = async () => {
      try {
        const sessionResult = await api.getSession()
        if (!alive) return
        setSession(sessionResult)

        const authResult = await api.getAuth()
        if (!alive) return
        api.setWorkspace(authResult.user?.id ?? 'guest')
        setAuthBootstrap(authResult)

        const profilePromise = api.getProfile()
        const preferencesPromise = authResult.user ? api.getPreferences() : Promise.resolve(null)
        const [profileResult, preferencesResult] = await Promise.all([profilePromise, preferencesPromise])
        if (!alive) return

        setProfile(profileResult)
        const availableModels = sessionResult.models?.length ? sessionResult.models : [sessionResult.model]
        const savedGuestModel = localStorage.getItem('luma-model')
        const nextModel = authResult.user
          ? preferencesResult && availableModels.includes(preferencesResult.model) ? preferencesResult.model : sessionResult.model
          : savedGuestModel && availableModels.includes(savedGuestModel) ? savedGuestModel : sessionResult.model
        setPreferences(preferencesResult ? { ...preferencesResult, model: nextModel } : null)
        setSelectedModel(nextModel)
        setThemeChoice(authResult.user
          ? preferencesResult?.theme ?? 'dark'
          : (() => {
              const saved = localStorage.getItem('luma-theme')
              return saved === 'light' || saved === 'system' ? saved : 'dark'
            })())
        if (!authResult.user) localStorage.setItem('luma-model', nextModel)

        sessionReadyRef.current = true
        setAuthLoading(false)

        const listPromise = api.getConversations()
          .then((list) => { if (alive) setConversations(sortedConversations(list.conversations)) })
          .catch((error: unknown) => { if (alive) setListError(asError(error)) })
        const workspacePromise = refreshWorkspaceData(() => alive)
        const conversationPromise = routeId && activeIdRef.current === routeId
          ? api.getConversation(routeId)
            .then((conversation) => {
              if (alive && activeIdRef.current === routeId && conversationLoadSequenceRef.current === loadSequence) setMessages(conversation.messages)
            })
            .catch((error: unknown) => {
              if (!alive || activeIdRef.current !== routeId || conversationLoadSequenceRef.current !== loadSequence) return
              notify(asError(error))
              setIsLoadingConversation(false)
              activeIdRef.current = null
              setActiveConversationId(null)
              window.history.replaceState({}, '', '/')
            })
            .finally(() => {
              if (alive && conversationLoadSequenceRef.current === loadSequence) setIsLoadingConversation(false)
            })
          : Promise.resolve()
        await Promise.all([listPromise, conversationPromise, workspacePromise])
      } catch (error) {
        if (!alive) return
        sessionReadyRef.current = false
        setAuthLoading(false)
        setSessionError(asError(error))
      }
    }

    void bootstrap()

    const onPopState = () => navigate(conversationIdFromPath(window.location.pathname), true)
    window.addEventListener('popstate', onPopState)
    return () => {
      alive = false
      window.removeEventListener('popstate', onPopState)
    }
  }, [navigate, notify, refreshWorkspaceData])

  useEffect(() => {
    if (!searchOpen || !session || !sessionReadyRef.current) return
    const timer = window.setTimeout(() => searchInputRef.current?.focus(), 30)
    return () => window.clearTimeout(timer)
  }, [searchOpen])

  useEffect(() => {
    if (!searchOpen) return
    const query = searchQuery.trim()
    let active = true
    const timer = window.setTimeout(() => {
      api.getConversations(query)
        .then((result) => {
          if (active) setConversations(sortedConversations(result.conversations))
        })
        .catch((error: unknown) => {
          if (active) notify(asError(error))
        })
    }, query ? 240 : 0)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [historyRevision, notify, searchOpen, searchQuery, session])

  useEffect(() => {
    if (!openPopover && !dialog && !projectDialog && !mobileNavOpen && !searchOpen) return
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (projectDialog) setProjectDialog(null)
        else if (dialog) setDialog(null)
        else if (openPopover) setOpenPopover(null)
        else if (searchOpen) {
          setSearchOpen(false)
          setSearchQuery('')
          void refreshConversations().catch((error: unknown) => notify(asError(error)))
        } else setMobileNavOpen(false)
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
  }, [dialog, mobileNavOpen, notify, openPopover, projectDialog, refreshConversations, searchOpen])

  useEffect(() => {
    const onGlobalKeyDown = (event: globalThis.KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return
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
    const visible = searchOpen && searchQuery.trim()
      ? conversations
      : conversations.filter((conversation) => !conversation.pinned && !conversation.projectId && !conversation.archived && !conversation.temporary)
    for (const conversation of visible) {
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
  }, [conversations, searchOpen, searchQuery])

  const setCurrentMessages = useCallback((conversationId: string, updater: (current: Message[]) => Message[]) => {
    if (activeIdRef.current === conversationId || temporaryConversationRef.current === conversationId) setMessages((current) => updater(current))
  }, [])

  const updateAssistant = useCallback((conversationId: string, messageId: string, update: (message: Message) => Message) => {
    setCurrentMessages(conversationId, (current) => current.map((message) => message.id === messageId ? update(message) : message))
  }, [setCurrentMessages])

  const stopTurn = useCallback(async () => {
    if (pendingTurnRef.current) {
      pendingTurnRef.current.cancelled = true
      notify('Stopping response…')
      return
    }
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

  const sendTurn = useCallback(async (content: string, regenerate: boolean, image?: string, pdf?: string, keepForVoice = false) => {
    if (sendingRef.current) return
    if (!regenerate && !content.trim()) return
    setTurnError(null)
    const pending = { cancelled: false }
    pendingTurnRef.current = pending
    sendingRef.current = true
    setIsSending(true)
    const isTemporaryTurn = temporaryModeRef.current
    const turnTemporaryGeneration = temporaryGenerationRef.current
    const startingProjectId = newConversationProjectId
    let conversationId = isTemporaryTurn ? temporaryConversationRef.current : activeIdRef.current
    const startingConversationId = conversationId
    const startingNavigationSequence = navigationSequenceRef.current
    let optimisticAssistantId = newId()
    let existingAssistant: Message | undefined
    let turnController: AbortController | null = null
    let streamState: ActiveStream | null = null

    try {
      if (!conversationId) {
        const created = await api.createConversation(isTemporaryTurn ? { temporary: true } : startingProjectId ? { projectId: startingProjectId } : {})
        if (pending.cancelled) {
          if (!isTemporaryTurn) restoreDraft(startingConversationId, content)
          else if (temporaryGenerationRef.current === turnTemporaryGeneration) setTemporaryDraft((current) => current || content)
          await api.deleteConversation(created.id).catch(() => notify('Stopped, but the empty chat could not be removed.'))
          return
        }
        conversationId = created.id
        if (isTemporaryTurn) {
          if (!temporaryModeRef.current || temporaryGenerationRef.current !== turnTemporaryGeneration) {
            await api.deleteConversation(created.id).catch(() => {})
            return
          }
          temporaryConversationRef.current = conversationId
          setTemporaryConversationId(conversationId)
          setMessages([])
          setIsLoadingConversation(false)
        } else {
          if (startingProjectId) setNewConversationProjectId((id) => id === startingProjectId ? null : id)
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
        const userMessage: Message = { id: newId(), role: 'user', content, hadImage: !!image, hadPdf: !!pdf, status: 'completed', createdAt: now }
        const assistantMessage: Message = { id: optimisticAssistantId, role: 'assistant', content: '', status: 'streaming', createdAt: now, model: selectedModel || session?.model }
        setCurrentMessages(conversationId, (current) => [...current, userMessage, assistantMessage])
      }

      const controller = new AbortController()
      turnController = controller
      streamState = { conversationId, assistantId: optimisticAssistantId, controller, terminal: false, content: '' }
      activeStreamRef.current = streamState
      setStreamingConversationId(conversationId)
      const clientTurnId = newId()
      const model = selectedModel || session?.model
      const geminiConsent = model && model === session?.geminiModel ? acceptedGoogle.current : undefined
      const result = await api.startTurn(
        conversationId,
        regenerate
          ? { clientTurnId, regenerate: true, model, geminiConsent }
          : { clientTurnId, content, image, pdf, model, geminiConsent, keepForVoice: keepForVoice || undefined },
        controller.signal,
      )

      if (pendingTurnRef.current === pending) pendingTurnRef.current = null
      if (result instanceof Response) {
        // The server owns a stoppable turn only once it has accepted the request.
        if (pending.cancelled && activeStreamRef.current === streamState) void stopTurn()
        let terminal = false
        await readEventStream(result, (event: TurnEvent) => {
          if (controller.signal.aborted || streamState?.terminal) return
          if (event.type === 'accepted') {
            if (streamState) streamState.assistantId = event.messageId
            const previousAssistantId = optimisticAssistantId
            setCurrentMessages(conversationId!, (current) => current.map((message) => message.id === previousAssistantId
              ? { ...message, id: event.messageId, model: event.model || selectedModel || session?.model }
              : message))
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
            if (!regenerate) {
              if (isTemporaryTurn) setTemporaryDraft((current) => current || content)
              else restoreDraft(conversationId, content)
            }
            if ((event.scope || event.retryAfterSeconds) && (activeIdRef.current === conversationId || temporaryConversationRef.current === conversationId)) {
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
        }, controller.signal)
        if (!terminal && !controller.signal.aborted) {
          if (streamState) streamState.terminal = true
          if (!regenerate) {
            if (isTemporaryTurn) setTemporaryDraft((current) => current || content)
            else restoreDraft(conversationId, content)
          }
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
        if (!regenerate) {
          if (isTemporaryTurn) setTemporaryDraft((current) => current || content)
          else restoreDraft(conversationId ?? startingConversationId, content)
        }
        if (error instanceof ApiError && [413, 429, 503].includes(error.status) && (activeIdRef.current === (conversationId ?? startingConversationId) || temporaryConversationRef.current === conversationId)) {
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
      if (pendingTurnRef.current === pending) pendingTurnRef.current = null
      if (conversationId && (activeIdRef.current === conversationId || temporaryConversationRef.current === conversationId)) {
        const loadSequence = ++conversationLoadSequenceRef.current
        try {
          const conversation = await api.getConversation(conversationId)
          if ((activeIdRef.current === conversationId || temporaryConversationRef.current === conversationId) && conversationLoadSequenceRef.current === loadSequence) setMessages(conversation.messages)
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
        sendingRef.current = false
        setIsSending(false)
      }
    }
  }, [activateDraft, messages, newConversationProjectId, notify, refreshConversations, restoreDraft, selectedModel, session?.geminiModel, session?.model, setCurrentMessages, stopTurn, updateAssistant])

  const confirmDestination = (action: () => void, keepForVoice?: boolean) => {
    if (currentModel === session?.geminiModel && (!acceptedGoogle.current || keepForVoice !== undefined)) {
      setPendingGoogle({ action, keepForVoice })
    } else action()
  }

  const onSubmitDraft = () => confirmDestination(() => {
    if (sendingRef.current) {
      notify('Wait for the current response or stop it before sending another message.')
      return
    }
    if (attached?.pdf && currentModel !== session?.geminiModel) {
      notify('Choose Gemini or remove the PDF.')
      return
    }
    if (attached?.image && currentModel !== session?.geminiModel && !session?.openRouter?.[currentModel]?.image) {
      notify('Choose a model that supports images or remove the image.')
      return
    }
    let content = draft.trim()
    if (attached?.pdf) content ||= 'Summarize this PDF.'
    else if (attached?.image) content ||= 'Describe this image.'
    else if (attached) content = appendTextAttachment(draft, attached.name, attached.text).content
    if (!content) return
    if (attached) removeAttachment(draftKey)
    setOpenPopover(null)
    setCurrentDraft('')
    setTurnError(null)
    if (composerInputRef.current) composerInputRef.current.style.height = '0px'
    void sendTurn(content, false, attached?.image, attached?.pdf, keepForVoice)
  }, canKeep ? keepForVoice : undefined)

  const chooseSuggestion = (prompt: string) => {
    setMobileNavOpen(false)
    if (sendingRef.current) {
      notify('Wait for the current response or stop it before sending another message.')
      return
    }
    if (draft.trim() || attached) {
      setCurrentDraft((current) => current ? current + '\n' + prompt : prompt)
      composerInputRef.current?.focus()
      return
    }
    confirmDestination(() => void sendTurn(prompt, false))
  }

  const openConversation = (id: string) => {
    setNewConversationProjectId(null)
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
      const updated = await api.updateConversation(dialog.conversation.id, { title })
      setHistoryRevision((revision) => revision + 1)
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
      setHistoryRevision((revision) => revision + 1)
      setConversations((current) => current.filter((item) => item.id !== id))
      setDialog(null)
      setOpenPopover(null)
      if (activeIdRef.current === id) navigate(null)
      clearConversationDraft(id)
      removeAttachment(id)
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
      const recordingTemporary = temporaryModeRef.current
      const recordingTemporaryGeneration = temporaryGenerationRef.current
      recognition.onresult = (event) => {
        const transcript = event.results[0]?.[0]?.transcript
        if (transcript) {
          setOpenPopover(current => current === 'voice' ? null : current)
          if (recordingTemporary) {
            if (temporaryModeRef.current && temporaryGenerationRef.current === recordingTemporaryGeneration) setTemporaryDraft((current) => `${current}${current.trim() ? ' ' : ''}${transcript}`)
          }
          else setDraftForConversation(recordingConversationId, (current) => `${current}${current.trim() ? ' ' : ''}${transcript}`)
        }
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

  const speakLatestResponse = () => {
    if (!readAloudEnabled || !('speechSynthesis' in window)) {
      notify('Turn on read aloud in Voice settings to use this feature.')
      return
    }
    const content = [...messages].reverse().find((message) => message.role === 'assistant' && message.content.trim())?.content
    if (!content) return
    const utterance = new SpeechSynthesisUtterance(content)
    const voices = window.speechSynthesis.getVoices()
    if (preferredVoiceName) utterance.voice = voices.find((voice) => voice.name === preferredVoiceName) ?? null
    utterance.rate = Number.isFinite(preferredVoiceRate) ? Math.min(2, Math.max(0.5, preferredVoiceRate)) : 1
    window.speechSynthesis.cancel()
    window.speechSynthesis.speak(utterance)
    setOpenPopover(null)
  }

  const openPlugin = (item: Plugin | 'Plugins') => {
    setOpenPopover(null)
    setMobileNavOpen(false)
    setPlugin(item)
  }

  const attachTextFile = () => {
    setMobileNavOpen(false)
    setOpenPopover(null)
    textFileRef.current?.click()
  }

  const attachImage = () => {
    setOpenPopover(null)
    imageFileRef.current?.click()
  }

  const onBinaryFile = async (file: File, isPdf: boolean) => {
    const navigation = navigationSequenceRef.current
    const generation = temporaryGenerationRef.current
    try {
      const binary = isPdf ? { pdf: await preparePdf(file) } : { image: await prepareImage(file) }
      if (navigation !== navigationSequenceRef.current || generation !== temporaryGenerationRef.current) return
      setFiles(current => ({ ...current, [draftKey]: { name: file.name, text: '', ...binary, keepForVoice: true } }))
      composerInputRef.current?.focus()
      notify('File attached.')
    } catch (error) {
      notify(asError(error))
    }
  }

  const onTextFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const navigation = navigationSequenceRef.current
    const fileIsTemporary = temporaryModeRef.current
    const fileTemporaryGeneration = temporaryGenerationRef.current
    const targetConversationId = fileIsTemporary ? temporaryConversationRef.current : activeIdRef.current
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (session?.geminiModel && (file.type === 'application/pdf' || /\.pdf$/i.test(file.name))) return onBinaryFile(file, true)
    if (session?.geminiModel && file.type.startsWith('image/')) return onBinaryFile(file, false)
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
      if (navigationSequenceRef.current !== navigation) return
      if (text.includes('\0')) {
        notify('Choose a plain text file without binary data.')
        return
      }
      if (fileIsTemporary && (!temporaryModeRef.current || temporaryGenerationRef.current !== fileTemporaryGeneration)) return
      const currentDraft = fileIsTemporary ? temporaryDraft : getDraftForConversation(targetConversationId)
      const attachment = appendTextAttachment(currentDraft, file.name, text)
      if (session?.mode === 'live' && attachment.utf8Bytes > LIVE_INPUT_BYTE_LIMIT) {
        notify(`${file.name} and your current draft exceed the 3,500-byte live input limit, including the file label. Shorten the excerpt or draft.`)
        return
      }
      if (session?.mode !== 'live' && text.length > 3500) {
        notify(`${file.name} has more than 3,500 characters. Choose a shorter excerpt to stay within the message limit.`)
        return
      }
      setFiles((current) => ({ ...current, [draftKey]: { name: file.name, text } }))
      composerInputRef.current?.focus()
      notify(attached ? 'Attachment replaced.' : 'File attached. Its text will be sent with your message.')
    } catch {
      notify('That file could not be read. Try a different text file.')
    }
  }

  const retrySession = () => {
    window.location.replace('/')
  }

  const retryConversationList = () => {
    setListError('')
    void refreshConversations().catch((error: unknown) => setListError(asError(error)))
  }

  const refreshGoogleAuth = useCallback(async () => {
    const current = await api.getAuth()
    if (current.user) {
      reloadWorkspace()
      throw new Error('This browser is already signed in. Reloading your workspace.')
    }
    return current
  }, [reloadWorkspace])

  const finishAuthChange = useCallback(() => {
    broadcastAuthChange()
    reloadWorkspace()
  }, [reloadWorkspace])

  const submitAuth = useCallback(async (mode: 'login' | 'register', email: string, password: string) => {
    if (mode === 'login') await api.login(email, password)
    else await api.register(email, password)
    finishAuthChange()
  }, [finishAuthChange])

  const submitGoogleAuth = useCallback(async (credential: string) => {
    await api.loginWithGoogle(credential)
    finishAuthChange()
  }, [finishAuthChange])

  const signOut = useCallback(async () => {
    await api.logout()
    finishAuthChange()
  }, [finishAuthChange])

  const acceptPreferences = (next: UserPreferences) => {
    const models = session?.models?.length ? session.models : session ? [session.model] : []
    const fallbackModel = session?.model && models.includes(session.model) ? session.model : models[0] ?? ''
    const model = models.includes(next.model) ? next.model : fallbackModel
    setPreferences({ ...next, model })
    setSelectedModel(model)
    setThemeChoice(next.theme)
  }

  const openSettings = (section: SettingsSection = 'account') => {
    void api.getUsage().then(setUsage).catch(() => {})
    setSettingsSection(section)
    setOpenPopover(null)
    setMobileNavOpen(false)
    setShowSettings(true)
  }

  const toggleTemporaryMode = () => {
    setOpenPopover(null)
    if (temporaryModeRef.current) {
      clearTemporary()
      navigate(null)
      notify('Temporary chat cleared from this view. Temporary chats expire after 24 hours.')
      return
    }
    navigate(null)
    setNewConversationProjectId(null)
    temporaryModeRef.current = true
    temporaryGenerationRef.current += 1
    setTemporaryMode(true)
    setTemporaryDraft('')
    notify('Temporary chats stay out of your history and expire after 24 hours.')
  }

  const toggleProjects = () => {
    if (searchOpen) {
      setSearchOpen(false)
      setSearchQuery('')
      void refreshConversations().catch((error: unknown) => notify(asError(error)))
    }
    const expand = searchOpen || collapsedSections.projects
    setCollapsedSections((current) => ({ ...current, projects: !expand }))
    if (expand) requestAnimationFrame(() => projectsRef.current?.scrollIntoView({ block: 'nearest' }))
  }

  const submitProject = async (event: FormEvent) => {
    event.preventDefault()
    if (!projectDialog) return
    const name = dialogValue.trim()
    if (!name) return
    try {
      if (projectDialog.kind === 'create') await api.createProject(name)
      else if (projectDialog.kind === 'rename') await api.updateProject(projectDialog.project.id, name)
      else return
      await refreshProjects()
      setCollapsedSections((current) => ({ ...current, projects: false }))
      setProjectDialog(null)
      setDialogValue('')
      setOpenPopover(null)
      notify(projectDialog.kind === 'create' ? 'Project created.' : 'Project renamed.')
    } catch (error) {
      notify(asError(error))
    }
  }

  const deleteProject = async () => {
    if (!projectDialog || projectDialog.kind !== 'delete') return
    try {
      await api.deleteProject(projectDialog.project.id)
      setNewConversationProjectId((id) => id === projectDialog.project.id ? null : id)
      await Promise.all([refreshProjects(), refreshConversations()])
      setProjectDialog(null)
      setOpenPopover(null)
      notify('Project deleted. Its conversations remain in your history.')
    } catch (error) {
      notify(asError(error))
    }
  }

  const updateConversation = async (conversation: ConversationSummary, patch: Partial<Pick<ConversationSummary, 'pinned' | 'archived' | 'projectId'>>) => {
    try {
      const updated = await api.updateConversation(conversation.id, patch)
      setHistoryRevision((revision) => revision + 1)
      setConversations((current) => sortedConversations(current.map((item) => item.id === updated.id ? updated : item)))
      setOpenPopover(null)
      if (patch.archived) {
        if (activeIdRef.current === conversation.id) navigate(null)
        notify('Chat archived. Find it in More → Archived chats.')
      } else if (updated.pinned) {
        setCollapsedSections((current) => ({ ...current, pinned: false }))
        notify('Chat pinned.')
      } else if (updated.projectId) {
        const projectId = updated.projectId
        setCollapsedSections((current) => ({ ...current, projects: false }))
        setCollapsedProjects((current) => ({ ...current, [projectId]: false }))
      } else {
        setCollapsedSections((current) => ({ ...current, recents: false }))
      }
    } catch (error) {
      notify(asError(error))
    }
  }

  const currentTitle = isTemporaryConversation ? 'Temporary chat' : conversations.find((item) => item.id === activeConversationId)?.title
  const availableModels = session?.models?.length ? session.models : session ? [session.model] : []
  const finishVoice = (id?: string, warning?: string) => {
    setInCall(false)
    if (warning) notify(warning)
    if (!id || !sessionReadyRef.current) return
    followMessagesRef.current = true
    if (temporaryModeRef.current) {
      temporaryConversationRef.current = id
      setTemporaryConversationId(id)
      const sequence = ++conversationLoadSequenceRef.current
      setIsLoadingConversation(true)
      void api.getConversation(id).then(chat => {
        if (temporaryConversationRef.current === id && conversationLoadSequenceRef.current === sequence) {
          setMessages(chat.messages)
        }
      }).catch(error => notify(asError(error))).finally(() => {
        if (conversationLoadSequenceRef.current === sequence) setIsLoadingConversation(false)
      })
      return
    }
    setNewConversationProjectId(null)
    navigate(id)
    void refreshConversations().catch(error => notify(asError(error)))
  }
  const openLiveVoice = session?.liveVoice && voiceInputEnabled && !isListening && !isLoadingConversation ? () => {
    setOpenPopover(null)
    window.speechSynthesis?.cancel()
    setInCall(true)
  } : undefined
  const needsGemini = session?.geminiModel && currentModel !== session.geminiModel && (attached?.pdf || (attached?.image && !session.openRouter?.[currentModel]?.image))
  const routerNotice = currentModel === session?.geminiModel
    ? 'Google may use prompts, files and recent context to improve its products. Use sample data only.'
    : session?.openRouter?.[currentModel]
    ? 'OpenRouter and its provider receive your prompt, recent context, attachments and applicable instructions. Avoid sensitive data.'
    : null
  const alternateModel = turnError?.scope === 'model'
    ? availableModels.find((model) => model !== (turnError.model || currentModel))
    : undefined
  const streamInOtherConversation = isSending && streamingConversationId !== visibleConversationId

  const chooseModel = (model: string) => {
    setSelectedModel(model)
    if (user) {
      void api.updatePreferences({ model })
        .then(acceptPreferences)
        .catch((error: unknown) => {
          setSelectedModel(preferences?.model || session?.model || model)
          notify(asError(error))
        })
    } else localStorage.setItem('luma-model', model)
    setTurnError(null)
    setOpenPopover(null)
    notify(`${shortModelLabel(model)} will be used for your next message.`)
  }

  const attachmentChip = attached && (
    <div className="attachment-chip">
      <div className="attachment-file">
        {attached.image ? <img width={38} height={38} alt="Image preview" src={attached.image} /> : <Icon name="file" size={17} />}
        <span title={attached.name}>{attached.name}</span>
        {(needsGemini || (voiceOption && !canKeep)) && session?.geminiModel &&
          <button type="button" className="use-gemini" onClick={() => chooseModel(session.geminiModel!)}>Use Gemini</button>}
        <button type="button" aria-label="Remove attached file" onClick={() => removeAttachment(draftKey)}>
          <Icon name="close" size={14} />
        </button>
      </div>
      {voiceOption && <div className="voice-keep">
        <label>
          <input type="checkbox" disabled={!canKeep} checked={keepForVoice} aria-describedby="voice-keep-hint"
            onChange={event => {
              const checked = event.currentTarget.checked
              setFiles(current => ({ ...current, [draftKey]: { ...attached, keepForVoice: checked } }))
            }} />
          Keep this file for Voice Mode
        </label>
        <small id="voice-keep-hint">{!canKeep ? 'Select Gemini to use this file in a call.'
          : keepForVoice ? 'Saved in this chat for up to 24 hours.' : 'For this reply only.'}</small>
      </div>}
    </div>
  )

  if (authLoading) {
    return <div className={`connection-state theme-${resolvedTheme}`} aria-label="Connecting to GPT">
      <div className="connection-card"><div className="loading-mark"><LogoMark /><span className="loading-pulse" /></div><p>Loading your workspace…</p></div>
    </div>
  }

  if (sessionError) {
    return <div className={`connection-state theme-${resolvedTheme}`} role="alert">
      <div className="connection-card"><LogoMark /><h1>Can’t load your workspace</h1><p>{sessionError}</p><button className="primary-button" type="button" onClick={retrySession}>Try again</button></div>
    </div>
  }

  if (!session) {
    return <div className={`connection-state theme-${resolvedTheme}`} aria-label="Connecting to GPT">
      <div className="connection-card"><div className="loading-mark"><LogoMark /><span className="loading-pulse" /></div><p>Loading your workspace…</p></div>
    </div>
  }

  if (showSettings && session) {
    return <Settings
      initialSection={settingsSection}
      onClose={() => setShowSettings(false)}
      profile={profile}
      onProfileChange={setProfile}
      theme={themeChoice}
      onThemeChange={setThemeChoice}
      usage={usage}
      session={session}
      currentModel={currentModel}
      onHistoryChange={() => { void refreshConversations().catch((error: unknown) => notify(asError(error))) }}
      user={user}
      authLoading={authLoading}
      preferences={preferences}
      onPreferencesChange={acceptPreferences}
      onSignOut={signOut}
    />
  }

  const profileName = user
    ? profile?.displayName?.trim() || user.email.split('@')[0] || user.email
    : profile?.nickname?.trim() || profile?.displayName?.trim() || 'Guest'
  const profileInitials = (user?.email.split('@')[0] || profile?.displayName?.trim() || profile?.nickname?.trim() || 'G')
    .split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase()
  const profileUsage = usage?.models.find((item) => item.model === currentModel)
  const renderConversation = (conversation: ConversationSummary, marker?: 'pinned' | 'project') => (
    <SideConversation
      key={`${marker ?? 'recent'}:${conversation.id}`}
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
      onPin={() => void updateConversation(conversation, { pinned: !conversation.pinned })}
      onArchive={() => void updateConversation(conversation, { archived: true })}
      onMoveTo={(projectId) => void updateConversation(conversation, { projectId })}
      projects={projects}
    />
  )

  return (
    <>
    <div className={`app-shell theme-${resolvedTheme}`}>
      {mobileNavOpen && <button className="mobile-scrim" type="button" aria-label="Close navigation" onClick={() => setMobileNavOpen(false)} />}
      <aside className={`sidebar ${sidebarOpen ? 'sidebar-open' : 'sidebar-closed'} ${mobileNavOpen ? 'mobile-open' : ''}`} aria-label="Conversation sidebar">
        <div className="sidebar-top">
          <button className="brand-button" type="button" onClick={() => { setNewConversationProjectId(null); navigate(null) }} aria-label="GPT home">
            <span>GPT</span>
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
              <Icon name="panel" size={18} />
            </button>
          </div>
        </div>
        <nav className="sidebar-navigation" aria-label="Main navigation">
          <button className="new-chat-button" type="button" onClick={() => { setNewConversationProjectId(null); navigate(null) }} data-testid="new-chat">
            <Icon name="edit" size={18} /><span>New chat</span>
          </button>
          <div className="sidebar-nav-wrap" data-popover-root>
            <button className="sidebar-nav-button" type="button" aria-haspopup="menu" aria-expanded={openPopover === 'templates'} onClick={() => setOpenPopover((value) => value === 'templates' ? null : 'templates')} data-testid="templates-nav">
              <Icon name="briefcase" size={17} /><span>Templates</span>
            </button>
            {openPopover === 'templates' && <div className="popover sidebar-action-menu" role="menu" aria-label="Prompt templates" data-testid="templates-menu">
              <div className="sidebar-action-heading">Start with a prompt</div>
              {suggestions.map((suggestion) => <button key={suggestion.title} type="button" role="menuitem" onClick={() => { setOpenPopover(null); chooseSuggestion(suggestion.prompt) }}>
                <Icon name={suggestion.icon} size={16} /><span>{suggestion.title}</span>
              </button>)}
            </div>}
          </div>
          <button className="sidebar-nav-button" type="button" aria-expanded={!searchOpen && !collapsedSections.projects} onClick={toggleProjects} data-testid="projects-nav">
            <Icon name="folder" size={17} /><span>Projects</span><span className="sidebar-nav-count">{projects.length || ''}</span>
          </button>
          <button className="sidebar-nav-button" type="button" onClick={() => openPlugin('Plugins')} data-testid="plugins-nav">
            <Icon name="plugin" size={18} /><span>Plugins</span>
          </button>
          <div className="sidebar-nav-wrap" data-popover-root>
            <button className="sidebar-nav-button" type="button" aria-haspopup="menu" aria-expanded={openPopover === 'more'} onClick={() => setOpenPopover((value) => value === 'more' ? null : 'more')} data-testid="more-nav">
              <Icon name="grid" size={17} /><span>More</span><Icon className="nav-trailing" name="chevron" size={14} />
            </button>
            {openPopover === 'more' && <div className="popover sidebar-action-menu" role="menu" aria-label="More GPT options">
              {session?.geminiModel && <button type="button" role="menuitem" onClick={attachTextFile}><Icon name="paperclip" size={17} />Photos &amp; files</button>}
              <button type="button" role="menuitem" onClick={() => openPlugin('GitHub')}><Icon name="github" size={17} />GitHub</button>
              <button type="button" role="menuitem" onClick={() => openPlugin('Wikipedia')}><Icon name="globe" size={17} />Wikipedia</button>
              <hr />
              <button type="button" role="menuitem" onClick={() => openSettings('archived')}><Icon name="archive" size={16} />Archived chats</button>
              <button type="button" role="menuitem" onClick={() => openSettings('shortcuts')}><Icon name="keyboard" size={16} />Keyboard shortcuts</button>
              <button type="button" role="menuitem" onClick={() => openSettings('help')}><Icon name="info" size={16} />Help</button>
              <button type="button" role="menuitem" onClick={() => openSettings('data')}><Icon name="settings" size={16} />Data &amp; privacy</button>
            </div>}
          </div>
        </nav>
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
        <div className="conversation-list" data-testid="conversation-list">
          {listError ? (
            <div className="sidebar-empty sidebar-error">
              <span>{listError}</span><button type="button" onClick={retryConversationList}>Try again</button>
            </div>
          ) : searchOpen && searchQuery.trim() ? (
            groupConversations.length ? groupConversations.map((group) => <section className="history-group" key={group.title} aria-label={group.title}>{group.items.map((conversation) => renderConversation(conversation))}</section>) : <div className="sidebar-empty"><span>No conversations match that search.</span></div>
          ) : <>
            <section className="sidebar-section" aria-label="Pinned chats" data-testid="pinned-section">
              <button className="section-heading" type="button" aria-expanded={!collapsedSections.pinned} onClick={() => setCollapsedSections((current) => ({ ...current, pinned: !current.pinned }))}>
                <span>Pinned</span><Icon className={collapsedSections.pinned ? '' : 'is-open'} name="chevron" size={14} />
              </button>
              {!collapsedSections.pinned && (conversations.filter((conversation) => conversation.pinned && !conversation.archived && !conversation.temporary).length
                ? conversations.filter((conversation) => conversation.pinned && !conversation.archived && !conversation.temporary).map((conversation) => renderConversation(conversation, 'pinned'))
                : <div className="sidebar-empty compact">Pin a conversation to keep it handy.</div>)}
            </section>
            <section className="sidebar-section" aria-label="Projects" data-testid="projects-section" ref={projectsRef}>
              <div className="section-heading-row">
                <button className="section-heading" type="button" aria-expanded={!collapsedSections.projects} onClick={() => setCollapsedSections((current) => ({ ...current, projects: !current.projects }))}>
                  <span>Projects</span><Icon className={collapsedSections.projects ? '' : 'is-open'} name="chevron" size={14} />
                </button>
                <button className="icon-button section-add" type="button" aria-label="Create project" title="Create project" onClick={() => { setProjectDialog({ kind: 'create' }); setDialogValue('') }} data-testid="create-project"><Icon name="plus" size={16} /></button>
              </div>
              {!collapsedSections.projects && (projects.length ? projects.map((project) => (
                <div className="project-section" key={project.id}>
                  <div className="project-row" data-popover-root>
                    <button className="project-toggle" type="button" aria-expanded={!collapsedProjects[project.id]} onClick={() => setCollapsedProjects((current) => ({ ...current, [project.id]: !current[project.id] }))}>
                      <Icon className={collapsedProjects[project.id] ? '' : 'is-open'} name="chevron" size={13} /><Icon name="folder" size={15} /><span>{project.name}</span>
                    </button>
                    <button className="icon-button project-more" type="button" aria-label={`Options for ${project.name}`} aria-haspopup="menu" aria-expanded={openPopover === `project:${project.id}`} onClick={() => setOpenPopover((current) => current === `project:${project.id}` ? null : `project:${project.id}`)}><Icon name="more" size={16} /></button>
                    {openPopover === `project:${project.id}` && <div className="popover history-menu project-menu" role="menu" ref={revealHistoryMenu}>
                      <button type="button" role="menuitem" onClick={() => { setNewConversationProjectId(project.id); navigate(null); setOpenPopover(null) }}><Icon name="plus" size={16} />New chat in project</button>
                      <button type="button" role="menuitem" onClick={() => { setProjectDialog({ kind: 'rename', project }); setDialogValue(project.name); setOpenPopover(null) }}><Icon name="edit" size={16} />Rename project</button>
                      <button type="button" role="menuitem" onClick={() => { setProjectDialog({ kind: 'delete', project }); setOpenPopover(null) }}><Icon name="trash" size={16} />Delete project</button>
                    </div>}
                  </div>
                  {!collapsedProjects[project.id] && conversations.filter((conversation) => conversation.projectId === project.id && !conversation.pinned && !conversation.archived && !conversation.temporary).map((conversation) => renderConversation(conversation, 'project'))}
                </div>
              )) : <div className="sidebar-empty compact">Create a project to group related chats.</div>)}
            </section>
            <section className="sidebar-section" aria-label="Recent conversations" data-testid="recents-section">
              <button className="section-heading" type="button" aria-expanded={!collapsedSections.recents} onClick={() => setCollapsedSections((current) => ({ ...current, recents: !current.recents }))}>
                <span>Recents</span><Icon className={collapsedSections.recents ? '' : 'is-open'} name="chevron" size={14} />
              </button>
              {!collapsedSections.recents && (groupConversations.length ? groupConversations.map((group) => (
                <section className="history-group" key={group.title} aria-label={group.title}>
                  <h2>{group.title}</h2>
                  {group.items.map((conversation) => renderConversation(conversation))}
                </section>
              )) : <div className="sidebar-empty compact">Your conversations will appear here.</div>)}
            </section>
          </>}
        </div>
        <div className="sidebar-footer" data-popover-root>
          {streamInOtherConversation && (
            <div className="streaming-notice">
              <span className="status-dot" /> A response is running
              <button type="button" onClick={() => void stopTurn()} aria-label="Stop the running response"><Icon name="stop" size={14} /></button>
            </div>
          )}
          <button className="profile-button" type="button" aria-haspopup="menu" aria-expanded={openPopover === 'profile'} onClick={() => setOpenPopover((value) => value === 'profile' ? null : 'profile')} data-testid="profile-menu-trigger">
            <span className="profile-avatar">{profileInitials}</span>
            <span className="profile-copy"><strong>{profileName}</strong><small>{user ? user.email : profileUsage ? `${profileUsage.requests}/${profileUsage.requestLimit} requests · Guest` : session?.mode === 'demo' ? 'Guest · Demo mode' : 'Guest · Live session'}</small></span>
            <span className="usage-ring" style={{ '--usage-progress': `${profileUsage ? Math.min(100, profileUsage.requests / Math.max(1, profileUsage.requestLimit) * 100) : 0}%` } as CSSProperties} aria-label={profileUsage ? `${profileUsage.requests} of ${profileUsage.requestLimit} requests used` : 'Usage details'} />
          </button>
          {openPopover === 'profile' && (
            <div className="popover profile-menu" role="menu" data-testid="profile-menu">
              <div className="profile-popover-account"><span className="profile-avatar">{profileInitials}</span><span><strong>{profileName}</strong><small>{user ? `${user.email} · ${user.provider === 'google' ? 'Google account' : 'Email account'}` : session?.mode === 'demo' ? 'Guest · Demo mode' : 'Guest session'}</small></span></div>
              {!user && <button type="button" role="menuitem" className="auth-menu-action" onClick={() => { setOpenPopover(null); setAuthDialogOpen(true) }} data-testid="profile-sign-in"><Icon name="user" size={16} />Sign in to sync chats</button>}
              <button type="button" role="menuitem" onClick={() => openSettings('account')}><Icon name="user" size={16} />Profile</button>
              <button type="button" role="menuitem" onClick={() => openSettings('usage')}><Icon name="waveform" size={16} />Usage</button>
              <button type="button" role="menuitem" onClick={() => openSettings('personalization')}><Icon name="sparkle" size={16} />Personalization</button>
              <button type="button" role="menuitem" onClick={() => openSettings('voice')}><Icon name="volume" size={16} />Voice</button>
              <button type="button" role="menuitem" onClick={() => openSettings('general')}><Icon name="settings" size={16} />Settings</button>
              <button type="button" role="menuitem" onClick={() => openSettings('appearance')}><Icon name="sun" size={16} />Appearance</button>
              <button type="button" role="menuitem" onClick={() => openSettings('data')}><Icon name="settings" size={16} />Data &amp; privacy</button>
              <button type="button" role="menuitem" onClick={() => openSettings('help')}><Icon name="info" size={16} />Help</button>
              {profileUsage && <div className="profile-menu-note">{profileUsage.requests} of {profileUsage.requestLimit} requests · {profileUsage.reservedTokens.toLocaleString()} of {profileUsage.tokenLimit.toLocaleString()} tokens</div>}
              {user && <><div className="profile-menu-divider" /><button type="button" role="menuitem" onClick={() => void signOut().catch((error: unknown) => notify(asError(error)))} data-testid="profile-sign-out"><Icon name="logout" size={16} />Sign out</button></>}
            </div>
          )}
        </div>
      </aside>

      <main className={`main-panel ${sidebarOpen ? '' : 'main-expanded'}`}>
        <header className="topbar">
          <div className="topbar-left">
            {!sidebarOpen && (
              <button className="icon-button topbar-menu" type="button" aria-label="Show sidebar" title="Show sidebar" onClick={() => setSidebarOpen(true)}>
                <Icon name="panel" size={19} />
              </button>
            )}
            <button className="mobile-menu-button icon-button" type="button" aria-label="Open conversations" onClick={() => setMobileNavOpen(true)}>
              <Icon name="menu" size={19} />
            </button>
          </div>
          <div className="topbar-right">
            {currentTitle && <span className="topbar-conversation-title" title={currentTitle}>{currentTitle}</span>}
            {temporaryMode && <span className="temporary-status" role="status">Temporary · expires after 24 hours</span>}
            {!user && <button className="topbar-sign-in" type="button" onClick={() => setAuthDialogOpen(true)} data-testid="sign-in-topbar">Sign in</button>}
            {user && <span className="topbar-account-identity" title={user.email}>{user.email}</span>}
            <button className={`icon-button temporary-toggle ${temporaryMode ? 'is-active' : ''}`} type="button" aria-label={temporaryMode ? 'Leave temporary chat' : 'Start a temporary chat'} title={temporaryMode ? 'Leave temporary chat' : 'Start a temporary chat'} aria-pressed={temporaryMode} onClick={toggleTemporaryMode} data-testid="temporary-mode"><Icon name="glasses" size={19} /></button>
          </div>
        </header>

        {sessionError ? (
          <div className="connection-state" role="alert">
            <div className="connection-card">
              <LogoMark /><h1>Can’t connect to GPT</h1>
              <p>{sessionError}</p>
              <button className="primary-button" type="button" onClick={retrySession}>Try again</button>
            </div>
          </div>
        ) : !session ? (
          <div className="connection-state" aria-label="Connecting to GPT"><div className="loading-mark"><LogoMark /><span className="loading-pulse" /></div></div>
        ) : visibleConversationId ? (
          <section className={`chat-stage chat-stage-conversation ${isTemporaryConversation ? 'is-temporary' : ''}`} aria-label={isTemporaryConversation ? 'Temporary conversation' : 'Conversation'}>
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
                      <div className="user-message-content">
                        {message.model === 'gemini-live-1' && <small className="image-receipt">Voice transcript</small>}
                        {(message.hadImage || message.hadPdf) && <small className="image-receipt">
                          {message.hadPdf ? 'PDF' : 'Image'} · {message.voiceFileUntil && Date.parse(message.voiceFileUntil) > Date.now()
                            ? 'Voice until ' + new Date(message.voiceFileUntil).toLocaleString()
                            : 'Text history only'}
                        </small>}
                        {message.content || 'No speech recognized'}
                      </div>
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
                        canRegenerate={index === messages.length - 1 && !!messages[index - 1]?.content && !messages[index - 1]?.hadImage && !messages[index - 1]?.hadPdf}
                        onCopy={copyText}
                        onRegenerate={() => confirmDestination(() => void sendTurn('', true))}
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
              {attachmentChip}
              <Composer
                value={draft}
                onChange={setCurrentDraft}
                onSubmit={onSubmitDraft}
                onStop={() => void stopTurn()}
                isSending={isSending}
                canSend={Boolean(draft.trim() || attached)}
                listening={isListening}
                voiceAvailable={voiceAvailable}
                voiceInputEnabled={voiceInputEnabled}
                onVoice={toggleVoice}
                onAttach={attachTextFile}
                onAttachImage={attachImage}
                openRouter={session?.openRouter}
                geminiModel={session.geminiModel}
                onPlugins={() => openPlugin('Plugins')}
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
                voicePanelOpen={openPopover === 'voice'}
                onLiveVoice={openLiveVoice}
                onToggleVoicePanel={() => setOpenPopover((value) => value === 'voice' ? null : 'voice')}
                onToggleVoice={toggleVoice}
                onSpeakLatest={speakLatestResponse}
                canSpeakLatest={canSpeakLatest}
                readAloudEnabled={readAloudEnabled}
                onOpenVoiceSettings={() => openSettings('voice')}
              />
              <p className="disclaimer">{routerNotice || 'GPT replies are generated by the selected model and can be inaccurate. Avoid sharing passwords or payment details.'}</p>
            </div>
          </section>
        ) : (
          <section className="chat-stage chat-stage-home" aria-label="Start a conversation">
            {streamInOtherConversation && <div className="active-stream-banner"><span className="status-dot" /> A response is running in another chat <button type="button" onClick={() => void stopTurn()}>Stop</button></div>}
            <div className="home-center">
              <h1>Hey, {profile?.nickname?.trim() || 'there'}. Ready to dive in?</h1>
              {newConversationProjectId && !temporaryMode && projects.find((project) => project.id === newConversationProjectId) && <div className="project-context-label"><Icon name="folder" size={15} /><span>In {projects.find((project) => project.id === newConversationProjectId)?.name}</span><button type="button" aria-label="Remove project context" onClick={() => setNewConversationProjectId(null)}><Icon name="close" size={14} /></button></div>}
              {temporaryMode && <p className="temporary-explainer">This chat won’t appear in history and will expire after 24 hours.</p>}
              <div className="home-composer">
                {turnError && <TurnErrorNotice error={turnError} currentModel={currentModel} alternativeModel={alternateModel} onSwitchModel={chooseModel} onDismiss={() => setTurnError(null)} />}
                {attachmentChip}
                <Composer
                  value={draft}
                  onChange={setCurrentDraft}
                  onSubmit={onSubmitDraft}
                  onStop={() => void stopTurn()}
                  isSending={isSending}
                  canSend={Boolean(draft.trim() || attached)}
                  listening={isListening}
                  voiceAvailable={voiceAvailable}
                  voiceInputEnabled={voiceInputEnabled}
                  onVoice={toggleVoice}
                  onAttach={attachTextFile}
                onAttachImage={attachImage}
                openRouter={session?.openRouter}
                geminiModel={session.geminiModel}
                onPlugins={() => openPlugin('Plugins')}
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
                  voicePanelOpen={openPopover === 'voice'}
                  onLiveVoice={openLiveVoice}
                  onToggleVoicePanel={() => setOpenPopover((value) => value === 'voice' ? null : 'voice')}
                  onToggleVoice={toggleVoice}
                  onSpeakLatest={speakLatestResponse}
                  canSpeakLatest={canSpeakLatest}
                  readAloudEnabled={readAloudEnabled}
                  onOpenVoiceSettings={() => openSettings('voice')}
                />
              </div>
              <div className="suggestion-grid" aria-label="Suggested prompts">
                {suggestions.map((suggestion, index) => (
                  <button className="suggestion-card" type="button" key={suggestion.title} onClick={() => chooseSuggestion(suggestion.prompt)} disabled={isSending}>
                    <span className={`suggestion-icon suggestion-icon-${index}`}><Icon name={suggestion.icon} size={17} /></span>
                    <span className="suggestion-copy"><strong>{suggestion.title}</strong></span>
                    <Icon className="suggestion-arrow" name="arrow" size={15} />
                  </button>
                ))}
              </div>
            </div>
            <p className="disclaimer home-privacy-note">{routerNotice || 'GPT is an independent chat interface powered by the selected model. Replies can be inaccurate; avoid sharing passwords or payment details.'}</p>
          </section>
        )}
      </main>

      {inCall && <VoiceMode workspace={user?.id ?? 'guest'} close={finishVoice} messages={messages}
        destination={{ conversationId: visibleConversationId, temporary: temporaryMode,
          projectId: visibleConversationId || temporaryMode ? null : newConversationProjectId }}
        tools={() => { setInCall(false); setOpenPopover('voice') }} />}
      {pendingGoogle && <GoogleNotice keepForVoice={pendingGoogle.keepForVoice} close={() => setPendingGoogle(null)} accept={() => {
        acceptedGoogle.current = true
        setPendingGoogle(null)
        pendingGoogle.action()
      }} />}
      {plugin && <PluginDialog initial={plugin} replacing={!!attached} close={() => setPlugin(null)} attach={source => {
        setFiles(current => ({ ...current, [draftKey]: source }))
        setPlugin(null)
        composerInputRef.current?.focus()
      }} />}
      {!session?.geminiModel && session?.openRouter?.[currentModel]?.image && <input ref={imageFileRef} className="sr-only" type="file" accept="image/jpeg,image/png,image/webp" aria-label="Upload image" onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void onBinaryFile(file, false) }} />}
      <input ref={textFileRef} className="sr-only" type="file" accept={session?.geminiModel ? ".txt,.md,.csv,.json,.pdf,image/jpeg,image/png,image/webp" : ".txt,.md,.csv,.json,text/plain,text/markdown,text/csv,application/json"} onChange={(event) => void onTextFile(event)} />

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

      {projectDialog && (
        <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setProjectDialog(null)
        }}>
          {projectDialog.kind === 'delete' ? (
            <div className="dialog-card" role="dialog" aria-modal="true" aria-labelledby="delete-project-heading">
              <div className="dialog-icon danger-icon"><Icon name="folder" size={20} /></div>
              <h2 id="delete-project-heading">Delete this project?</h2>
              <p>“{projectDialog.project.name}” will be removed. Its conversations will remain in your history.</p>
              <div className="dialog-actions">
                <button className="secondary-button" type="button" onClick={() => setProjectDialog(null)}>Cancel</button>
                <button className="danger-button" type="button" onClick={() => void deleteProject()} data-testid="delete-project-confirm">Delete project</button>
              </div>
            </div>
          ) : (
            <form className="dialog-card" role="dialog" aria-modal="true" aria-labelledby="project-heading" onSubmit={(event) => void submitProject(event)}>
              <h2 id="project-heading">{projectDialog.kind === 'create' ? 'Create a project' : 'Rename project'}</h2>
              <p>Group related conversations so they’re easier to find.</p>
              <label htmlFor="project-name">Project name</label>
              <input id="project-name" type="text" maxLength={60} value={dialogValue} onChange={(event) => setDialogValue(event.target.value)} autoFocus data-testid="project-name" />
              <div className="dialog-actions">
                <button className="secondary-button" type="button" onClick={() => setProjectDialog(null)}>Cancel</button>
                <button className="primary-button" type="submit" disabled={!dialogValue.trim()}>{projectDialog.kind === 'create' ? 'Create project' : 'Save'}</button>
              </div>
            </form>
          )}
        </div>
      )}

      {toast && <div className="toast" role="status" aria-live="polite">{toast}</div>}
    </div>
      {authDialogOpen && authBootstrap && !user && <AuthDialog
        emailLinks={Boolean(authBootstrap.emailLinks)}
        isLight={resolvedTheme === 'light'}
        onClose={() => setAuthDialogOpen(false)}
        onContinueAsGuest={() => setAuthDialogOpen(false)}
        onRefreshGoogleConfig={refreshGoogleAuth}
        onSubmit={submitAuth}
        onGoogleCredential={submitGoogleAuth}
      />}
    </>
  )
}
