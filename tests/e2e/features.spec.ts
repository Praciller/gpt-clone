import { expect, test } from '@playwright/test'
import { bootstrapWorkspace } from './workspace'

test('demo projects scope new chats and archive them without losing the transcript', async ({ page }) => {
  const { headers: workspaceHeaders, session } = await bootstrapWorkspace(page.request)
  expect(session.mode).toBe('demo')

  let projectId: string | undefined
  let conversationId: string | undefined
  try {
    await page.goto('/')
    await expect(page.getByTestId('composer-input')).toBeVisible()
    await page.getByTestId('projects-nav').click()
    await page.getByTestId('create-project').click()
    await page.getByTestId('project-name').fill('Demo project flow')
    await page.getByRole('dialog').getByRole('button', { name: 'Create project' }).click()
    const projectOptions = page.getByRole('button', { name: 'Options for Demo project flow' })
    await expect(projectOptions).toBeVisible()

    const projectResponse = await page.request.get('/api/projects', { headers: workspaceHeaders })
    const projects = (await projectResponse.json()).projects as Array<{ id: string; name: string }>
    projectId = projects.find((project) => project.name === 'Demo project flow')?.id
    expect(projectId).toBeTruthy()

    await projectOptions.click()
    await page.getByRole('menuitem', { name: 'New chat in project' }).click()
    await expect(page.locator('.project-context-label')).toContainText('In Demo project flow')
    await page.getByTestId('composer-input').fill('List two practical next steps for this project.')
    await page.getByTestId('send-button').click()
    await expect(page).toHaveURL(/\/c\/[^/]+$/)
    conversationId = decodeURIComponent(new URL(page.url()).pathname.split('/').at(-1)!)
    await expect(page.getByTestId('assistant-message').last()).toHaveText(/\S/, { timeout: 15_000 })
    await expect(page.getByTestId('stop-button')).toBeHidden({ timeout: 15_000 })

    const detailResponse = await page.request.get(`/api/conversations/${encodeURIComponent(conversationId)}`, { headers: workspaceHeaders })
    expect(detailResponse.ok()).toBeTruthy()
    const detail = await detailResponse.json()
    expect(detail).toMatchObject({ id: conversationId, projectId, temporary: false })
    expect(detail.messages).toHaveLength(2)

    const row = page.getByTestId('conversation-item').first()
    await row.getByTestId('conversation-menu').click()
    await row.getByTestId('pin-conversation').click()
    await expect(page.getByTestId('pinned-section').getByRole('button', { name: /Pinned/ })).toHaveAttribute('aria-expanded', 'true')
    const pinnedRow = page.getByTestId('pinned-section').getByTestId('conversation-item').first()
    await expect(pinnedRow).toBeVisible()
    await pinnedRow.getByTestId('conversation-menu').click()
    await pinnedRow.getByTestId('archive-conversation').click()

    await expect(page).toHaveURL('/')
    await expect.poll(async () => (await (await page.request.get(`/api/conversations/${encodeURIComponent(conversationId!)}`, { headers: workspaceHeaders })).json()).archived).toBe(true)
    const archivedResponse = await page.request.get('/api/conversations?archived=true', { headers: workspaceHeaders })
    const archived = (await archivedResponse.json()).conversations as Array<{ id: string }>
    expect(archived.some((item) => item.id === conversationId)).toBe(true)
  } finally {
    if (conversationId) await page.request.delete(`/api/conversations/${encodeURIComponent(conversationId)}`, { headers: workspaceHeaders }).catch(() => {})
    if (projectId) await page.request.delete(`/api/projects/${encodeURIComponent(projectId)}`, { headers: workspaceHeaders }).catch(() => {})
  }
})

test('demo temporary chat stays out of saved drafts, history, and the URL', async ({ page }) => {
  const { headers: workspaceHeaders, session } = await bootstrapWorkspace(page.request)
  expect(session.mode).toBe('demo')

  let temporaryId: string | undefined
  try {
    await page.goto('/')
    await expect(page.getByTestId('composer-input')).toBeVisible()
    await page.getByTestId('temporary-mode').click()
    await expect(page.getByText('This chat won’t appear in history and will expire after 24 hours.')).toBeVisible()
    const createResponse = page.waitForResponse((response) => response.url().endsWith('/api/conversations') && response.request().method() === 'POST')
    const prompt = 'This demo-only temporary prompt should not persist in browser storage.'
    await page.getByTestId('composer-input').fill(prompt)
    await page.getByTestId('send-button').click()
    const response = await createResponse
    expect(response.ok()).toBeTruthy()
    const created = await response.json()
    expect(created.temporary).toBe(true)
    temporaryId = created.id

    await expect(page).toHaveURL('/')
    await expect(page.getByTestId('assistant-message').last()).toHaveText(/\S/, { timeout: 15_000 })
    const listResponse = await page.request.get('/api/conversations', { headers: workspaceHeaders })
    const saved = (await listResponse.json()).conversations as Array<{ id: string }>
    expect(saved.some((item) => item.id === temporaryId)).toBe(false)
    const browserState = await page.evaluate(() => ({
      url: window.location.pathname,
      storage: JSON.stringify(localStorage),
    }))
    expect(browserState.url).toBe('/')
    expect(browserState.storage).not.toContain(prompt)

    await page.getByTestId('temporary-mode').click()
    await expect(page.getByTestId('user-message')).toHaveCount(0)
    await expect(page).toHaveURL('/')
  } finally {
    if (temporaryId) await page.request.delete(`/api/conversations/${encodeURIComponent(temporaryId)}`, { headers: workspaceHeaders }).catch(() => {})
  }
})

test('a missing deep link returns home and leaves the composer usable', async ({ page }) => {
  await page.goto('/c/not-a-real-conversation')
  await expect(page.getByTestId('composer-input')).toBeVisible()
  await expect(page).toHaveURL('/')
  await expect(page.getByRole('heading', { name: 'Hey, there. Ready to dive in?' })).toBeVisible()
})
