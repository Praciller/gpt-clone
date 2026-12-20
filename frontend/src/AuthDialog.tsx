import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { api, ApiError } from './api'
import type { AuthBootstrap } from './types'
import './auth.css'

type AuthMode = 'login' | 'register' | 'forgot'
type GoogleCredentialResponse = { credential?: string }
type GoogleIdApi = {
  initialize: (options: {
    client_id: string
    nonce: string
    callback: (response: GoogleCredentialResponse) => void
    auto_select?: boolean
    cancel_on_tap_outside?: boolean
  }) => void
  renderButton: (element: HTMLElement, options: {
    theme: 'outline' | 'filled_black'
    size: 'large'
    shape: 'pill'
    text: 'continue_with'
    width: number
  }) => void
  cancel?: () => void
}

declare global {
  interface Window {
    google?: { accounts?: { id?: GoogleIdApi } }
  }
}

type AuthDialogProps = {
  emailLinks: boolean
  isLight: boolean
  onClose: () => void
  onContinueAsGuest: () => void
  onRefreshGoogleConfig: () => Promise<AuthBootstrap>
  onSubmit: (mode: 'login' | 'register', email: string, password: string) => Promise<void>
  onGoogleCredential: (credential: string) => Promise<void>
}

function errorMessage(error: unknown, mode: AuthMode) {
  if (error instanceof ApiError) {
    if (mode === 'login' && (error.status === 401 || error.status === 403)) return 'That email and password combination was not recognized.'
    if (mode === 'register' && error.status === 409) return 'An account already exists for that email. Sign in instead.'
    if (error.status === 429) return 'There have been too many attempts. Wait a moment, then try again.'
    if (error.status === 400 || error.status === 422) return 'Check your email and password, then try again.'
  }
  return 'We could not complete sign in. Please try again.'
}

export function AuthDialog({
  emailLinks,
  isLight,
  onClose,
  onContinueAsGuest,
  onRefreshGoogleConfig,
  onSubmit,
  onGoogleCredential,
}: AuthDialogProps) {
  const [mode, setMode] = useState<AuthMode>('login')
  const [sent, setSent] = useState(false)
  const [cooldown, setCooldown] = useState(0)
  const requestLink = emailLinks && mode !== 'login'
  const switchMode = (next: AuthMode) => {
    setMode(next)
    setPassword('')
    setError('')
    setSent(false)
    setCooldown(0)
  }
  useEffect(() => {
    if (!cooldown) return
    const timer = window.setTimeout(() => setCooldown((n) => n - 1), 1000)
    return () => window.clearTimeout(timer)
  }, [cooldown])
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [googleError, setGoogleError] = useState('')
  const [googleConfig, setGoogleConfig] = useState<{ clientId: string | null; nonce: string | null }>({ clientId: null, nonce: null })
  const googleContainerRef = useRef<HTMLDivElement>(null)
  const dialogRef = useRef<HTMLElement>(null)
  const emailRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null
    emailRef.current?.focus()
    return () => previouslyFocused?.focus()
  }, [])

  useEffect(() => {
    if (mode !== 'login') return
    let alive = true
    setGoogleConfig({ clientId: null, nonce: null })
    setGoogleError('')
    void onRefreshGoogleConfig()
      .then((auth) => {
        if (alive) setGoogleConfig({ clientId: auth.googleClientId, nonce: auth.googleNonce })
      })
      .catch(() => {
        if (alive) setGoogleError('Google sign in could not load. Use your email instead.')
      })
    return () => { alive = false }
  }, [mode, onRefreshGoogleConfig])

  useEffect(() => {
    if (mode !== 'login' || !googleConfig.clientId || !googleConfig.nonce || !googleContainerRef.current) return

    const clientId = googleConfig.clientId
    const nonce = googleConfig.nonce
    let alive = true
    const existing = document.querySelector<HTMLScriptElement>('script[src="https://accounts.google.com/gsi/client"]')
    const script = existing ?? document.createElement('script')
    const ownsScript = !existing
    let initialized = false
    setGoogleError('')

    const initializeGoogle = () => {
      const googleId = window.google?.accounts?.id
      const container = googleContainerRef.current
      if (!alive || !googleId || !container || initialized) return
      initialized = true
      googleId.initialize({
        client_id: clientId,
        nonce,
        auto_select: false,
        cancel_on_tap_outside: true,
        callback: (response) => {
          if (!alive || !response.credential) return
          setBusy(true)
          setError('')
          void onGoogleCredential(response.credential)
            .catch(async () => {
              setError('Google sign in could not be completed. Try again or use email.')
              try {
                const refreshed = await onRefreshGoogleConfig()
                setGoogleConfig({ clientId: refreshed.googleClientId, nonce: refreshed.googleNonce })
              } catch {
                setGoogleError('Google sign in could not refresh. Use your email instead.')
              }
            })
            .finally(() => setBusy(false))
        },
      })
      googleId.renderButton(container, {
        theme: isLight ? 'outline' : 'filled_black',
        size: 'large',
        shape: 'pill',
        text: 'continue_with',
        width: Math.min(360, Math.max(240, Math.floor(container.getBoundingClientRect().width))),
      })
    }

    if (window.google?.accounts?.id) {
      initializeGoogle()
    } else {
      script.async = true
      script.defer = true
      script.src = 'https://accounts.google.com/gsi/client'
      script.onload = initializeGoogle
      script.onerror = () => {
        if (alive) setGoogleError('Google sign in could not load. Use your email instead.')
      }
      if (ownsScript) document.head.append(script)
    }

    return () => {
      alive = false
      window.google?.accounts?.id?.cancel?.()
      if (ownsScript) script.remove()
      if (googleContainerRef.current) googleContainerRef.current.replaceChildren()
    }
  }, [googleConfig.clientId, googleConfig.nonce, isLight, mode, onGoogleCredential, onRefreshGoogleConfig])

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const cleanEmail = email.trim()
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setError('Enter a valid email address.')
      emailRef.current?.focus()
      return
    }
    if (busy || cooldown) return
    if (!requestLink && (password.length < 12 || password.length > 128)) {
      setError('Use a password between 12 and 128 characters.')
      return
    }

    setError('')
    setBusy(true)
    try {
      if (requestLink) {
        await api.requestEmailLink(cleanEmail, mode === 'forgot' ? 'reset' : 'verify')
        setSent(true)
        setCooldown(60)
      } else if (mode !== 'forgot') await onSubmit(mode, cleanEmail, password)
    } catch (submitError) {
      setError(errorMessage(submitError, mode))
    } finally {
      setBusy(false)
    }
  }

  const retryGoogle = async () => {
    setGoogleError('')
    setGoogleConfig({ clientId: null, nonce: null })
    try {
      const refreshed = await onRefreshGoogleConfig()
      setGoogleConfig({ clientId: refreshed.googleClientId, nonce: refreshed.googleNonce })
    } catch {
      setGoogleError('Google sign in could not load. Use your email instead.')
    }
  }

  const onDialogKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape' && !busy) {
      event.preventDefault()
      onClose()
      return
    }
    if (event.key !== 'Tab' || !dialogRef.current) return
    const focusable = [...dialogRef.current.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), [tabindex="0"]')]
      .filter((element) => element.getAttribute('aria-hidden') !== 'true')
    if (focusable.length === 0) return
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  return (
    <div
      className="auth-backdrop"
      role="presentation"
      onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose() }}
    >
      <section
        className="auth-dialog"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="auth-title"
        aria-describedby="auth-description"
        onKeyDown={onDialogKeyDown}
        data-testid="auth-dialog"
      >
        <button className="auth-close icon-button" type="button" aria-label="Close sign in" onClick={onClose} disabled={busy}>
          <span aria-hidden="true">×</span>
        </button>
        <div className="auth-brand-mark" aria-hidden="true">G</div>
        <p className="auth-eyebrow">GPT · independent chat</p>
        <h1 id="auth-title">{sent ? 'Check your email' : mode === 'forgot' ? 'Reset your password' : mode === 'login' ? 'Welcome back' : 'Create your account'}</h1>
        <p className="auth-description" id="auth-description">
          {mode === 'forgot' ? 'Enter the email you used for password sign-in.' : requestLink ? 'Verify your email to set a password and start saving chats.' : mode === 'login' ? 'Sign in to access your chats and settings across devices.' : 'Save your chats and preferences across devices.'}
        </p>

        <div className="auth-mode-switch" role="tablist" aria-label="Choose an account action">
          <button type="button" role="tab" disabled={busy} aria-selected={mode === 'login'} onClick={() => switchMode('login')} data-testid="auth-mode-login">Sign in</button>
          <button type="button" role="tab" disabled={busy} aria-selected={mode === 'register'} onClick={() => switchMode('register')} data-testid="auth-mode-register">Create account</button>
        </div>

        {mode === 'login' && googleConfig.clientId && googleConfig.nonce && (
          <div className="auth-google-area">
            <div ref={googleContainerRef} className="auth-google-button" aria-label="Continue with Google" data-testid="auth-google-button" />
            <p className="auth-google-hint">Google account? Use the button above, not this password field.</p>
            {googleError && <div className="auth-google-error" role="status"><span>{googleError}</span><button type="button" onClick={() => void retryGoogle()} disabled={busy}>Retry</button></div>}
            <div className="auth-divider"><span>or sign in with email</span></div>
          </div>
        )}
        {mode === 'login' && googleError && !(googleConfig.clientId && googleConfig.nonce) && (
          <div className="auth-google-error" role="status"><span>{googleError}</span><button type="button" onClick={() => void retryGoogle()} disabled={busy}>Retry</button></div>
        )}

        <form className="auth-form" onSubmit={(event) => void submit(event)} noValidate>
          <label htmlFor="auth-email">Email</label>
          <input
            ref={emailRef}
            id="auth-email"
            type="email"
            name="email"
            autoComplete="email"
            inputMode="email"
            maxLength={254}
            value={email}
            disabled={busy}
            onChange={(event) => { setEmail(event.target.value); setError(''); setSent(false); setCooldown(0) }}
            aria-invalid={Boolean(error)}
            required
            data-testid="auth-email"
          />
          {!requestLink && <><div className="auth-password-label">
            <label htmlFor="auth-password">Password</label>
            {mode === 'login' && <span>12+ characters</span>}
          </div>
          <input
            id="auth-password"
            type="password"
            name="password"
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            minLength={12}
            maxLength={128}
            value={password}
            onChange={(event) => { setPassword(event.target.value); setError('') }}
            aria-invalid={Boolean(error)}
            required
            data-testid="auth-password"
          />
          {mode === 'register' && <p className="auth-field-hint">Choose a unique password with at least 12 characters. Keep it private.</p>}
          {mode === 'login' && emailLinks && <button type="button" disabled={busy} className="auth-forgot" onClick={() => switchMode('forgot')}>Forgot password?</button>}
          </>}
          {sent && <p role="status" className="auth-notice">
            {mode === 'forgot' ? 'If a password account exists, a reset link is on its way.' : 'If this email is available, a verification link is on its way.'}
            {' '}Check your inbox and spam folder. Links expire in 15 minutes.
          </p>}
          {error && <p className="auth-error" role="alert" aria-live="polite" data-testid="auth-error">{error}</p>}
          <button className="auth-submit" type="submit" disabled={busy || cooldown > 0} data-testid="auth-submit">
            {busy ? 'Please wait…' : cooldown ? `Resend in ${cooldown}s` : sent ? 'Resend email' : requestLink ? (mode === 'forgot' ? 'Send reset link' : 'Send verification link') : mode === 'login' ? 'Sign in' : 'Create account'}
          </button>
        </form>

        <div className="auth-footer">
          <button className="auth-guest-link" type="button" onClick={onContinueAsGuest} disabled={busy} data-testid="auth-continue-guest">Continue as guest</button>
          <p>GPT Dream Chat is an independent service, not affiliated with OpenAI. Guest chats stay on this browser and are not merged at sign-in; account chats follow you across devices.</p>
          <nav className="auth-footer-links" aria-label="Legal and product information">
            <a href="/privacy.html" target="_blank" rel="noopener noreferrer">Privacy</a>
            <a href="/about.html" target="_blank" rel="noopener noreferrer">About</a>
          </nav>
        </div>
      </section>
    </div>
  )
}
