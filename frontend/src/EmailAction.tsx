import { useState, type FormEvent } from 'react'
import { api, ApiError, broadcastAuthChange } from './api'
import './auth.css'

export function EmailAction({ token, purpose }: { token: string; purpose: 'verify' | 'reset' }) {
  const signup = purpose === 'verify'
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(false)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const form = new FormData(event.currentTarget)
    const password = String(form.get('password'))
    if (password !== form.get('confirm')) {
      setError('Passwords do not match.')
      return
    }
    setBusy(true)
    setError('')
    try {
      await api.confirmEmailLink(token, purpose, password)
      setDone(true)
      if (!signup) broadcastAuthChange()
    } catch (e) {
      setError(e instanceof ApiError && (e.status === 400 || e.status === 422)
        ? 'This link has expired or was already used. Request a new email to continue.'
        : e instanceof ApiError && e.status === 429
          ? 'Too many attempts. Please wait before trying again.'
          : 'Unable to save your password. Try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="auth-backdrop">
      <section className="auth-dialog" aria-labelledby="action-title">
        <div className="auth-brand-mark" aria-hidden="true">G</div>
        <p className="auth-eyebrow">GPT Dream Chat</p>
        <h1 id="action-title">{done
          ? (signup ? 'Email verified' : 'Password updated')
          : (signup ? 'Verify your email' : 'Reset your password')}</h1>
        {done ? <p className="auth-description" role="status">
          {signup ? 'Your account is ready. Sign in with your new password.' : 'All devices have been signed out. Sign in again with your new password.'}
        </p> : <>
          <p className="auth-description">Choose a unique password with 12–128 characters.{!signup && ' This signs you out on all devices.'}</p>
          <form className="auth-form" onSubmit={submit}>
            <label htmlFor="new-password">New password</label>
            <input id="new-password" name="password" autoComplete="new-password" type="password" required minLength={12} maxLength={128} />
            <label className="auth-confirm-label" htmlFor="confirm-password">Confirm password</label>
            <input id="confirm-password" name="confirm" autoComplete="new-password" type="password" required minLength={12} maxLength={128} />
            {error && <p role="alert" className="auth-error">{error}</p>}
            <button type="submit" className="auth-submit" disabled={busy}>{busy ? 'Saving…' : signup ? 'Verify and create account' : 'Update password'}</button>
          </form>
        </>}
        <div className="auth-footer"><a className="auth-forgot" href="/#sign-in" onClick={(event) => {
          event.preventDefault()
          window.location.replace('/#sign-in')
          window.location.reload()
        }}>{done ? 'Sign in' : 'Back to sign in'}</a></div>
      </section>
    </main>
  )
}
