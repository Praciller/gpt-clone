import { expect, test, type Page } from '@playwright/test'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'

type LimitMode = 'none' | 'model' | 'global' | 'payload'

async function installMockApi(page: Page, options: {
  geminiModel?: string
  openRouter?: Record<string, { image: boolean }>
  limit?: LimitMode
  delayedStream?: boolean
  createDelayMs?: number
  limitDelayMs?: number
  stopDelayMs?: number
  sessionDelayMs?: number
  sseModelLimit?: boolean
  hangAfterTerminal?: boolean
  seedConversations?: boolean
  googleConfigured?: boolean
  authUser?: { id: string; email: string; provider: 'email' | 'google' }
} = {}) {
  await page.addInitScript(({ geminiModel, openRouter, limit, delayedStream, createDelayMs, limitDelayMs, stopDelayMs, sessionDelayMs, sseModelLimit, hangAfterTerminal, seedConversations, googleConfigured, authUser }) => {
    const config = {
      mode: 'live',
      liveVoice: Boolean(geminiModel),
      model: 'Qwen3-1.7B',
      models: ['Qwen3-1.7B', 'Qwen3-0.6B', ...Object.keys(openRouter ?? {}), ...(geminiModel ? [geminiModel] : [])],
      geminiModel,
      openRouter,
      limit,
      delayedStream,
      createDelayMs,
      limitDelayMs,
      stopDelayMs,
      sessionDelayMs,
      sseModelLimit,
      hangAfterTerminal,
    }
    const state: {
      turnRequests: Array<Record<string, unknown>>
      conversations: Array<{ id: string; title: string; updatedAt: string; pinned: boolean; archived: boolean; projectId: string | null; temporary: boolean }>
      temporaryConversations: Array<{ id: string; title: string; updatedAt: string; pinned: boolean; archived: boolean; projectId: string | null; temporary: boolean }>
      projects: Array<{ id: string; name: string }>
      profile: { displayName: string; nickname: string; customInstructions: string }
      messages: Array<Record<string, unknown>>
      currentId: string | null
      assistantCount: number
      prematureRequests: number
      stopCompleted: boolean
      workspaceHeaderFailures: number
    } = {
      turnRequests: [],
      conversations: [],
      temporaryConversations: [],
      projects: [],
      profile: { displayName: '', nickname: '', customInstructions: '' },
      messages: [],
      currentId: null,
      assistantCount: 0,
      prematureRequests: 0,
      stopCompleted: false,
      workspaceHeaderFailures: 0,
    }
    let sessionReady = false
    let authReady = false
    let storedUser: null | { id: string; email: string; provider: 'email' | 'google' } = null
    try { storedUser = JSON.parse(localStorage.getItem('luma-auth-test-user') ?? 'null') } catch { storedUser = null }
    if (!storedUser && authUser) storedUser = authUser
    const auth = { user: storedUser, googleClientId: googleConfigured ? 'synthetic-client-id.apps.googleusercontent.com' : null, googleNonce: googleConfigured ? 'synthetic-auth-nonce' : null }
    let preferences = { theme: 'dark' as 'dark' | 'light' | 'system', model: config.model, voiceInputEnabled: true, readAloudEnabled: false, voiceName: '', voiceRate: 1 }
    if (seedConversations) {
      const updatedAt = new Date().toISOString()
      state.conversations = [
        { id: 'existing-a', title: 'Chat A', updatedAt, pinned: false, archived: false, projectId: null, temporary: false },
        { id: 'existing-b', title: 'Chat B', updatedAt, pinned: false, archived: false, projectId: null, temporary: false },
      ]
    }
    Object.defineProperty(window, '__lumaMock', { value: state, configurable: false })
    const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    })
    const nativeFetch = window.fetch.bind(window)
    const wait = (milliseconds: number) => new Promise<void>((resolve) => window.setTimeout(resolve, milliseconds))

    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const url = new URL(rawUrl, window.location.origin)
      if (!url.pathname.startsWith('/api/')) return nativeFetch(input, init)

      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.pathname === '/api/session' && method === 'GET') {
        if (sessionDelayMs) await wait(sessionDelayMs)
        sessionReady = true
        return jsonResponse(config)
      }
      if (url.pathname === '/api/auth' && method === 'GET') {
        if (!sessionReady) state.prematureRequests += 1
        authReady = true
        return jsonResponse(auth)
      }
      if (url.pathname.startsWith('/api/auth/') && method === 'POST') {
        if (!sessionReady || !authReady) state.prematureRequests += 1
        const requestCount = Number(localStorage.getItem('luma-auth-test-count') ?? '0') + 1
        localStorage.setItem('luma-auth-test-count', String(requestCount))
        if (url.pathname.endsWith('/logout')) {
          auth.user = null
          localStorage.removeItem('luma-auth-test-user')
        }
        else {
          const body = JSON.parse(String(init?.body ?? '{}')) as { email?: string }
          if (url.pathname.endsWith('/login') && body.email === 'missing@example.test') return jsonResponse({ detail: 'Account not found.' }, 401)
          auth.user = { id: url.pathname.endsWith('/google') ? 'synthetic-google-user' : 'synthetic-user', email: body.email ?? 'mock-google@example.test', provider: url.pathname.endsWith('/google') ? 'google' : 'email' }
          localStorage.setItem('luma-auth-test-user', JSON.stringify(auth.user))
        }
        return new Response(null, { status: 204 })
      }
      if (url.pathname !== '/api/session' && !sessionReady) {
        state.prematureRequests += 1
        return jsonResponse({ detail: 'Session cookie has not been initialized.' }, 401)
      }
      if (!url.pathname.startsWith('/api/auth') && !(url.pathname === '/api/session' && method === 'GET')) {
        const workspace = new Headers(init?.headers).get('X-Workspace')
        const expectedWorkspace = auth.user?.id ?? 'guest'
        if (!authReady || workspace !== expectedWorkspace) {
          state.workspaceHeaderFailures += 1
          return jsonResponse({ detail: 'Workspace changed. Reload to continue.' }, 409)
        }
      }
      if (url.pathname === '/api/preferences' && method === 'GET') return jsonResponse(preferences)
      if (url.pathname === '/api/preferences' && method === 'PATCH') {
        preferences = { ...preferences, ...JSON.parse(String(init?.body ?? '{}')) as Partial<typeof preferences> }
        return jsonResponse(preferences)
      }
      if (url.pathname === '/api/profile' && method === 'GET') return jsonResponse(state.profile)
      if (url.pathname === '/api/profile' && method === 'PATCH') {
        state.profile = { ...state.profile, ...JSON.parse(String(init?.body ?? '{}')) as Partial<typeof state.profile> }
        return jsonResponse(state.profile)
      }
      if (url.pathname === '/api/usage' && method === 'GET') return jsonResponse({ resetAt: new Date(Date.now() + 86_400_000).toISOString(), models: [] })
      if (url.pathname === '/api/projects' && method === 'GET') return jsonResponse({ projects: state.projects })
      if (url.pathname === '/api/projects' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { name: string }
        const project = { id: `project-${state.projects.length + 1}`, name: body.name }
        state.projects.push(project)
        return jsonResponse(project)
      }
      const projectDetail = /^\/api\/projects\/([^/]+)$/.exec(url.pathname)
      if (projectDetail && method === 'PATCH') {
        const project = state.projects.find((item) => item.id === decodeURIComponent(projectDetail[1]))
        if (!project) return jsonResponse({ detail: 'Project not found.' }, 404)
        project.name = (JSON.parse(String(init?.body ?? '{}')) as { name: string }).name
        return jsonResponse(project)
      }
      if (projectDetail && method === 'DELETE') {
        state.projects = state.projects.filter((item) => item.id !== decodeURIComponent(projectDetail[1]))
        state.conversations = state.conversations.map((item) => item.projectId === decodeURIComponent(projectDetail[1]) ? { ...item, projectId: null } : item)
        return new Response(null, { status: 204 })
      }
      if (url.pathname === '/api/conversations' && method === 'GET') {
        const query = (url.searchParams.get('q') ?? '').toLowerCase()
        const archived = url.searchParams.get('archived') === 'true'
        return jsonResponse({ conversations: state.conversations.filter((item) => item.archived === archived && item.title.toLowerCase().includes(query)) })
      }
      if (url.pathname === '/api/conversations' && method === 'POST') {
        if (createDelayMs) await wait(createDelayMs)
        const body = JSON.parse(String(init?.body ?? '{}')) as { temporary?: boolean; projectId?: string }
        const list = body.temporary ? state.temporaryConversations : state.conversations
        const id = `conversation-${state.conversations.length + state.temporaryConversations.length + 1}`
        const conversation = { id, title: 'New conversation', updatedAt: new Date().toISOString(), pinned: false, archived: false, projectId: body.temporary ? null : body.projectId ?? null, temporary: Boolean(body.temporary) }
        state.currentId = id
        list.unshift(conversation)
        return jsonResponse(conversation)
      }

      const detail = /^\/api\/conversations\/([^/]+)$/.exec(url.pathname)
      if (detail && method === 'GET') {
        const conversation = [...state.conversations, ...state.temporaryConversations].find((item) => item.id === decodeURIComponent(detail[1]))
        if (!conversation) return jsonResponse({ detail: 'Conversation not found.' }, 404)
        return jsonResponse({ ...conversation, messages: state.messages })
      }
      if (detail && method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { title?: string; pinned?: boolean; archived?: boolean; projectId?: string | null }
        const conversation = state.conversations.find((item) => item.id === decodeURIComponent(detail[1]))
        if (!conversation) return jsonResponse({ detail: 'Conversation not found.' }, 404)
        Object.assign(conversation, body)
        if (body.archived) conversation.pinned = false
        return jsonResponse(conversation)
      }
      if (detail && method === 'DELETE') {
        state.conversations = state.conversations.filter((item) => item.id !== decodeURIComponent(detail[1]))
        state.temporaryConversations = state.temporaryConversations.filter((item) => item.id !== decodeURIComponent(detail[1]))
        return new Response(null, { status: 204 })
      }
      if (url.pathname.endsWith('/stop') && method === 'POST') {
        if (stopDelayMs) await wait(stopDelayMs)
        const latestAssistant = [...state.messages].reverse().find((message) => message.role === 'assistant')
        if (latestAssistant?.status === 'streaming') latestAssistant.status = 'stopped'
        state.stopCompleted = true
        return new Response(null, { status: 204 })
      }
      if (url.pathname.endsWith('/turns') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        state.turnRequests.push(body)
        const limitAlreadyUsed = state.turnRequests.length > 1
        if ((config.limit === 'model' && !limitAlreadyUsed) || config.limit === 'global' || config.limit === 'payload') {
          if (limitDelayMs) await wait(limitDelayMs)
          const model = typeof body.model === 'string' ? body.model : config.model
          const isGlobal = config.limit === 'global'
          const isPayload = config.limit === 'payload'
          return jsonResponse({
            detail: isPayload ? 'This message exceeds the 3,500-character or context limit.' : isGlobal ? 'The service is temporarily at capacity.' : `${model} has reached its short-term request limit.`,
            ...(isPayload ? {} : { scope: isGlobal ? 'global' : 'model', retryAfterSeconds: 24, model }),
          }, isPayload ? 413 : isGlobal ? 503 : 429)
        }

        const now = new Date().toISOString()
        if (body.regenerate !== true) {
          state.messages.push({
            id: `user-${state.turnRequests.length}`,
            role: 'user',
            content: String(body.content ?? ''),
            status: 'completed',
            createdAt: now,
          })
        }
        const assistantId = `assistant-${++state.assistantCount}`
        const assistant = { id: assistantId, role: 'assistant', content: '', status: 'streaming', createdAt: now }
        const existingIndex = body.regenerate === true
          ? [...state.messages].map((item) => item.role).lastIndexOf('assistant')
          : -1
        if (existingIndex >= 0) state.messages[existingIndex] = assistant
        else state.messages.push(assistant)

        const encoder = new TextEncoder()
        const emit = (controller: ReadableStreamDefaultController<Uint8Array>, event: unknown) => {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
        }
        let cancelled = false
        const abort = () => { cancelled = true }
        init?.signal?.addEventListener('abort', abort, { once: true })
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            void (async () => {
              emit(controller, { type: 'accepted', messageId: assistantId, model: body.model })
              if (sseModelLimit) {
                assistant.status = 'failed'
                emit(controller, { type: 'failed', detail: 'The selected model is temporarily limited.', scope: 'model', retryAfterSeconds: 24, model: body.model })
                if (!hangAfterTerminal) controller.close()
                return
              }
              if (delayedStream) await wait(260)
              if (cancelled) return
              assistant.content = 'A useful answer'
              emit(controller, { type: 'delta', text: 'A useful answer', model: body.model })
              if (delayedStream) await wait(900)
              if (cancelled) return
              assistant.content += ' with one more detail.'
              emit(controller, { type: 'delta', text: ' with one more detail.', model: body.model })
              assistant.status = 'completed'
              emit(controller, { type: 'completed', model: body.model })
              if (!cancelled) controller.close()
            })().catch(() => { cancelled = true })
          },
          cancel() { cancelled = true },
        })
        return new Response(stream, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })
      }

      return jsonResponse({ detail: 'Unmocked API route.' }, 404)
    }
  }, {
    geminiModel: options.geminiModel,
    openRouter: options.openRouter,
    limit: options.limit ?? 'none',
    delayedStream: options.delayedStream ?? false,
    createDelayMs: options.createDelayMs ?? 0,
    limitDelayMs: options.limitDelayMs ?? 0,
    stopDelayMs: options.stopDelayMs ?? 0,
    sessionDelayMs: options.sessionDelayMs ?? 0,
    sseModelLimit: options.sseModelLimit ?? false,
    hangAfterTerminal: options.hangAfterTerminal ?? false,
    seedConversations: options.seedConversations ?? false,
    googleConfigured: options.googleConfigured ?? false,
    authUser: options.authUser ?? null,
  })
}

async function mockPage(page: Page, options: Parameters<typeof installMockApi>[1] = {}) {
  await installMockApi(page, options)
  await page.goto('/')
  await expect(page.getByTestId('new-chat')).toBeVisible()
  await expect(page.getByTestId('composer-input')).toBeVisible()
}

async function turnRequests(page: Page) {
  return page.evaluate(() => (window as unknown as {
    __lumaMock: { turnRequests: Array<Record<string, unknown>> }
  }).__lumaMock.turnRequests)
}

test('desktop and mobile home screens remain usable at both viewport sizes', async ({ page }) => {
  await mockPage(page)
  await page.setViewportSize({ width: 1472, height: 750 })
  await expect(page).toHaveTitle('GPT — independent AI chat')
  await expect(page.getByRole('button', { name: 'GPT home' })).toContainText('GPT')
  await expect(page.getByTestId('sign-in-topbar')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Hey, there. Ready to dive in?' })).toBeVisible()
  await expect(page.getByTestId('model-selector')).toContainText('Qwen3-1.7B')
  await expect(page.getByTestId('composer-input')).toBeVisible()
  await expect(page.getByRole('button', { name: /Explain a complex idea simply/ })).toBeVisible()
  await expect(page.getByRole('button', { name: /ช่วยวางแผนเที่ยวกรุงเทพฯ แบบสบาย ๆ/ })).toBeVisible()
  await expect(page.locator('.suggestion-card')).toHaveCount(3)
  const desktopSidebar = await page.locator('.sidebar').boundingBox()
  expect(desktopSidebar?.width).toBe(280)

  const screenshotDirectory = resolve(process.cwd(), '../docs/screenshots')
  if (process.env.UPDATE_SCREENSHOTS === '1') {
    await mkdir(screenshotDirectory, { recursive: true })
    await page.screenshot({ path: resolve(screenshotDirectory, 'gpt-desktop.png'), fullPage: true })
    await page.getByTestId('profile-menu-trigger').click()
    await expect(page.getByTestId('profile-menu')).toBeVisible()
    await page.screenshot({ path: resolve(screenshotDirectory, 'gpt-profile.png'), fullPage: true })
    await page.getByTestId('profile-menu-trigger').click()
  }

  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(280)
  await expect(page.getByRole('heading', { name: 'Hey, there. Ready to dive in?' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  if (process.env.UPDATE_SCREENSHOTS === '1') {
    await page.screenshot({ path: resolve(screenshotDirectory, 'gpt-mobile.png'), fullPage: true })
  }
  await page.getByRole('button', { name: 'Open conversations' }).click()
  await expect(page.getByTestId('new-chat')).toBeVisible()
})

test('sign-in form validates locally, supports guest continuation, and completes an email account flow', async ({ page }) => {
  let googleScriptRequests = 0
  await page.route('https://accounts.google.com/gsi/client', async (route) => {
    googleScriptRequests += 1
    await route.fulfill({ contentType: 'application/javascript', body: '' })
  })
  await mockPage(page)

  await page.getByTestId('sign-in-topbar').click()
  await expect(page.getByTestId('auth-dialog')).toBeVisible()
  expect(googleScriptRequests).toBe(0)
  await page.getByTestId('auth-continue-guest').click()
  await expect(page.getByTestId('auth-dialog')).toHaveCount(0)
  await expect(page.locator('.profile-copy').first()).toContainText('Guest')

  await page.getByTestId('sign-in-topbar').click()
  await expect(page.getByTestId('auth-dialog')).toBeVisible()
  if (process.env.UPDATE_SCREENSHOTS === '1') {
    const screenshotDirectory = resolve(process.cwd(), '../docs/screenshots')
    await mkdir(screenshotDirectory, { recursive: true })
    await page.screenshot({ path: resolve(screenshotDirectory, 'gpt-sign-in.png'), fullPage: true })
  }

  await page.getByTestId('auth-email').fill('missing@example.test')
  await page.getByTestId('auth-password').fill('A-long-synthetic-passphrase')
  await page.getByTestId('auth-submit').click()
  await expect(page.getByTestId('auth-error')).toContainText('was not recognized')

  await page.getByTestId('auth-mode-register').click()
  await page.getByTestId('auth-email').fill('sample-user@example.test')
  await page.getByTestId('auth-password').fill('short')
  await page.getByTestId('auth-submit').click()
  await expect(page.getByTestId('auth-error')).toContainText('between 12 and 128 characters')
  await expect.poll(() => page.evaluate(() => localStorage.getItem('luma-auth-test-count'))).toBe('1')

  await page.getByTestId('auth-password').fill('Synthetic-passphrase-124')
  const reloaded = page.waitForEvent('load')
  await page.getByTestId('auth-submit').click()
  await reloaded
  await expect(page.getByTestId('sign-in-topbar')).toHaveCount(0)
  await expect(page.locator('.profile-copy').first()).toContainText('sample-user@example.test')
  await expect(page.getByTestId('profile-sign-out')).toHaveCount(0)
  expect(googleScriptRequests).toBe(0)
})

test('Google Identity Services loads only for sign-in and receives the fresh nonce', async ({ page }) => {
  let googleScriptRequests = 0
  await page.route('https://accounts.google.com/gsi/client', async (route) => {
    googleScriptRequests += 1
    await route.fulfill({
      contentType: 'application/javascript',
      body: `
        window.google = { accounts: { id: {
          initialize(options) { window.__gptGsiOptions = options; },
          renderButton(target) {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = 'Continue with Google';
            button.addEventListener('click', () => window.__gptGsiOptions.callback({ credential: 'synthetic-google-credential' }));
            target.append(button);
          },
          cancel() {}
        } } };
      `,
    })
  })
  await installMockApi(page, { googleConfigured: true })
  await page.goto('/')
  expect(googleScriptRequests).toBe(0)

  await page.setViewportSize({ width: 320, height: 568 })
  await page.getByTestId('sign-in-topbar').click()
  const googleButton = page.getByRole('button', { name: 'Continue with Google' })
  await expect(googleButton).toBeVisible()
  await expect.poll(() => googleScriptRequests).toBe(1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await page.getByTestId('auth-submit').scrollIntoViewIfNeeded()
  await expect(page.getByTestId('auth-submit')).toBeInViewport()
  await page.locator('.auth-backdrop').evaluate((element) => element.scrollTo({ top: 0 }))
  await expect(page.getByRole('button', { name: 'Close sign in' })).toBeInViewport()
  const nonce = await page.evaluate(() => (window as Window & { __gptGsiOptions?: { nonce?: string } }).__gptGsiOptions?.nonce)
  expect(nonce).toBe('synthetic-auth-nonce')

  const reloaded = page.waitForEvent('load')
  await googleButton.click()
  await reloaded
  await expect(page.getByTestId('sign-in-topbar')).toHaveCount(0)
  await expect(page.locator('.profile-copy').first()).toContainText('mock-google@example.test')
  expect(googleScriptRequests).toBe(1)
})

test('the model picker and theme setting persist their choices locally', async ({ page }) => {
  await mockPage(page)
  await page.getByTestId('model-selector').click()
  await expect(page.getByRole('radiogroup', { name: 'Available models' })).toBeVisible()
  await page.getByRole('radio', { name: /Qwen3-0.6B/ }).click()
  await expect(page.getByTestId('model-selector')).toContainText('Qwen3-0.6B')
  expect(await page.evaluate(() => localStorage.getItem('luma-model'))).toBe('Qwen3-0.6B')

  await page.getByTestId('profile-menu-trigger').click()
  await page.getByRole('menuitem', { name: 'Appearance' }).click()
  await page.getByTestId('settings-nav-appearance').click()
  await page.getByTestId('settings-theme-light').click()
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('light')
  await expect.poll(() => page.evaluate(() => localStorage.getItem('luma-theme'))).toBe('light')

  await page.reload()
  await expect(page.getByTestId('model-selector')).toContainText('Qwen3-0.6B')
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('light')
})

test('a model limit preserves the draft and only switches after an explicit choice', async ({ page }) => {
  await mockPage(page, { limit: 'model' })
  const prompt = 'ช่วยอธิบายเรื่องการเก็บข้อมูลอย่างปลอดภัย'
  await page.getByTestId('composer-input').fill(prompt)
  await page.getByTestId('send-button').click()

  const limitAlert = page.getByTestId('turn-limit-error')
  await expect(limitAlert).toBeVisible()
  await expect(limitAlert).toContainText('Qwen3-1.7B')
  await expect(limitAlert).toContainText('24 seconds')
  await expect(page.getByTestId('composer-input')).toHaveValue(prompt)
  expect(await turnRequests(page)).toHaveLength(1)

  await page.getByTestId('switch-model').click()
  await expect(page.getByTestId('composer-input')).toHaveValue(prompt)
  await expect(page.getByTestId('model-selector')).toContainText('Qwen3-0.6B')
  expect(await turnRequests(page)).toHaveLength(1)

  await page.getByTestId('send-button').click()
  await expect(page.getByTestId('assistant-message').last()).toContainText('A useful answer')
  const requests = await turnRequests(page)
  expect(requests).toHaveLength(2)
  expect(requests[0].model).toBe('Qwen3-1.7B')
  expect(requests[1].model).toBe('Qwen3-0.6B')
  expect(requests[1].content).toBe(prompt)
})

test('a global service limit keeps the draft and does not offer a model switch or retry', async ({ page }) => {
  await mockPage(page, { limit: 'global' })
  const prompt = 'Plan an easy afternoon.'
  await page.getByTestId('composer-input').fill(prompt)
  await page.getByTestId('send-button').click()

  const limitAlert = page.getByTestId('turn-limit-error')
  await expect(limitAlert).toBeVisible()
  await expect(limitAlert).toContainText('affects every model')
  await expect(limitAlert).toContainText('24 seconds')
  await expect(page.getByTestId('composer-input')).toHaveValue(prompt)
  await expect(page.getByTestId('switch-model')).toHaveCount(0)
  expect(await turnRequests(page)).toHaveLength(1)
})

test('a 413 response restores the draft and oversized text attachments explain the limit', async ({ page }) => {
  await mockPage(page, { limit: 'payload' })
  const prompt = 'Summarize this long report.'
  await page.getByTestId('composer-input').fill(prompt)
  await page.getByTestId('send-button').click()
  const limitAlert = page.getByTestId('turn-limit-error')
  await expect(limitAlert).toContainText('This message is too long')
  await expect(limitAlert).toContainText('3,500-character')
  await expect(page.getByTestId('composer-input')).toHaveValue(prompt)

  await page.locator('input[type="file"]').setInputFiles({
    name: 'long-report.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('x'.repeat(3_600)),
  })
  await expect(page.getByRole('status')).toContainText('3,500-byte live input limit')
  expect(await turnRequests(page)).toHaveLength(1)
})

test('streamed text appears before completion and Stop ends the response', async ({ page }) => {
  await mockPage(page, { delayedStream: true })
  await page.getByTestId('composer-input').fill('Give me a short answer.')
  await page.getByTestId('send-button').click()

  const answer = page.getByTestId('assistant-message').last()
  await expect(answer).toContainText('A useful answer', { timeout: 5_000 })
  await expect(answer).not.toContainText('one more detail')
  await expect(page.getByTestId('stop-button')).toBeVisible()
  await page.getByTestId('stop-button').click()
  await expect(answer).toContainText('Response stopped')
  await expect(page.getByTestId('stop-button')).toBeHidden()
  await page.getByTestId('model-selector').click()
  await page.getByRole('radio', { name: /Qwen3-0.6B/ }).click()
  await expect(page.getByTestId('model-selector')).toContainText('Qwen3-0.6B')
  expect(await turnRequests(page)).toHaveLength(1)
})

test('session initializes before any history request can race its cookie', async ({ page }) => {
  await mockPage(page, { sessionDelayMs: 300 })
  await page.waitForTimeout(40)
  const guardCounts = await page.evaluate(() => {
    const mock = (window as unknown as { __lumaMock: { prematureRequests: number; workspaceHeaderFailures: number } }).__lumaMock
    return { prematureRequests: mock.prematureRequests, workspaceHeaderFailures: mock.workspaceHeaderFailures }
  })
  expect(guardCounts).toEqual({ prematureRequests: 0, workspaceHeaderFailures: 0 })
})

test('Stop during chat creation cancels before inference and restores the draft', async ({ page }) => {
  await mockPage(page, { createDelayMs: 800 })
  const input = page.getByTestId('composer-input')
  await input.fill('Cancel this pending request')
  await page.getByTestId('send-button').click()
  await page.getByTestId('stop-button').click()
  await expect(page.getByTestId('stop-button')).toBeHidden()
  expect(await turnRequests(page)).toHaveLength(0)
  await expect(input).toHaveValue('Cancel this pending request')
  await expect(page.getByTestId('conversation-item')).toHaveCount(0)
  await expect(page).toHaveURL('/')
})

test('a delayed new-chat request does not hijack a conversation opened in the meantime', async ({ page }) => {
  await mockPage(page, { createDelayMs: 500, seedConversations: true })
  await page.getByTestId('composer-input').fill('Keep me in the chat I choose.')
  await page.getByTestId('send-button').click()
  await page.getByTestId('conversation-item').filter({ hasText: 'Chat A' }).getByRole('button').first().click()
  await expect(page).toHaveURL(/\/c\/existing-a$/)
  await expect(page.getByTestId('composer-input')).toBeVisible()
  await expect(page.getByTestId('stop-button')).toBeHidden({ timeout: 10000 })
  await expect(page).toHaveURL(/\/c\/existing-a$/)
})

test('an error restores its draft to the originating chat only', async ({ page }) => {
  await mockPage(page, { limit: 'model', limitDelayMs: 500, seedConversations: true })
  const promptA = 'This draft belongs to chat A.'
  const draftB = 'A separate draft for chat B.'
  await page.getByTestId('conversation-item').filter({ hasText: 'Chat A' }).getByRole('button').first().click()
  await page.getByTestId('composer-input').fill(promptA)
  await page.getByTestId('send-button').click()
  await page.getByTestId('user-message').waitFor({ state: 'visible' })
  await page.getByTestId('conversation-item').filter({ hasText: 'Chat B' }).getByRole('button').first().click()
  await page.getByTestId('composer-input').fill(draftB)
  await expect(page.getByTestId('stop-button')).toBeHidden({ timeout: 10000 })
  await expect(page.getByTestId('composer-input')).toHaveValue(draftB)
  await expect(page.getByTestId('turn-limit-error')).toHaveCount(0)

  await page.getByTestId('conversation-item').filter({ hasText: 'Chat A' }).getByRole('button').first().click()
  await expect(page.getByTestId('composer-input')).toHaveValue(promptA)
  await page.getByTestId('conversation-item').filter({ hasText: 'Chat B' }).getByRole('button').first().click()
  await expect(page.getByTestId('composer-input')).toHaveValue(draftB)
  await expect(page.getByTestId('turn-limit-error')).toHaveCount(0)
})

test('an SSE model-limit failure restores the prompt without retrying', async ({ page }) => {
  await mockPage(page, { sseModelLimit: true, hangAfterTerminal: true })
  const prompt = 'Keep this prompt if the stream is limited.'
  await page.getByTestId('composer-input').fill(prompt)
  await page.getByTestId('send-button').click()
  await expect(page.getByTestId('turn-limit-error')).toContainText('temporarily limited')
  await expect(page.getByTestId('composer-input')).toHaveValue(prompt)
  await expect(page.getByTestId('stop-button')).toBeHidden()
  expect(await turnRequests(page)).toHaveLength(1)
  await page.getByTestId('switch-model').click()
  expect(await turnRequests(page)).toHaveLength(1)
  await expect(page.getByTestId('composer-input')).toHaveValue(prompt)
})

test('a late stop response cannot overwrite a completed stream', async ({ page }) => {
  await mockPage(page, { delayedStream: true, stopDelayMs: 1400 })
  await page.getByTestId('composer-input').fill('Let this response finish while stop is pending.')
  await page.getByTestId('send-button').click()
  const answer = page.getByTestId('assistant-message').last()
  await expect(answer).toContainText('A useful answer')
  await page.getByTestId('stop-button').click()
  await expect(answer).toContainText('one more detail', { timeout: 5000 })
  await page.waitForFunction(() => (window as unknown as { __lumaMock: { stopCompleted: boolean } }).__lumaMock.stopCompleted)
  await expect(answer).not.toContainText('Response stopped')
  await expect(answer.getByTestId('regenerate-button')).toBeVisible()
})

test('project conversations can be created in context, pinned, and archived', async ({ page }) => {
  await mockPage(page)
  await page.getByTestId('projects-nav').click()
  await page.getByTestId('create-project').click()
  await page.getByTestId('project-name').fill('Field notes')
  await page.getByRole('dialog').getByRole('button', { name: 'Create project' }).click()
  await expect(page.getByText('Field notes')).toBeVisible()

  await page.getByRole('button', { name: 'Options for Field notes' }).click()
  await page.getByRole('menuitem', { name: 'New chat in project' }).click()
  await expect(page.locator('.project-context-label')).toContainText('In Field notes')
  await page.getByTestId('composer-input').fill('Summarize the next steps for this project.')
  await page.getByTestId('send-button').click()
  await expect(page.getByTestId('assistant-message').last()).toContainText('A useful answer')
  await expect.poll(() => page.evaluate(() => (window as unknown as { __lumaMock: { conversations: Array<{ projectId: string | null }> } }).__lumaMock.conversations[0]?.projectId)).toBe('project-1')

  await page.getByRole('button', { name: 'Options for Field notes' }).click()
  await page.getByRole('menuitem', { name: 'Delete project' }).click()
  await page.getByTestId('delete-project-confirm').click()
  await expect(page.getByTestId('conversation-item')).toBeVisible()
  await expect.poll(() => page.evaluate(() => (window as unknown as { __lumaMock: { conversations: Array<{ projectId: string | null }> } }).__lumaMock.conversations[0]?.projectId)).toBeNull()

  const row = page.getByTestId('conversation-item').first()
  await row.getByTestId('conversation-menu').click()
  await row.getByTestId('pin-conversation').click()
  await expect(page.getByTestId('pinned-section').getByRole('button', { name: /Pinned/ })).toHaveAttribute('aria-expanded', 'true')
  const pinned = page.getByTestId('conversation-item').filter({ hasText: 'New conversation' })
  await expect(pinned).toBeVisible()
  await pinned.getByTestId('conversation-menu').click()
  await pinned.getByTestId('archive-conversation').click()
  await expect(page.getByTestId('conversation-item')).toHaveCount(0)
  await expect(page).toHaveURL('/')
})

test('temporary chats stay out of the URL and history, then clear when left', async ({ page }) => {
  await mockPage(page)
  await page.getByTestId('temporary-mode').click()
  await expect(page.getByText('This chat won’t appear in history and will expire after 24 hours.')).toBeVisible()
  await page.getByTestId('composer-input').fill('This private draft should not be saved locally.')
  await page.getByTestId('send-button').click()
  await expect(page.getByTestId('assistant-message').last()).toContainText('A useful answer')
  await expect(page).toHaveURL('/')
  await expect(page.getByTestId('conversation-item')).toHaveCount(0)
  const temporaryData = await page.evaluate(() => {
    const mock = (window as unknown as { __lumaMock: { conversations: unknown[]; temporaryConversations: Array<{ temporary: boolean }> } }).__lumaMock
    return { historyCount: mock.conversations.length, temporary: mock.temporaryConversations[0]?.temporary, url: window.location.pathname, localStorage: JSON.stringify(localStorage) }
  })
  expect(temporaryData).toMatchObject({ historyCount: 0, temporary: true, url: '/' })
  expect(temporaryData.localStorage).not.toContain('This private draft should not be saved locally.')

  await page.getByTestId('temporary-mode').click()
  await expect(page.getByRole('heading', { name: 'Hey, there. Ready to dive in?' })).toBeVisible()
  await expect(page.getByTestId('user-message')).toHaveCount(0)
  await expect(page).toHaveURL('/')
})

test('live attachment guard measures the assembled UTF-8 payload including its label', async ({ page }) => {
  await mockPage(page)
  await page.getByTestId('composer-input').fill('Existing Thai context: เมืองไทย')
  await page.locator('input[type="file"]').setInputFiles({
    name: 'thai-notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('ก'.repeat(1200)),
  })
  await expect(page.getByRole('status')).toContainText('3,500-byte live input limit')
  await expect(page.getByTestId('composer-input')).toHaveValue('Existing Thai context: เมืองไทย')
  expect(await turnRequests(page)).toHaveLength(0)
})

test('free models have distinct labels and only vision models can submit an image', async ({ page }) => {
  const vision = 'google/gemma-4-31b-it:free'
  await mockPage(page, { openRouter: { [vision]: { image: true }, 'liquid/lfm-3-1.7b:free': { image: false } } })
  await page.setViewportSize({ width: 390, height: 844 })
  const choose = async (label: RegExp) => {
    await page.getByTestId('model-selector').click()
    await page.getByRole('radio', { name: label }).click()
  }
  await choose(/lfm-3-1.7b/)
  await expect(page.getByTestId('model-selector')).toContainText('lfm-3-1.7b')
  await expect(page.getByText(/OpenRouter and its provider/)).toBeVisible()
  await expect(page.getByLabel('Upload image')).toHaveCount(0)
  await choose(/gemma-4-31b-it/)
  await page.getByRole('button', { name: 'Add context' }).click()
  const picker = page.waitForEvent('filechooser')
  await page.getByRole('menuitem', { name: 'Attach an image' }).click()
  const png = await page.evaluate(() => document.createElement('canvas').toDataURL().split(',')[1])
  await (await picker).setFiles({ name: 'sample.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') })
  await expect(page.getByLabel('Remove attached file')).toBeVisible()
  await choose(/Qwen3-1.7B/)
  await page.getByTestId('send-button').click()
  await expect(page.getByText(/Choose a model that supports images/)).toBeVisible()
  expect(await turnRequests(page)).toHaveLength(0)
  await choose(/gemma-4-31b-it/)
  await page.getByTestId('send-button').click()
  await expect.poll(async () => (await turnRequests(page)).length).toBe(1)
  const [turn] = await turnRequests(page)
  expect(turn.model).toBe(vision)
  expect(turn.image).toMatch(/^data:image\/jpeg;base64,/)
  expect(turn.content).toBe('Describe this image.')
})

test('PDF upload needs a capable model and consent before sending anything', async ({ page }) => {
  const geminiModel = 'gemini-3.5-flash-lite'
  await mockPage(page, { geminiModel })
  const addPdf = async (value: string) => {
    await page.getByRole('button', { name: 'Add context' }).click()
    const picker = page.waitForEvent('filechooser')
    await page.getByRole('menuitem', { name: 'Add photos & files' }).click()
    await (await picker).setFiles({ name: 'report.pdf', mimeType: 'application/pdf', buffer: Buffer.from(value) })
  }
  await addPdf('not a pdf')
  await expect(page.getByText(/complete PDF/)).toBeVisible()
  await addPdf('%PDF-1.4\n/Encrypt\n%%EOF')
  await expect(page.getByText(/unencrypted PDF/)).toBeVisible()
  await addPdf('%PDF-1.4\nSample\n%%EOF')
  const keep = page.getByRole('checkbox', { name: 'Keep this file for Voice Mode' })
  await expect(keep).toBeVisible()
  await expect(keep).toBeDisabled()
  await page.getByTestId('composer-input').fill('What is in the report?')
  await page.getByTestId('send-button').click()
  await expect(page.getByText('Choose Gemini or remove the PDF.')).toBeVisible()
  await page.getByRole('button', { name: 'Use Gemini' }).click()
  await expect(keep).toBeChecked()
  await keep.uncheck()
  await expect(page.getByText('For this reply only.')).toBeVisible()
  await page.getByTestId('send-button').click()
  await expect(page.getByRole('dialog')).toContainText('This file will be used once.')
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(keep).not.toBeChecked()
  await keep.check()
  await expect(page.getByTestId('composer-input')).toHaveValue('What is in the report?')
  expect(await turnRequests(page)).toHaveLength(0)
  await page.getByTestId('send-button').click()
  await page.getByRole('button', { name: 'Agree and send' }).click()
  await expect.poll(async () => (await turnRequests(page)).length).toBe(1)
  const [turn] = await turnRequests(page)
  expect(turn.model).toBe(geminiModel)
  expect(turn.geminiConsent).toBe(true)
  expect(turn.keepForVoice).toBe(true)
  expect(turn.pdf).toMatch(/^data:application\/pdf;base64,/)
  expect(turn.image).toBeUndefined()
  await expect(page.getByTestId('stop-button')).toHaveCount(0)
  await addPdf('%PDF-1.4\nOne time\n%%EOF')
  await expect(keep).toBeChecked()
  await keep.uncheck()
  await page.getByTestId('send-button').click()
  await expect(page.getByRole('dialog')).toContainText('This file will be used once.')
  await page.getByRole('button', { name: 'Agree and send' }).click()
  await expect.poll(async () => (await turnRequests(page)).length).toBe(2)
  expect((await turnRequests(page))[1].keepForVoice).toBeUndefined()
})

test('image voice choice appears before send, resets on replacement and stays off other providers', async ({ page }) => {
  const vision = 'google/gemma-4-31b-it:free'
  await mockPage(page, { geminiModel: 'gemini-3.5-flash-lite', openRouter: { [vision]: { image: true } } })
  await page.setViewportSize({ width: 360, height: 800 })
  await page.getByTestId('model-selector').click()
  await page.getByRole('radio', { name: /Gemini/ }).click()
  const png = await page.evaluate(() => document.createElement('canvas').toDataURL().split(',')[1])
  const add = async (name: string) => {
    await page.getByRole('button', { name: 'Add context' }).click()
    const picker = page.waitForEvent('filechooser')
    await page.getByRole('menuitem', { name: 'Add photos & files' }).click()
    await (await picker).setFiles({ name, mimeType: 'image/png', buffer: Buffer.from(png, 'base64') })
    await expect(page.getByText(name, { exact: true })).toBeVisible()
  }
  const keep = page.getByRole('checkbox', { name: 'Keep this file for Voice Mode' })
  await add('a-very-long-example-picture-file-name-for-mobile-screens.png')
  await expect(keep).toBeChecked()
  await expect(keep).toBeInViewport()
  const prompt = page.getByTestId('composer-input')
  await prompt.fill('Which colors are in this picture?')
  expect(await prompt.evaluate(input => input.clientWidth)).toBeGreaterThan(240)
  await prompt.clear()
  await keep.uncheck()
  await add('second.png')
  await expect(keep).toBeChecked()
  await page.getByLabel('Remove attached file').click()
  await expect(keep).toHaveCount(0)
  await add('third.png')
  await page.getByTestId('model-selector').click()
  await page.getByRole('radio', { name: /gemma-4-31b-it/ }).click()
  await expect(keep).toBeDisabled()
  await expect(keep).not.toBeChecked()
  await page.getByTestId('send-button').click()
  await expect.poll(async () => (await turnRequests(page)).length).toBe(1)
  expect((await turnRequests(page))[0].keepForVoice).toBeUndefined()
})
