import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { bootstrapWorkspace } from './workspace'

test.use({ trace: 'off', screenshot: 'off' })

async function sendDemoMessage(page: import('@playwright/test').Page, prompt: string) {
  await page.getByTestId('composer-input').fill(prompt)
  await page.getByTestId('send-button').click()
  await expect(page.getByTestId('user-message').last()).toContainText(prompt)
  await expect(page.getByTestId('assistant-message').last()).toHaveText(/\S/, { timeout: 30_000 })
  await expect(page.getByTestId('stop-button')).toBeHidden({ timeout: 30_000 })
}

test('account history and settings follow sign-in across isolated contexts without merging guest data', async ({ browser }) => {
  test.setTimeout(180_000)
  const contextA = await browser.newContext()
  const contextB = await browser.newContext()
  const pageA = await contextA.newPage()
  const pageB = await contextB.newPage()
  const email = `gpt-auth-${randomUUID()}@example.com`
  const password = `GPT-test-${randomUUID()}-Account-pass`
  const guestPromptA = 'Synthetic browser A guest conversation.'
  const guestPromptB = 'Synthetic browser B guest conversation.'
  const accountPrompt = 'Synthetic signed-in account conversation.'
  let guestConversationA: string | undefined
  let guestConversationB: string | undefined
  let accountConversation: string | undefined
  let accountHeaders: Record<string, string> | undefined
  let sharedTab: import('@playwright/test').Page | undefined

  try {
    const initialWorkspace = await bootstrapWorkspace(pageA.request)
    if (initialWorkspace.session.mode !== 'demo') {
      throw new Error('The cross-device account flow test only runs in demo mode.')
    }

    await pageA.goto('/')
    await expect(pageA.getByTestId('composer-input')).toBeVisible()
    await sendDemoMessage(pageA, guestPromptA)
    guestConversationA = decodeURIComponent(new URL(pageA.url()).pathname.split('/').at(-1)!)

    sharedTab = await contextA.newPage()
    await sharedTab.goto('/')
    await expect(sharedTab.getByTestId('composer-input')).toBeVisible()
    const tabDraft = 'This unsent synthetic draft must not cross accounts.'
    await sharedTab.getByTestId('composer-input').fill(tabDraft)

    await pageB.goto('/')
    await expect(pageB.getByTestId('composer-input')).toBeVisible()
    await sendDemoMessage(pageB, guestPromptB)
    guestConversationB = decodeURIComponent(new URL(pageB.url()).pathname.split('/').at(-1)!)
    await pageB.evaluate(() => {
      localStorage.setItem('luma-theme', 'dark')
      localStorage.setItem('luma-model', 'GPT Demo')
      localStorage.setItem('luma-voice-input-enabled', 'true')
      localStorage.setItem('luma-voice-read-aloud', 'false')
      localStorage.setItem('luma-voice-name', 'Guest-only synthetic voice')
      localStorage.setItem('luma-voice-rate', '0.9')
    })
    await pageB.reload()
    await expect(pageB.getByTestId('composer-input')).toBeVisible()

    await pageA.getByTestId('sign-in-topbar').click()
    await pageA.getByTestId('auth-mode-register').click()
    await pageA.getByTestId('auth-email').fill(email)
    await pageA.getByTestId('auth-password').fill(password)
    const accountReload = pageA.waitForEvent('load')
    await pageA.getByTestId('auth-submit').click()
    await accountReload
    await expect(pageA.locator('.profile-copy').first()).toContainText(email)
    await expect(pageA.getByTestId('conversation-item')).toHaveCount(0)

    await expect(sharedTab.locator('.profile-copy').first()).toContainText(email, { timeout: 15_000 })
    await expect(sharedTab.getByTestId('composer-input')).toHaveValue('')
    const accountBootstrap = await bootstrapWorkspace(pageA.request)
    expect(accountBootstrap.user?.email).toBe(email)
    accountHeaders = accountBootstrap.headers
    const initialAccountHistory = await pageA.request.get('/api/conversations', { headers: accountHeaders })
    expect(initialAccountHistory.ok()).toBeTruthy()
    expect((await initialAccountHistory.json()).conversations).toHaveLength(0)

    await sendDemoMessage(pageA, accountPrompt)
    accountConversation = decodeURIComponent(new URL(pageA.url()).pathname.split('/').at(-1)!)
    await expect(pageA.getByTestId('user-message').last()).toContainText(accountPrompt)

    await pageA.getByTestId('profile-menu-trigger').click()
    await pageA.getByRole('menuitem', { name: 'Personalization' }).click()
    await pageA.getByTestId('profile-nickname').fill('Account Juniper')
    await pageA.getByTestId('settings-save-profile').click()
    await expect(pageA.getByRole('status')).toContainText('Personalization saved.')
    await pageA.getByTestId('settings-nav-appearance').click()
    await pageA.getByTestId('settings-theme-light').click()
    await expect(pageA.getByTestId('settings-theme-light')).toHaveAttribute('aria-checked', 'true')
    await pageA.getByTestId('settings-nav-voice').click()
    await pageA.getByTestId('settings-voice-input').click()
    const readAloud = pageA.getByTestId('settings-voice-read-aloud')
    await readAloud.click()
    await expect(readAloud).toHaveAttribute('aria-checked', 'true')
    const rate = pageA.getByTestId('settings-voice-rate')
    await expect(rate).toBeEnabled()
    await rate.press('ArrowRight')
    await expect(rate).toHaveValue('1.05')
    await expect.poll(async () => {
      const response = await pageA.request.get('/api/preferences', { headers: accountHeaders })
      return (await response.json()).voiceRate
    }).toBe(1.05)
    await pageA.getByTestId('settings-nav-account').click()
    await expect(pageA.getByTestId('settings-model-select')).toHaveValue('GPT Demo')
    await pageA.getByTestId('settings-back').click()

    const accountProfile = await pageA.request.get('/api/profile', { headers: accountHeaders })
    expect(await accountProfile.json()).toMatchObject({ nickname: 'Account Juniper' })
    const accountConversationResponse = await pageA.request.get(`/api/conversations/${encodeURIComponent(accountConversation)}`, { headers: accountHeaders })
    expect((await accountConversationResponse.json()).messages).toHaveLength(2)
    const accountPreferencesResponse = await pageA.request.get('/api/preferences', { headers: accountHeaders })
    expect(await accountPreferencesResponse.json()).toMatchObject({
      theme: 'light',
      model: '',
      voiceInputEnabled: false,
      readAloudEnabled: true,
      voiceRate: 1.05,
    })

    await pageB.getByTestId('sign-in-topbar').click()
    await pageB.getByTestId('auth-email').fill(email)
    await pageB.getByTestId('auth-password').fill(password)
    const loginReload = pageB.waitForEvent('load')
    await pageB.getByTestId('auth-submit').click()
    await loginReload
    await expect(pageB.locator('.profile-copy').first()).toContainText(email)
    await expect(pageB.getByTestId('conversation-item').first()).toBeVisible()
    expect(await pageB.evaluate(() => document.documentElement.dataset.theme)).toBe('light')
    expect(await pageB.evaluate(() => ({
      theme: localStorage.getItem('luma-theme'),
      model: localStorage.getItem('luma-model'),
      voiceInput: localStorage.getItem('luma-voice-input-enabled'),
      readAloud: localStorage.getItem('luma-voice-read-aloud'),
      voiceName: localStorage.getItem('luma-voice-name'),
      voiceRate: localStorage.getItem('luma-voice-rate'),
    }))).toEqual({
      theme: 'dark',
      model: 'GPT Demo',
      voiceInput: 'true',
      readAloud: 'false',
      voiceName: 'Guest-only synthetic voice',
      voiceRate: '0.9',
    })

    const accountBootstrapB = await bootstrapWorkspace(pageB.request)
    expect(accountBootstrapB.user?.id).toBe(accountBootstrap.user?.id)
    const accountHeadersB = accountBootstrapB.headers
    const remoteHistory = await pageB.request.get('/api/conversations', { headers: accountHeadersB })
    const remoteConversations = (await remoteHistory.json()).conversations as Array<{ id: string }>
    expect(remoteConversations.some((conversation) => conversation.id === accountConversation)).toBe(true)
    expect(remoteConversations.some((conversation) => conversation.id === guestConversationB)).toBe(false)
    const remoteProfile = await pageB.request.get('/api/profile', { headers: accountHeadersB })
    expect(await remoteProfile.json()).toMatchObject({ nickname: 'Account Juniper' })
    const remotePreferences = await pageB.request.get('/api/preferences', { headers: accountHeadersB })
    expect(await remotePreferences.json()).toMatchObject({ theme: 'light', model: '', voiceInputEnabled: false, readAloudEnabled: true, voiceRate: 1.05 })

    await pageB.getByTestId('profile-menu-trigger').click()
    await pageB.getByRole('menuitem', { name: 'Profile' }).click()
    await expect(pageB.getByTestId('settings-model-select')).toHaveValue('GPT Demo')
    await pageB.getByTestId('settings-back').click()

    await pageB.getByTestId('profile-menu-trigger').click()
    await pageB.getByRole('menuitem', { name: 'Sign out' }).click()
    await expect(pageB.getByTestId('sign-in-topbar')).toBeVisible()
    await expect(pageB.locator('.profile-copy').first()).toContainText('Guest')
    expect(await pageB.evaluate(() => document.documentElement.dataset.theme)).toBe('dark')
    const guestWorkspaceB = await bootstrapWorkspace(pageB.request)
    expect(guestWorkspaceB.user).toBeNull()
    const guestHistoryResponse = await pageB.request.get('/api/conversations', { headers: guestWorkspaceB.headers })
    const guestConversations = (await guestHistoryResponse.json()).conversations as Array<{ id: string }>
    expect(guestConversations.some((conversation) => conversation.id === guestConversationB)).toBe(true)
    expect(guestConversations.some((conversation) => conversation.id === accountConversation)).toBe(false)

    await pageB.getByTestId('profile-menu-trigger').click()
    await pageB.getByRole('menuitem', { name: 'Voice' }).click()
    await expect(pageB.getByTestId('settings-voice-input')).toHaveAttribute('aria-checked', 'true')
    await expect(pageB.getByTestId('settings-voice-read-aloud')).toHaveAttribute('aria-checked', 'false')
  } finally {
    if (accountConversation && accountHeaders) {
      await pageA.request.delete(`/api/conversations/${encodeURIComponent(accountConversation)}`, { headers: accountHeaders }).catch(() => {})
    }
    const currentAuth = await pageA.request.get('/api/auth').catch(() => null)
    if (currentAuth?.ok() && (await currentAuth.json()).user) {
      await pageA.request.post('/api/auth/logout', { data: {} }).catch(() => {})
    }
    const guestWorkspaceA = await bootstrapWorkspace(pageA.request).catch(() => null)
    if (guestConversationA && guestWorkspaceA) {
      await pageA.request.delete(`/api/conversations/${encodeURIComponent(guestConversationA)}`, { headers: guestWorkspaceA.headers }).catch(() => {})
    }
    const authB = await pageB.request.get('/api/auth').catch(() => null)
    if (authB?.ok() && (await authB.json()).user) {
      await pageB.request.post('/api/auth/logout', { data: {} }).catch(() => {})
    }
    const guestWorkspaceB = await bootstrapWorkspace(pageB.request).catch(() => null)
    if (guestConversationB && guestWorkspaceB) {
      await pageB.request.delete(`/api/conversations/${encodeURIComponent(guestConversationB)}`, { headers: guestWorkspaceB.headers }).catch(() => {})
    }
    await contextA.close()
    await contextB.close()
  }
})
