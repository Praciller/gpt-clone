import { expect, test, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'

test.use({ trace: 'off', screenshot: 'off' })

test('verify through SMTP, reset on mobile, revoke old sessions and retain the workspace', async ({ page, browser, request, baseURL }) => {
  test.setTimeout(60000)
  const mailpit = process.env.MAILPIT_URL
  if (!mailpit || !baseURL || ![mailpit, baseURL].every(url => new URL(url).hostname === '127.0.0.1')) {
    throw new Error('Email tests require the local mail sandbox')
  }
  page.setDefaultTimeout(8000)
  const email = `mail-${randomUUID()}@example.com`
  const password = randomUUID()
  const replacement = randomUUID()
  const device = await browser.newPage({ baseURL, viewport: { width: 390, height: 844 } })

  device.setDefaultTimeout(8000)
  async function readLink(purpose: string) {
    let link = ''
    await expect.poll(async () => {
      const list = await (await request.get(mailpit + '/api/v1/messages')).json()
      for (const entry of list.messages) {
        if (entry.To[0].Address !== email) continue
        const mail = await (await request.get(mailpit + '/api/v1/message/' + entry.ID)).json()
        const candidate = mail.Text.split(/\s+/).find((word: string) => word.startsWith(baseURL + '/account/email#' + purpose + '='))
        if (candidate) { link = candidate; return true }
      }
      return false
    }, { timeout: 12000 }).toBe(true)
    return link
  }
  async function submitPassword(value: string) {
    await device.getByLabel('New password', { exact: true }).fill(value)
    await device.getByLabel('Confirm password').fill(value)
    await device.locator('button[type=submit]').click()
  }
  async function signIn(target: Page, value: string) {
    await target.getByTestId('auth-email').fill(email)
    await target.getByTestId('auth-password').fill(value)
    await target.getByTestId('auth-submit').click()
  }
  try {
    // Compose replaces the API for Mailpit. Wait for Nginx to resolve the new container.
    await expect.poll(async () => {
      const response = await request.get('/api/auth')
      return response.status()
    }, { timeout: 20000, message: 'Mail sandbox API reachable through the web proxy' }).toBe(200)
    await page.goto('/')
    expect((await (await page.request.get('/api/auth')).json()).emailLinks).toBe(true)
    await page.getByTestId('sign-in-topbar').click()
    await page.getByTestId('auth-mode-register').click()
    await page.getByTestId('auth-email').fill(email)
    await page.getByRole('button', { name: 'Send verification link' }).click()
    await expect(page.getByText('Check your email')).toBeVisible()
    const verify = await readLink('verify')
    await device.goto(verify)
    await expect(device).toHaveURL('/')
    await submitPassword(password)
    await expect(device.getByRole('heading', { name: 'Email verified' })).toBeVisible()
    await device.getByRole('link', { name: 'Sign in' }).click()
    await signIn(device, password)
    await expect(device.getByTestId('sign-in-topbar')).toHaveCount(0)
    await page.getByTestId('auth-mode-login').click()
    await signIn(page, password)
    await expect(page.getByTestId('profile-menu-trigger')).toContainText(email)
    await page.getByTestId('composer-input').fill('Keep this conversation')
    await page.getByTestId('send-button').click()
    await expect(page.getByTestId('assistant-message')).toHaveText(/\S/)
    await expect(page.getByTestId('stop-button')).toBeHidden()
    const chat = page.url()
    const owner = (await (await page.request.get('/api/auth')).json()).user
    expect(owner.emailVerified).toBe(true)
    await device.goto('/account/email#reset=' + 'x'.repeat(43))
    await submitPassword(password)
    await expect(device.getByRole('alert')).toContainText('expired')
    const recovery = await browser.newPage({ baseURL, viewport: { width: 390, height: 844 } })
    await recovery.goto('/')
    await recovery.getByTestId('sign-in-topbar').click()
    await recovery.getByRole('button', { name: 'Forgot password?' }).click()
    await recovery.getByTestId('auth-email').fill(email)
    await recovery.getByRole('button', { name: 'Send reset link' }).click()
    await expect(recovery.getByText('Check your email')).toBeVisible()
    const link = await readLink('reset')
    await device.goto(link)
    await submitPassword(replacement)
    await expect(device.getByRole('heading', { name: 'Password updated' })).toBeVisible()
    for (const target of [page, device]) expect((await (await target.request.get('/api/auth')).json()).user).toBeNull()
    await device.goto(link)
    await submitPassword(password)
    await expect(device.getByRole('alert')).toContainText('already used')
    await recovery.getByTestId('auth-mode-login').click()
    await signIn(recovery, password)
    await expect(recovery.getByTestId('auth-error')).toBeVisible()
    await signIn(recovery, replacement)
    await expect(recovery.getByTestId('auth-dialog')).toHaveCount(0)
    expect((await (await recovery.request.get('/api/auth')).json()).user.id).toBe(owner.id)
    await recovery.goto(chat)
    await expect(recovery.getByTestId('user-message')).toContainText('Keep this conversation')
    await recovery.close()
  } finally {
    await device.close()
  }
})
