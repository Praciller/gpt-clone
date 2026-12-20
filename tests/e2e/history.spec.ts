import { expect, test, type Route } from '@playwright/test'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { bootstrapWorkspace } from './workspace'

test('mobile chat supports Markdown copy, replay, reload, history search, rename, and delete', async ({ page }) => {
  const { headers: workspaceHeaders } = await bootstrapWorkspace(page.request)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])

  let conversationId: string | null = null
  try {
    await page.goto('/')
    await expect(page.getByTestId('composer-input')).toBeVisible()
    await page.getByRole('button', { name: 'Open conversations' }).click()
    await page.getByTestId('new-chat').click()

    const prompt = 'Compare starting small and planning everything first in a Markdown table.'
    await page.getByTestId('composer-input').fill(prompt)
    await page.getByTestId('send-button').click()
    await expect(page).toHaveURL(/\/c\/[^/]+$/)
    conversationId = decodeURIComponent(page.url().split('/c/')[1])

    await expect(page.getByTestId('user-message').last()).toContainText(prompt)
    const answer = page.getByTestId('assistant-message').last()
    await expect(answer.locator('table')).toBeVisible({ timeout: 15_000 })
    await expect(answer.getByTestId('message-model')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Copy response' })).toBeVisible()

    if (process.env.UPDATE_SCREENSHOTS === '1') {
      const screenshotDirectory = resolve(process.cwd(), '../docs/screenshots')
      await mkdir(screenshotDirectory, { recursive: true })
      await page.screenshot({ path: resolve(screenshotDirectory, 'gpt-conversation-mobile.png'), fullPage: true })
    }

    await page.getByRole('button', { name: 'Copy response' }).click()
    const copied = await page.evaluate(() => navigator.clipboard.readText())
    expect(copied).toMatch(/\|[^\n]+\|/)
    expect(copied.toLowerCase()).toContain('start with a small version')
    expect(copied.toLowerCase()).toContain('plan the full version first')

    await page.getByTestId('regenerate-button').click()
    await expect(page.getByTestId('assistant-message').last().locator('table')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('user-message')).toHaveCount(1)

    await page.reload()
    await expect(page.getByTestId('user-message').last()).toContainText(prompt)
    await expect(page.getByTestId('assistant-message').last().locator('table')).toBeVisible({ timeout: 15_000 })

    await page.getByRole('button', { name: 'Open conversations' }).click()
    await page.getByTestId('search-toggle').click()
    // Hold a real search snapshot until the chat has been renamed and deleted.
    const pendingSearch = Promise.withResolvers<Route>()
    await page.route('**/api/conversations?q=starting+small', (route) => pendingSearch.resolve(route), { times: 1 })
    await page.getByTestId('search-input').fill('starting small')
    const search = await pendingSearch.promise
    const snapshot = await search.fetch()
    expect((await snapshot.json()).conversations.map((item: { id: string }) => item.id)).toContain(conversationId)
    const row = page.getByTestId('conversation-item').first()
    await expect(row).toBeVisible()

    await row.getByTestId('conversation-menu').click()
    await page.getByTestId('rename-conversation').click()
    await page.getByTestId('conversation-title').fill('Thai city comparison')
    await page.getByRole('button', { name: 'Save' }).click()
    await expect(page.getByTestId('conversation-item').first()).toContainText('Thai city comparison')

    await page.getByTestId('conversation-menu').first().click()
    await page.getByTestId('delete-conversation').click()
    await page.getByRole('button', { name: 'Delete conversation' }).click()
    await expect(page.getByTestId('conversation-item')).toHaveCount(0)
    await expect(page).toHaveURL(/\/$/)
    const delivered = page.waitForResponse(search.request().url())
    await search.fulfill({ response: snapshot })
    await (await delivered).finished()
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    await expect(page.getByTestId('conversation-item')).toHaveCount(0)
  } finally {
    if (conversationId) {
      await page.evaluate(async ({ id, headers }) => {
        try {
          const response = await fetch(`/api/conversations/${encodeURIComponent(id)}`, { headers })
          if (response.ok) await fetch(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE', headers })
        } catch {
          // The UI flow may already have deleted this test conversation.
        }
      }, { id: conversationId, headers: workspaceHeaders })
    }
  }
})
