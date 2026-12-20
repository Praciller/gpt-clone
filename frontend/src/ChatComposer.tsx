import { useCallback, useLayoutEffect, useRef, type KeyboardEvent, type RefObject } from 'react'
import { Icon } from './Icon'
import type { Session } from './types'
import { shortModelLabel } from './modelLabel'

function ModelPicker({
  model,
  mode,
  models,
  openRouter,
  geminiModel,
  onChooseModel,
  open,
  onToggle,
}: {
  model: string
  mode: Session['mode']
  models: string[]
  openRouter?: Session['openRouter']
  geminiModel?: string
  onChooseModel: (model: string) => void
  open: boolean
  onToggle: () => void
}) {
  const canChoose = mode === 'live' && models.length > 1
  return (
    <div className="model-selector composer-model-selector" data-popover-root>
      <button className="model-button" type="button" aria-label={`Current model: ${model}`} aria-haspopup="dialog" aria-expanded={open} onClick={onToggle} data-testid="model-selector">
        <Icon className="model-zap" name="zap" size={14} /><span>{shortModelLabel(model)}</span><Icon name="chevron" size={14} />
      </button>
      {open && (
        <div className="popover model-info" role="dialog" aria-label="Model selection and session information">
          <div className="model-info-title"><Icon name="sparkle" size={20} /><span>{canChoose ? 'Choose a model' : shortModelLabel(model)}</span></div>
          <p>{mode === 'live' ? 'Live mode is active. Your selection applies to the next message.' : 'Demo mode is active for this session.'}</p>
          {canChoose ? (
            <div className="model-options" role="radiogroup" aria-label="Available models">
              {models.map((availableModel) => (
                <button className="model-option" key={availableModel} type="button" role="radio" aria-checked={model === availableModel} onClick={() => onChooseModel(availableModel)} data-testid="model-option">
                  <span className="model-option-copy"><strong>{shortModelLabel(availableModel)}</strong><small>{geminiModel === availableModel ? 'Google · Free · Text, photos & PDF' : openRouter?.[availableModel]
                    ? 'OpenRouter · Free · Text & files' + (openRouter[availableModel].image ? ' + images' : '')
                    : openRouter || geminiModel ? 'On server · Text & files' : availableModel}</small></span>
                  {model === availableModel && <Icon name="check" size={16} />}
                </button>
              ))}
            </div>
          ) : <div className="model-meta"><span>Current model</span><strong>{model}</strong></div>}
          <div className="model-meta"><span>Session mode</span><strong>{mode}</strong></div>
          {mode === 'demo' && <p className="model-note">Demo replies come from the local demo service. This session has one available model.</p>}
          {canChoose && <p className="model-note">{geminiModel ? 'Choose Gemini for photos and PDFs. All models can read text files.' : 'Switching does not send a message. Choose a model, then send when ready.'}</p>}
        </div>
      )}
    </div>
  )
}

export function Composer({
  value,
  onChange,
  onSubmit,
  onStop,
  isSending,
  canSend,
  onVoice,
  onAttach,
  onAttachImage,
  onPlugins,
  addOpen,
  onToggleAdd,
  inputRef,
  onKeyDown,
  model,
  mode,
  models,
  openRouter,
  geminiModel,
  onChooseModel,
  modelOpen,
  onToggleModel,
  voicePanelOpen,
  onToggleVoicePanel,
  onLiveVoice,
  onToggleVoice,
  listening,
  voiceAvailable,
  voiceInputEnabled,
  onSpeakLatest,
  canSpeakLatest,
  readAloudEnabled,
  onOpenVoiceSettings,
}: {
  value: string
  onChange: (value: string) => void
  onSubmit: () => void
  onStop: () => void
  isSending: boolean
  canSend: boolean
  onVoice: () => void
  onAttach: () => void
  onAttachImage: () => void
  onPlugins: () => void
  addOpen: boolean
  onToggleAdd: () => void
  inputRef: RefObject<HTMLTextAreaElement | null>
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void
  model: string
  mode: Session['mode']
  models: string[]
  openRouter?: Session['openRouter']
  geminiModel?: string
  onChooseModel: (model: string) => void
  modelOpen: boolean
  onToggleModel: () => void
  voicePanelOpen: boolean
  onToggleVoicePanel: () => void
  onLiveVoice?: () => void
  onToggleVoice: () => void
  listening: boolean
  voiceAvailable: boolean
  voiceInputEnabled: boolean
  onSpeakLatest: () => void
  canSpeakLatest: boolean
  readAloudEnabled: boolean
  onOpenVoiceSettings: () => void
}) {
  const composerRef = useRef<HTMLDivElement>(null)
  const resizeInput = useCallback((element: HTMLTextAreaElement | null) => {
    if (!element) return
    element.style.height = '0px'
    element.style.height = `${Math.min(element.scrollHeight, 200)}px`
  }, [])

  useLayoutEffect(() => {
    resizeInput(inputRef.current)
  }, [inputRef, resizeInput, value])

  useLayoutEffect(() => {
    const composer = composerRef.current
    if (!composer || !(modelOpen || addOpen || voicePanelOpen)) return
    const stage = composer.closest('.chat-stage')
    if (!stage) return
    const positionPanel = () => {
      const bounds = stage.getBoundingClientRect()
      const rect = composer.getBoundingClientRect()
      const above = rect.top - bounds.top
      const below = bounds.bottom - rect.bottom
      composer.dataset.panelSide = above >= below ? 'above' : 'below'
      composer.style.setProperty('--panel-space', Math.max(0, Math.max(above, below) - 16) + 'px')
    }
    positionPanel()
    const observer = new ResizeObserver(positionPanel)
    observer.observe(stage)
    observer.observe(composer)
    stage.addEventListener('scroll', positionPanel)
    return () => {
      observer.disconnect()
      stage.removeEventListener('scroll', positionPanel)
    }
  }, [modelOpen, addOpen, voicePanelOpen])

  return (
    <div className="composer-shell">
      <div ref={composerRef} className="composer" data-testid="composer">
        <div className="composer-left" data-popover-root>
          <button className="icon-button composer-add" type="button" aria-label="Add context" aria-haspopup="menu" aria-expanded={addOpen} onClick={onToggleAdd}>
            <Icon name="plus" size={20} />
          </button>
          {addOpen && <div className="popover add-menu" role="menu">
            <button type="button" role="menuitem" onClick={onAttach}><Icon name="paperclip" size={17} />{geminiModel ? 'Add photos & files' : 'Attach a text file'}</button>
            <p>{geminiModel ? 'Photos up to 5 MB · PDF up to 4 MB' : 'TXT, Markdown, CSV or JSON'}</p>
            {geminiModel && <p>Text files · 3,500 bytes per prompt</p>}
            {!geminiModel && openRouter?.[model]?.image && <>
              <button type="button" role="menuitem" onClick={onAttachImage}><Icon name="paperclip" size={16} />Attach an image</button>
              <p>JPEG, PNG or WebP up to 5 MB. Only used for this reply.</p>
            </>}
            <button type="button" role="menuitem" onClick={onPlugins}><Icon name="plugin" size={17} />Connect a source</button>
            <p>GitHub or Wikipedia</p>
          </div>}
        </div>
        <textarea
          ref={inputRef}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={onKeyDown}
          rows={1}
          aria-label="Message GPT"
          placeholder="Ask GPT"
          data-testid="composer-input"
        />
        <div className="composer-right">
          <ModelPicker model={model} mode={mode} models={models} openRouter={openRouter} geminiModel={geminiModel} onChooseModel={onChooseModel} open={modelOpen} onToggle={onToggleModel} />
          {isSending ? (
            <button className="icon-button stop-button" type="button" aria-label="Stop response" onClick={onStop} data-testid="stop-button"><Icon name="stop" size={17} /></button>
          ) : <>
            <button className={`icon-button voice-button ${listening ? 'is-listening' : ''}`} type="button" aria-label={listening ? 'Stop voice dictation' : 'Start voice dictation'} title="Dictate a message" onClick={voiceAvailable ? onVoice : onToggleVoicePanel}><Icon name="mic" size={18} /></button>
            <button data-popover-root className={`send-button ${canSend ? 'is-ready' : 'is-waveform'}`} type="button"
              aria-label={canSend ? 'Send message' : onLiveVoice ? 'Open voice mode' : 'Open voice tools'}
              title={canSend ? 'Send message' : onLiveVoice ? 'Voice mode · ไทย / English' : 'Open voice tools'}
              onClick={canSend ? onSubmit : onLiveVoice ?? onToggleVoicePanel} data-testid="send-button">
              <Icon name={canSend ? 'send' : 'waveform'} size={17} />
            </button>
          </>}
        </div>
        {voicePanelOpen && <div className="voice-panel" data-popover-root role="dialog" aria-label="Voice tools">
          <div className="voice-panel-heading"><span>Voice tools</span><button className="icon-button" type="button" aria-label="Close voice tools" onClick={onToggleVoicePanel}><Icon name="close" size={15} /></button></div>
          <div className={'voice-orb' + (listening ? ' listening' : '')}><Icon name="waveform" size={32} /></div>
          <strong role="status">{listening ? 'Listening…' : 'Speak or listen'}</strong>
          <p>Review your transcript before sending. Your browser may use its own speech service.</p>
          <button className="voice-action" type="button" onClick={onToggleVoice} disabled={!voiceAvailable}><Icon name={listening ? 'stop' : 'mic'} size={16} />{listening ? 'Stop dictation' : 'Dictate a message'}</button>
          {!voiceAvailable && <p>{voiceInputEnabled ? 'Your browser does not support speech recognition. You can still use read aloud or open voice settings.' : 'Voice input is off. Turn it on in Voice settings to dictate.'}</p>}
          <button className="voice-action" type="button" onClick={onSpeakLatest} disabled={!readAloudEnabled || !canSpeakLatest}><Icon name="volume" size={16} />Read latest response aloud</button>
          {!readAloudEnabled && <p>Read aloud is off. Turn it on in Voice settings.</p>}
          <button className="voice-settings-link" type="button" onClick={onOpenVoiceSettings}>Voice settings</button>
        </div>}
      </div>
    </div>
  )
}
