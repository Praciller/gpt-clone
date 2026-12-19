import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { api, ApiError } from './api'
import { Icon } from './Icon'
import type { ConversationSummary, Profile, Session, Usage } from './types'
import './settings.css'

export type SettingsSection =
  | 'account'
  | 'general'
  | 'appearance'
  | 'voice'
  | 'personalization'
  | 'shortcuts'
  | 'usage'
  | 'archived'
  | 'data'
  | 'help'

export type SettingsTheme = 'dark' | 'light' | 'system'

type SettingsProps = {
  initialSection?: SettingsSection
  onClose: () => void
  profile: Profile | null
  onProfileChange: (profile: Profile) => void
  theme: SettingsTheme
  onThemeChange: (theme: SettingsTheme) => void
  usage: Usage | null
  session: Session
  currentModel: string
  onHistoryChange: () => void
}

type SectionInfo = {
  id: SettingsSection
  label: string
  icon: 'user' | 'settings' | 'sun' | 'mic' | 'edit' | 'keyboard' | 'waveform' | 'archive' | 'info'
  keywords: string
}

const emptyProfile: Profile = { displayName: '', nickname: '', customInstructions: '' }

const sections: { heading: string; items: SectionInfo[] }[] = [
  { heading: 'Profile', items: [{ id: 'account', label: 'Account', icon: 'user', keywords: 'profile name display name plan session model' }] },
  {
    heading: 'App',
    items: [
      { id: 'general', label: 'General', icon: 'settings', keywords: 'app behavior defaults session' },
      { id: 'appearance', label: 'Appearance', icon: 'sun', keywords: 'theme dark light system color' },
      { id: 'voice', label: 'Voice', icon: 'mic', keywords: 'speech microphone read aloud voice input' },
      { id: 'personalization', label: 'Personalization', icon: 'edit', keywords: 'nickname custom instructions preferences' },
      { id: 'shortcuts', label: 'Keyboard shortcuts', icon: 'keyboard', keywords: 'hotkeys enter search keyboard' },
    ],
  },
  {
    heading: 'Data & privacy',
    items: [
      { id: 'usage', label: 'Usage & billing', icon: 'waveform', keywords: 'requests tokens limits reset billing usage' },
      { id: 'archived', label: 'Archived chats', icon: 'archive', keywords: 'history restore archive delete conversations' },
      { id: 'data', label: 'Data controls', icon: 'settings', keywords: 'export download erase delete session' },
    ],
  },
  { heading: 'Support', items: [{ id: 'help', label: 'Help', icon: 'info', keywords: 'support guide faq how to' }] },
]

function displayName(profile: Profile) {
  return profile.displayName.trim() || 'Guest'
}

function initials(name: string) {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase()).join('') || 'G'
}

function formatDate(value: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'Date unavailable'
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
}

function formatCount(value: number) {
  return new Intl.NumberFormat().format(value)
}

function ErrorNote({ children }: { children: string }) {
  return <p className="settings-error" role="alert">{children}</p>
}

function Notice({ children }: { children: string }) {
  return <p className="settings-notice" role="status" aria-live="polite">{children}</p>
}

function SettingsRow({ label, description, children }: { label: string; description: string; children: ReactNode }) {
  return (
    <div className="settings-row">
      <div className="settings-row-copy">
        <h3>{label}</h3>
        <p>{description}</p>
      </div>
      <div className="settings-row-control">{children}</div>
    </div>
  )
}

function Toggle({ checked, label, onChange, testId }: { checked: boolean; label: string; onChange: (value: boolean) => void; testId: string }) {
  return (
    <button
      className={`settings-switch ${checked ? 'is-on' : ''}`}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      data-testid={testId}
    >
      <span />
    </button>
  )
}

export function Settings({
  initialSection = 'account',
  onClose,
  profile,
  onProfileChange,
  theme,
  onThemeChange,
  usage,
  session,
  currentModel,
  onHistoryChange,
}: SettingsProps) {
  const [activeSection, setActiveSection] = useState<SettingsSection>(initialSection)
  const [searchQuery, setSearchQuery] = useState('')
  const [profileDraft, setProfileDraft] = useState<Profile>(profile ?? emptyProfile)
  const [editingDisplayName, setEditingDisplayName] = useState(false)
  const [profileBusy, setProfileBusy] = useState(false)
  const [profileError, setProfileError] = useState('')
  const [profileNotice, setProfileNotice] = useState('')
  const [archiveRows, setArchiveRows] = useState<ConversationSummary[]>([])
  const [archiveBusy, setArchiveBusy] = useState(false)
  const [archiveError, setArchiveError] = useState('')
  const [archiveDelete, setArchiveDelete] = useState<ConversationSummary | null>(null)
  const [archiveActionBusy, setArchiveActionBusy] = useState(false)
  const [archiveNotice, setArchiveNotice] = useState('')
  const [exportBusy, setExportBusy] = useState(false)
  const [eraseDialogOpen, setEraseDialogOpen] = useState(false)
  const [eraseBusy, setEraseBusy] = useState(false)
  const [dataError, setDataError] = useState('')
  const [dataNotice, setDataNotice] = useState('')
  const [dataWarning, setDataWarning] = useState('')
  const [voiceInputEnabled, setVoiceInputEnabled] = useState(() => localStorage.getItem('luma-voice-input-enabled') !== 'false')
  const [readAloudEnabled, setReadAloudEnabled] = useState(() => localStorage.getItem('luma-voice-read-aloud') === 'true')
  const [voiceName, setVoiceName] = useState(() => localStorage.getItem('luma-voice-name') ?? '')
  const [voiceRate, setVoiceRate] = useState(() => {
    const value = Number(localStorage.getItem('luma-voice-rate') ?? '1')
    return Number.isFinite(value) ? Math.min(1.25, Math.max(0.75, value)) : 1
  })
  const [availableVoices, setAvailableVoices] = useState<SpeechSynthesisVoice[]>([])
  const [previewingVoice, setPreviewingVoice] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)
  const contentRef = useRef<HTMLElement>(null)
  const dialogCancelRef = useRef<HTMLButtonElement>(null)
  const effectiveProfile = profile ?? emptyProfile
  const isProfileDirty = profileDraft.displayName !== effectiveProfile.displayName
    || profileDraft.nickname !== effectiveProfile.nickname
    || profileDraft.customInstructions !== effectiveProfile.customInstructions

  useEffect(() => {
    setProfileDraft(profile ?? emptyProfile)
  }, [profile])

  useEffect(() => {
    setActiveSection(initialSection)
  }, [initialSection])

  useEffect(() => {
      contentRef.current?.scrollTo({ top: 0, behavior: 'auto' })
  }, [activeSection])

  useEffect(() => {
    if (archiveDelete || eraseDialogOpen) dialogCancelRef.current?.focus()
  }, [archiveDelete, eraseDialogOpen])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        searchRef.current?.focus()
      } else if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        const target = event.target
        if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || (target instanceof HTMLElement && target.isContentEditable)) return
        event.preventDefault()
        searchRef.current?.focus()
      } else if (event.key === 'Escape') {
        if (archiveDelete) setArchiveDelete(null)
        else if (eraseDialogOpen) setEraseDialogOpen(false)
        else onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [archiveDelete, eraseDialogOpen, onClose])

  const loadArchived = useCallback(async () => {
    setArchiveBusy(true)
    setArchiveError('')
    try {
      const result = await api.getConversations('', true)
      setArchiveRows(result.conversations)
    } catch {
      setArchiveError('Archived conversations could not be loaded. Try again.')
    } finally {
      setArchiveBusy(false)
    }
  }, [])

  useEffect(() => {
    if (activeSection === 'archived') void loadArchived()
  }, [activeSection, loadArchived])

  useEffect(() => {
    if (!('speechSynthesis' in window)) return
    const updateVoices = () => setAvailableVoices(window.speechSynthesis.getVoices())
    updateVoices()
    window.speechSynthesis.addEventListener('voiceschanged', updateVoices)
    return () => window.speechSynthesis.removeEventListener('voiceschanged', updateVoices)
  }, [])

  const visibleSections = useMemo(() => {
    const query = searchQuery.trim().toLocaleLowerCase()
    return sections.map((group) => ({
      ...group,
      items: group.items.filter((item) => !query || `${item.label} ${item.keywords}`.toLocaleLowerCase().includes(query)),
    })).filter((group) => group.items.length > 0)
  }, [searchQuery])

  const saveProfile = async (patch: Partial<Profile>, savedMessage: string) => {
    setProfileBusy(true)
    setProfileError('')
    setProfileNotice('')
    try {
      const result = await api.updateProfile(patch)
      onProfileChange(result)
      setProfileDraft(result)
      setProfileNotice(savedMessage)
      return true
    } catch {
      setProfileError('Your profile could not be saved. Try again.')
      return false
    } finally {
      setProfileBusy(false)
    }
  }

  const saveDisplayName = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (await saveProfile({ displayName: profileDraft.displayName }, 'Display name saved.')) setEditingDisplayName(false)
  }

  const savePersonalization = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    void saveProfile({ nickname: profileDraft.nickname, customInstructions: profileDraft.customInstructions }, 'Personalization saved.')
  }

  const changeVoiceInput = (enabled: boolean) => {
    setVoiceInputEnabled(enabled)
    localStorage.setItem('luma-voice-input-enabled', String(enabled))
  }

  const changeReadAloud = (enabled: boolean) => {
    setReadAloudEnabled(enabled)
    localStorage.setItem('luma-voice-read-aloud', String(enabled))
  }

  const changeVoiceName = (value: string) => {
    setVoiceName(value)
    localStorage.setItem('luma-voice-name', value)
  }

  const changeVoiceRate = (value: number) => {
    setVoiceRate(value)
    localStorage.setItem('luma-voice-rate', String(value))
  }

  const previewVoice = () => {
    if (!('speechSynthesis' in window)) return
    window.speechSynthesis.cancel()
    const utterance = new SpeechSynthesisUtterance('Hello, this is a preview of your voice settings.')
    const selectedVoice = availableVoices.find((voice) => voice.name === voiceName)
    if (selectedVoice) utterance.voice = selectedVoice
    utterance.rate = voiceRate
    utterance.onstart = () => setPreviewingVoice(true)
    utterance.onend = () => setPreviewingVoice(false)
    utterance.onerror = () => setPreviewingVoice(false)
    window.speechSynthesis.speak(utterance)
  }

  const restoreArchived = async (conversation: ConversationSummary) => {
    setArchiveActionBusy(true)
    setArchiveError('')
    try {
      await api.updateConversation(conversation.id, { archived: false })
      setArchiveRows((current) => current.filter((item) => item.id !== conversation.id))
      setArchiveNotice(`“${conversation.title || 'New conversation'}” restored to your history.`)
      onHistoryChange()
    } catch {
      setArchiveError('That conversation could not be restored. Try again.')
    } finally {
      setArchiveActionBusy(false)
    }
  }

  const deleteArchived = async () => {
    if (!archiveDelete) return
    setArchiveActionBusy(true)
    setArchiveError('')
    try {
      await api.deleteConversation(archiveDelete.id)
      setArchiveRows((current) => current.filter((item) => item.id !== archiveDelete.id))
      setArchiveNotice(`“${archiveDelete.title || 'New conversation'}” deleted.`)
      setArchiveDelete(null)
      onHistoryChange()
    } catch {
      setArchiveError('That conversation could not be deleted. Try again.')
    } finally {
      setArchiveActionBusy(false)
    }
  }

  const exportData = async () => {
    setExportBusy(true)
    setDataError('')
    setDataNotice('')
    setDataWarning('')
    try {
      const blob = await api.exportData()
      const exportContents = await blob.text()
      let truncated = false
      try {
        truncated = (JSON.parse(exportContents) as { truncated?: unknown }).truncated === true
      } catch {
        // Keep the original export intact if its contents cannot be parsed here.
      }
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = 'luma-data-export.json'
      document.body.append(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      setDataNotice('Your data export has started downloading.')
      if (truncated) setDataWarning('This export is truncated by server limits (5 MiB, 100 conversations, 10,000 messages, 200 messages per chat, or 100 KB per message). It may not contain all your data, so do not treat it as a complete backup.')
    } catch {
      setDataError('Your data could not be exported. Try again.')
    } finally {
      setExportBusy(false)
    }
  }

  const eraseSession = async () => {
    setEraseBusy(true)
    setDataError('')
    try {
      await api.deleteSession()
      for (const key of ['luma-voice-input-enabled', 'luma-voice-read-aloud', 'luma-voice-name', 'luma-voice-rate']) {
        localStorage.removeItem(key)
      }
      window.location.assign('/')
    } catch (error) {
      setDataError(error instanceof ApiError && error.status === 409
        ? 'Stop active responses before erasing this session.'
        : 'The guest session could not be erased. Try again.')
      setEraseBusy(false)
      setEraseDialogOpen(false)
    }
  }

  const jumpTo = (section: SettingsSection) => {
    setActiveSection(section)
    setSearchQuery('')
  }

  const keepDialogFocus = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return
    const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'))
    if (controls.length === 0) return
    const first = controls[0]
    const last = controls[controls.length - 1]
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  const currentProfileName = displayName(effectiveProfile)

  return (
    <div className="settings-screen" data-testid="settings-screen">
      <aside className="settings-sidebar" aria-label="Settings sidebar">
        <button className="settings-back-button" type="button" onClick={onClose} data-testid="settings-back">
          <span aria-hidden="true">←</span><span>Back to app</span>
        </button>
        <div className="settings-search-wrap" role="search">
          <Icon name="search" size={19} />
          <input
            ref={searchRef}
            type="search"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder="Search"
            aria-label="Search settings"
            data-testid="settings-search"
          />
          {searchQuery && <button className="settings-search-clear" type="button" aria-label="Clear settings search" onClick={() => setSearchQuery('')}><Icon name="close" size={15} /></button>}
        </div>
        <div className="settings-profile-summary">
          <span className="settings-avatar" aria-hidden="true">{initials(currentProfileName)}</span>
          <span className="settings-profile-name">{currentProfileName}</span>
        </div>
        <nav className="settings-nav" aria-label="Settings navigation">
          {visibleSections.length ? visibleSections.map((group) => (
            <section className="settings-nav-group" key={group.heading} aria-label={group.heading}>
              <h2>{group.heading}</h2>
              {group.items.map((item) => (
                <button
                  className={`settings-nav-item ${activeSection === item.id ? 'is-active' : ''}`}
                  key={item.id}
                  type="button"
                  aria-current={activeSection === item.id ? 'page' : undefined}
                  onClick={() => setActiveSection(item.id)}
                  data-testid={`settings-nav-${item.id}`}
                >
                  <Icon name={item.icon} size={17} strokeWidth={1.6} /><span>{item.label}</span>
                </button>
              ))}
            </section>
          )) : (
            <p className="settings-search-empty">No settings match “{searchQuery}”.</p>
          )}
        </nav>
        <p className="settings-sidebar-footnote">Luma · Personal workspace</p>
      </aside>

      <main className="settings-main" ref={contentRef}>
        <div className="settings-content" id="settings-main-content">
          {activeSection === 'account' && (
            <section className="settings-page" id="settings-section-account" aria-labelledby="settings-title-account" data-testid="settings-section-account">
              <header className="settings-page-header"><h1 id="settings-title-account">Account</h1><p>Review your account details</p></header>
              <div className="settings-section-block">
                <h2>Details</h2>
                <form onSubmit={saveDisplayName}>
                  <SettingsRow label="Name" description="The name shown in your Luma workspace">
                    {editingDisplayName ? (
                      <div className="settings-edit-control">
                        <input
                          id="profile-display-name"
                          type="text"
                          maxLength={48}
                          value={profileDraft.displayName}
                          onChange={(event) => {
                            setProfileDraft((current) => ({ ...current, displayName: event.target.value }))
                            setProfileNotice('')
                          }}
                          aria-label="Display name"
                          placeholder="Guest"
                          autoFocus
                          data-testid="profile-display-name"
                        />
                        {profileDraft.displayName !== effectiveProfile.displayName && <button className="settings-save-inline" type="submit" disabled={profileBusy} data-testid="settings-save-display-name">{profileBusy ? 'Saving…' : 'Save'}</button>}
                        <button className="settings-cancel-inline" type="button" onClick={() => {
                          setProfileDraft((current) => ({ ...current, displayName: effectiveProfile.displayName }))
                          setEditingDisplayName(false)
                          setProfileError('')
                        }} aria-label="Cancel display name edit" data-testid="settings-cancel-display-name"><Icon name="close" size={15} /></button>
                      </div>
                    ) : (
                      <div className="settings-display-name-control">
                        <span className="settings-value">{profileDraft.displayName || 'Not set'}</span>
                        {profile && <button className="settings-edit-button" type="button" aria-label="Edit display name" onClick={() => setEditingDisplayName(true)} data-testid="settings-edit-display-name"><Icon name="edit" size={17} strokeWidth={1.6} /></button>}
                      </div>
                    )}
                  </SettingsRow>
                </form>
                <SettingsRow label="Plan" description="Guest access with no account billing or paid subscription">
                  <span className="settings-value-badge">Guest</span>
                </SettingsRow>
                <SettingsRow label="Session mode" description="Replies come from the local demo service or a private model">
                  <span className="settings-value">{session.mode}</span>
                </SettingsRow>
                <SettingsRow label="Current model" description="Model selected for your next message">
                  <span className="settings-value settings-model-value">{currentModel}</span>
                </SettingsRow>
                <SettingsRow label="Available models" description="Models available in the composer">
                  <span className="settings-value">{session.models.length ? session.models.length : 1}</span>
                </SettingsRow>
              </div>
              <div className="settings-section-block settings-danger-block">
                <h2>Account actions</h2>
                <SettingsRow label="Delete guest session" description="Permanently erase this profile, its conversations, and messages.">
                  <button className="settings-danger-text-action" type="button" onClick={() => jumpTo('data')} data-testid="settings-account-data-link">Data controls <span aria-hidden="true">↗</span></button>
                </SettingsRow>
              </div>
              {profileError && <ErrorNote>{profileError}</ErrorNote>}
              {profileNotice && <Notice>{profileNotice}</Notice>}
            </section>
          )}

          {activeSection === 'general' && (
            <section className="settings-page" id="settings-section-general" aria-labelledby="settings-title-general" data-testid="settings-section-general">
              <header className="settings-page-header"><h1 id="settings-title-general">General</h1><p>How Luma works in this browser</p></header>
              <div className="settings-section-block">
                <h2>Conversation behavior</h2>
                <SettingsRow label="Send a message" description="Press Enter to send. Press Shift + Enter to add a new line.">
                  <button className="settings-text-action" type="button" onClick={() => jumpTo('shortcuts')}>View shortcuts <span aria-hidden="true">↗</span></button>
                </SettingsRow>
                <SettingsRow label="History" description="Saved chats remain in this guest session. Temporary chats expire after 24 hours and are physically purged periodically.">
                  <button className="settings-text-action" type="button" onClick={() => jumpTo('archived')}>Manage archived chats <span aria-hidden="true">↗</span></button>
                </SettingsRow>
                <SettingsRow label="Privacy controls" description="Download your data or erase this guest session at any time.">
                  <button className="settings-text-action" type="button" onClick={() => jumpTo('data')}>Open data controls <span aria-hidden="true">↗</span></button>
                </SettingsRow>
              </div>
            </section>
          )}

          {activeSection === 'appearance' && (
            <section className="settings-page" id="settings-section-appearance" aria-labelledby="settings-title-appearance" data-testid="settings-section-appearance">
              <header className="settings-page-header"><h1 id="settings-title-appearance">Appearance</h1><p>Choose how Luma looks on this device</p></header>
              <div className="settings-section-block">
                <h2>Theme</h2>
                <p className="settings-section-intro">Your preference is saved in this browser.</p>
                <div className="settings-theme-options" role="radiogroup" aria-label="Theme">
                  {([
                    ['light', 'Light', 'sun', 'A bright interface for well-lit spaces.'],
                    ['dark', 'Dark', 'moon', 'A darker interface with less glare.'],
                    ['system', 'System', 'monitor', 'Follow your device appearance setting.'],
                  ] as const).map(([value, label, icon, description]) => (
                    <button
                      className={`settings-theme-choice ${theme === value ? 'is-selected' : ''}`}
                      type="button"
                      role="radio"
                      aria-checked={theme === value}
                      key={value}
                      onClick={() => onThemeChange(value)}
                      data-testid={`settings-theme-${value}`}
                    >
                      <span className="settings-theme-icon"><Icon name={icon} size={19} /></span>
                      <span className="settings-theme-copy"><strong>{label}</strong><small>{description}</small></span>
                      <span className="settings-radio" aria-hidden="true" />
                    </button>
                  ))}
                </div>
              </div>
            </section>
          )}

          {activeSection === 'voice' && (
            <section className="settings-page" id="settings-section-voice" aria-labelledby="settings-title-voice" data-testid="settings-section-voice">
              <header className="settings-page-header"><h1 id="settings-title-voice">Voice</h1><p>Configure speech input and read-aloud</p></header>
              <div className="settings-section-block">
                <h2>Voice input</h2>
                <SettingsRow label="Use voice input" description="Show the microphone control when your browser supports speech recognition.">
                  <Toggle checked={voiceInputEnabled} label="Use voice input" onChange={changeVoiceInput} testId="settings-voice-input" />
                </SettingsRow>
                <div className="settings-callout"><Icon name="info" size={17} /><p>Voice input uses your browser’s speech recognition. Your browser may process audio using its configured speech service; Luma receives recognized text only after you send the message.</p></div>
              </div>
              <div className="settings-section-block">
                <h2>Read aloud</h2>
                <SettingsRow label="Read responses aloud" description="Use browser speech synthesis for replies; voice availability and processing depend on your browser and device.">
                  <Toggle checked={readAloudEnabled} label="Read responses aloud" onChange={changeReadAloud} testId="settings-voice-read-aloud" />
                </SettingsRow>
                <SettingsRow label="Voice" description="Choose a voice available on this device">
                  <select className="settings-select" value={voiceName} onChange={(event) => changeVoiceName(event.target.value)} disabled={!('speechSynthesis' in window)} aria-label="Read-aloud voice" data-testid="settings-voice-select">
                    <option value="">System default</option>
                    {availableVoices.map((voice) => <option key={`${voice.name}-${voice.lang}`} value={voice.name}>{voice.name} · {voice.lang}</option>)}
                  </select>
                </SettingsRow>
                <SettingsRow label="Speaking speed" description={`${voiceRate.toFixed(2)}× normal speed`}>
                  <div className="settings-range-control"><span>Slower</span><input type="range" min="0.75" max="1.25" step="0.05" value={voiceRate} onChange={(event) => changeVoiceRate(Number(event.target.value))} aria-label="Speaking speed" data-testid="settings-voice-rate" /><span>Faster</span></div>
                </SettingsRow>
                <div className="settings-voice-preview-row">
                  <p>{'speechSynthesis' in window ? 'Preview your selected voice and speed.' : 'Speech synthesis is not available in this browser.'}</p>
                  <button className="settings-secondary-button" type="button" onClick={previewVoice} disabled={!('speechSynthesis' in window) || previewingVoice} data-testid="settings-voice-preview">
                    <Icon name="mic" size={16} /> {previewingVoice ? 'Playing preview…' : 'Play sample'}
                  </button>
                </div>
              </div>
            </section>
          )}

          {activeSection === 'personalization' && (
            <section className="settings-page" id="settings-section-personalization" aria-labelledby="settings-title-personalization" data-testid="settings-section-personalization">
              <header className="settings-page-header"><h1 id="settings-title-personalization">Personalization</h1><p>Help Luma address you and follow your preferences</p></header>
              <form className="settings-form" onSubmit={savePersonalization}>
                <div className="settings-section-block">
                  <h2>About you</h2>
                  <div className="settings-form-field">
                    <label htmlFor="profile-nickname">Nickname</label>
                    <p>What should Luma call you?</p>
                    <input
                      id="profile-nickname"
                      type="text"
                      maxLength={32}
                      value={profileDraft.nickname}
                      onChange={(event) => {
                        setProfileDraft((current) => ({ ...current, nickname: event.target.value }))
                        setProfileNotice('')
                      }}
                      placeholder="Add a nickname"
                      data-testid="profile-nickname"
                    />
                    <span className="settings-character-count">{profileDraft.nickname.length}/32</span>
                  </div>
                  <div className="settings-form-field">
                    <label htmlFor="profile-instructions">Custom instructions</label>
                    <p>These instructions are used with saved chats on live models. Demo and Temporary chats do not include them; they count toward live context limits.</p>
                    <textarea
                      id="profile-instructions"
                      maxLength={300}
                      rows={5}
                      value={profileDraft.customInstructions}
                      onChange={(event) => {
                        setProfileDraft((current) => ({ ...current, customInstructions: event.target.value }))
                        setProfileNotice('')
                      }}
                      placeholder="For example: Keep answers concise and explain technical terms."
                      data-testid="profile-instructions"
                    />
                    <span className="settings-character-count">{profileDraft.customInstructions.length}/300</span>
                  </div>
                </div>
                {profileError && <ErrorNote>{profileError}</ErrorNote>}
                {profileNotice && <Notice>{profileNotice}</Notice>}
                {isProfileDirty && <div className="settings-form-actions">
                  <button className="settings-primary-button" type="submit" disabled={!profile || profileBusy} data-testid="settings-save-profile">{profileBusy ? 'Saving…' : 'Save changes'}</button>
                </div>}
              </form>
            </section>
          )}

          {activeSection === 'shortcuts' && (
            <section className="settings-page" id="settings-section-shortcuts" aria-labelledby="settings-title-shortcuts" data-testid="settings-section-shortcuts">
              <header className="settings-page-header"><h1 id="settings-title-shortcuts">Keyboard shortcuts</h1><p>Use Luma without reaching for the mouse</p></header>
              <div className="settings-section-block">
                <h2>Shortcuts</h2>
                <div className="settings-shortcut-list">
                  <div className="settings-shortcut-row"><span>Search conversations</span><span className="settings-key-group"><kbd>Ctrl</kbd><b>+</b><kbd>K</kbd><small>or</small><kbd>⌘</kbd><b>+</b><kbd>K</kbd></span></div>
                  <div className="settings-shortcut-row"><span>Send a message</span><span className="settings-key-group"><kbd>Enter</kbd></span></div>
                  <div className="settings-shortcut-row"><span>Add a new line</span><span className="settings-key-group"><kbd>Shift</kbd><b>+</b><kbd>Enter</kbd></span></div>
                  <div className="settings-shortcut-row"><span>Close an open menu or dialog</span><span className="settings-key-group"><kbd>Esc</kbd></span></div>
                </div>
              </div>
            </section>
          )}

          {activeSection === 'usage' && (
            <section className="settings-page" id="settings-section-usage" aria-labelledby="settings-title-usage" data-testid="settings-section-usage">
              <header className="settings-page-header"><h1 id="settings-title-usage">Usage &amp; billing</h1><p>Review request and token limits for this session</p></header>
              <div className="settings-section-block">
                <h2>Current usage</h2>
                {!usage ? <p className="settings-muted">Usage information is loading.</p> : usage.models.length === 0 ? (
                  <div className="settings-empty-state"><span className="settings-empty-icon"><Icon name="info" size={20} /></span><h3>No metered usage</h3><p>Demo mode does not use a paid model or record billable requests.</p></div>
                ) : (
                  <>
                    <p className="settings-section-intro">Usage resets {formatDate(usage.resetAt)}.</p>
                    <div className="settings-usage-list" data-testid="settings-usage">
                      {usage.models.map((model) => {
                        const requestPercent = model.requestLimit > 0 ? Math.min(100, model.requests / model.requestLimit * 100) : 0
                        const tokenPercent = model.tokenLimit > 0 ? Math.min(100, model.reservedTokens / model.tokenLimit * 100) : 0
                        return (
                          <article className="settings-usage-card" key={model.model}>
                            <h3>{model.model}</h3>
                            <div className="settings-usage-metric"><div><span>Requests</span><strong>{formatCount(model.requests)} <small>of {formatCount(model.requestLimit)}</small></strong></div><div className="settings-progress" role="progressbar" aria-label={`${model.model} requests`} aria-valuemin={0} aria-valuemax={model.requestLimit} aria-valuenow={model.requests}><span style={{ width: `${requestPercent}%` }} /></div></div>
                            <div className="settings-usage-metric"><div><span>Reserved tokens</span><strong>{formatCount(model.reservedTokens)} <small>of {formatCount(model.tokenLimit)}</small></strong></div><div className="settings-progress" role="progressbar" aria-label={`${model.model} reserved tokens`} aria-valuemin={0} aria-valuemax={model.tokenLimit} aria-valuenow={model.reservedTokens}><span style={{ width: `${tokenPercent}%` }} /></div></div>
                          </article>
                        )
                      })}
                    </div>
                  </>
                )}
              </div>
              <div className="settings-section-block">
                <h2>Session mode</h2>
                <SettingsRow label={session.mode === 'live' ? 'Live inference' : 'Demo mode'} description={session.mode === 'live' ? 'Live model requests are subject to per-session and per-model limits.' : 'Demo replies are deterministic and do not use a paid provider.'}>
                  <span className="settings-value">{session.mode}</span>
                </SettingsRow>
              </div>
            </section>
          )}

          {activeSection === 'archived' && (
            <section className="settings-page" id="settings-section-archived" aria-labelledby="settings-title-archived" data-testid="settings-section-archived">
              <header className="settings-page-header"><h1 id="settings-title-archived">Archived chats</h1><p>Restore a chat to your history or delete it permanently</p></header>
              <div className="settings-section-block">
                <div className="settings-section-title-row"><h2>Your archived chats</h2><button className="settings-refresh-button" type="button" onClick={() => void loadArchived()} disabled={archiveBusy} aria-label="Refresh archived chats"><Icon name="refresh" size={16} /></button></div>
                {archiveError && <ErrorNote>{archiveError}</ErrorNote>}
                {archiveNotice && <Notice>{archiveNotice}</Notice>}
                {archiveBusy ? <p className="settings-muted" role="status">Loading archived chats…</p> : archiveRows.length === 0 ? (
                  <div className="settings-empty-state"><span className="settings-empty-icon"><Icon name="file" size={20} /></span><h3>No archived chats</h3><p>Chats you archive will appear here.</p></div>
                ) : (
                  <div className="settings-archive-list" data-testid="settings-archive-list">
                    {archiveRows.map((conversation) => (
                      <article className="settings-archive-row" key={conversation.id}>
                        <div className="settings-archive-copy"><h3>{conversation.title || 'New conversation'}</h3><p>Updated {formatDate(conversation.updatedAt)}</p></div>
                        <div className="settings-archive-actions">
                          <button className="settings-secondary-button" type="button" onClick={() => void restoreArchived(conversation)} disabled={archiveActionBusy} data-testid={`settings-restore-${conversation.id}`}><Icon name="refresh" size={15} /> Restore</button>
                          <button className="settings-danger-icon-button" type="button" aria-label={`Delete ${conversation.title || 'conversation'}`} onClick={() => setArchiveDelete(conversation)} disabled={archiveActionBusy} data-testid={`settings-delete-${conversation.id}`}><Icon name="trash" size={16} /></button>
                        </div>
                      </article>
                    ))}
                  </div>
                )}
              </div>
            </section>
          )}

          {activeSection === 'data' && (
            <section className="settings-page" id="settings-section-data" aria-labelledby="settings-title-data" data-testid="settings-section-data">
              <header className="settings-page-header"><h1 id="settings-title-data">Data controls</h1><p>Download a copy or erase this guest session</p></header>
              <div className="settings-section-block">
                <h2>Your data</h2>
                <SettingsRow label="Export data" description="Download your profile, conversations, and messages as a JSON file.">
                  <button className="settings-secondary-button" type="button" onClick={() => void exportData()} disabled={exportBusy} data-testid="settings-export"><Icon name="file" size={16} />{exportBusy ? 'Preparing…' : 'Export'}</button>
                </SettingsRow>
                <div className="settings-callout"><Icon name="info" size={17} /><p>Exports are created for this guest session. Store the downloaded file somewhere private because it may contain conversation text.</p></div>
              </div>
              <div className="settings-section-block settings-danger-block">
                <h2>Delete session</h2>
                <SettingsRow label="Erase guest session" description="Permanently delete this session, its profile, and every conversation and message.">
                  <button className="settings-danger-button" type="button" onClick={() => setEraseDialogOpen(true)} data-testid="settings-erase-session"><Icon name="trash" size={16} /> Erase session</button>
                </SettingsRow>
              </div>
              {dataError && <ErrorNote>{dataError}</ErrorNote>}
              {dataWarning && <p className="settings-warning" role="status" aria-live="polite">{dataWarning}</p>}
              {dataNotice && <Notice>{dataNotice}</Notice>}
            </section>
          )}

          {activeSection === 'help' && (
            <section className="settings-page" id="settings-section-help" aria-labelledby="settings-title-help" data-testid="settings-section-help">
              <header className="settings-page-header"><h1 id="settings-title-help">Help</h1><p>Quick answers about using Luma</p></header>
              <div className="settings-section-block settings-help-list">
                <details><summary>How do I start a conversation?</summary><p>Return to the app, choose New chat, then enter a question. Enter sends the message; Shift + Enter adds a line break.</p></details>
                <details><summary>What is this guest session?</summary><p>This browser has an anonymous Luma session. Saved chats expire after 30 days of inactivity. Temporary chats never appear in history or search, expire after 24 hours, and are physically purged during periodic cleanup. Temporary chat content is not included in exports.</p></details>
                <details><summary>How does voice privacy work?</summary><p>Dictation uses your browser’s speech-recognition service and may be processed by a service configured in your browser. Luma receives recognized text only after you send it. Read-aloud uses browser speech synthesis; voices and processing depend on your browser and device.</p></details>
                <details><summary>How can I keep a copy of my chats?</summary><p>Use Data controls to download a JSON export for this session. The file may contain your conversation text, so keep it private.</p><button className="settings-text-action" type="button" onClick={() => jumpTo('data')}>Open data controls <span aria-hidden="true">↗</span></button></details>
                <details><summary>Can I change what Luma calls me?</summary><p>Set a display name in Account or a nickname and custom instructions in Personalization.</p><button className="settings-text-action" type="button" onClick={() => jumpTo('personalization')}>Open personalization <span aria-hidden="true">↗</span></button></details>
                <details><summary>What happens when I erase my session?</summary><p>The profile, chats, and messages for this guest session are permanently deleted. The app then opens a new guest session.</p><button className="settings-text-action" type="button" onClick={() => jumpTo('data')}>Review data controls <span aria-hidden="true">↗</span></button></details>
              </div>
            </section>
          )}
        </div>
      </main>

      {archiveDelete && (
        <div className="settings-dialog-backdrop" role="presentation" onKeyDown={keepDialogFocus} onMouseDown={(event) => { if (event.target === event.currentTarget && !archiveActionBusy) setArchiveDelete(null) }}>
          <section className="settings-dialog" role="alertdialog" aria-modal="true" aria-labelledby="archive-delete-title" aria-describedby="archive-delete-description">
            <h2 id="archive-delete-title">Delete this archived chat?</h2>
            <p id="archive-delete-description">“{archiveDelete.title || 'New conversation'}” and its messages will be permanently deleted.</p>
            <div className="settings-dialog-actions"><button ref={dialogCancelRef} className="settings-secondary-button" type="button" onClick={() => setArchiveDelete(null)} disabled={archiveActionBusy}>Cancel</button><button className="settings-danger-button" type="button" onClick={() => void deleteArchived()} disabled={archiveActionBusy} data-testid="settings-delete-confirm">{archiveActionBusy ? 'Deleting…' : 'Delete chat'}</button></div>
          </section>
        </div>
      )}

      {eraseDialogOpen && (
        <div className="settings-dialog-backdrop" role="presentation" onKeyDown={keepDialogFocus} onMouseDown={(event) => { if (event.target === event.currentTarget && !eraseBusy) setEraseDialogOpen(false) }}>
          <section className="settings-dialog" role="alertdialog" aria-modal="true" aria-labelledby="erase-session-title" aria-describedby="erase-session-description">
            <span className="settings-dialog-danger-icon"><Icon name="trash" size={19} /></span>
            <h2 id="erase-session-title">Erase this guest session?</h2>
            <p id="erase-session-description">This permanently deletes your profile, conversations, and messages for this session. This action cannot be undone.</p>
            <div className="settings-dialog-actions"><button ref={dialogCancelRef} className="settings-secondary-button" type="button" onClick={() => setEraseDialogOpen(false)} disabled={eraseBusy}>Cancel</button><button className="settings-danger-button" type="button" onClick={() => void eraseSession()} disabled={eraseBusy} data-testid="settings-erase-confirm">{eraseBusy ? 'Erasing…' : 'Erase session'}</button></div>
          </section>
        </div>
      )}
    </div>
  )
}

export default Settings
