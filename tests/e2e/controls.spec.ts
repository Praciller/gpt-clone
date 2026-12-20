import { expect, test, type Page } from '@playwright/test'
import { bootstrapWorkspace } from './workspace'

async function openChat(page: Page, mobile = false) {
  const { session } = await bootstrapWorkspace(page.request)
  expect(session.mode).toBe('demo')
  if (mobile) await page.setViewportSize({ width: 375, height: 645 })
  await page.goto('/')
  await expect(page.getByTestId('composer-input')).toBeVisible()
}

test('desktop sidebar flyouts allow real clicks through to their destinations', async ({ page }) => {
  await openChat(page)
  await page.getByTestId('templates-nav').click()
  await expect(page.getByTestId('templates-menu')).toBeInViewport({ ratio: 0.99 })
  await page.getByTestId('templates-menu').getByRole('menuitem').first().click()
  await expect(page.getByTestId('user-message')).toHaveCount(1)
  await expect(page.getByTestId('stop-button')).toBeHidden()
  const url = page.url()
  await page.getByRole('button', { name: 'Open voice tools' }).click()
  await expect(page.getByRole('dialog', { name: 'Voice tools' })).toBeVisible()
  await expect(page).toHaveURL(url)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.getByRole('button', { name: 'More', exact: true }).click()
  await expect(page.getByRole('menu', { name: 'More GPT options' })).toBeInViewport({ ratio: 0.99 })
  await page.getByRole('menuitem', { name: 'Keyboard shortcuts' }).click()
  await expect(page.getByTestId('settings-section-shortcuts')).toBeVisible()
})

test('the last history row exposes its actions above the mobile profile bar', async ({ page }) => {
  const { headers, session } = await bootstrapWorkspace(page.request)
  expect(session.mode).toBe('demo')
  for (let i = 0; i < 6; i++) {
    const response = await page.request.post('/api/conversations', { headers, data: {} })
    expect(response.ok()).toBe(true)
  }
  await page.setViewportSize({ width: 360, height: 640 })
  await page.goto('/')
  await page.getByRole('button', { name: 'Open conversations' }).click()
  await page.getByTestId('conversation-menu').last().click()
  await expect(page.getByTestId('delete-conversation')).toBeInViewport({ ratio: 0.99 })
  await page.getByTestId('delete-conversation').click()
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByTestId('conversation-item')).toHaveCount(6)
})

test('an attachment stays with its draft and is included exactly once on submit', async ({ page }) => {
  await openChat(page)
  await page.getByRole('button', { name: 'Add context' }).click()
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('menuitem', { name: 'Attach a text file' }).click()
  await (await chooser).setFiles({ name: 'sample.txt', mimeType: 'text/plain', buffer: Buffer.from('Sample text') })
  const chip = page.getByRole('button', { name: 'Remove attached file' })
  await expect(chip).toBeVisible()
  await page.getByTestId('temporary-mode').click()
  await expect(chip).toHaveCount(0)
  await page.getByTestId('temporary-mode').click()
  await expect(chip).toBeVisible()
  await page.getByTestId('composer-input').fill('Summarize this')
  await page.getByTestId('send-button').click()
  await expect(page.getByTestId('stop-button')).toBeHidden()
  await expect(page.getByTestId('user-message')).toHaveText('Summarize this [Attached file: sample.txt] Sample text')
  await expect(chip).toHaveCount(0)
  await page.reload()
  await expect(page.getByTestId('user-message')).toHaveText('Summarize this [Attached file: sample.txt] Sample text')
})

test('mobile model and voice panels fit the screen and close independently', async ({ page }) => {
  await openChat(page, true)
  await page.getByTestId('model-selector').click()
  await expect(page.getByRole('dialog')).toBeInViewport({ ratio: 0.99 })
  await page.getByTestId('send-button').click()
  await expect(page.getByRole('dialog')).toHaveCount(1)
  await page.getByRole('button', { name: 'Close voice tools' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.getByTestId('send-button').click()
  await page.getByTestId('composer-input').click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('projects exits search, supports Escape, and clears a deleted project from a new chat', async ({ page }) => {
  await openChat(page)
  await page.getByTestId('search-toggle').click()
  await page.getByTestId('search-input').fill('unrelated query')
  await page.getByTestId('projects-nav').click()
  await expect(page.getByTestId('search-input')).toBeHidden()
  await page.getByTestId('create-project').click()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.getByTestId('create-project').click()
  await page.getByTestId('project-name').fill('Disposable folder')
  await page.getByRole('dialog').getByRole('button', { name: 'Create project' }).click()
  const options = page.getByRole('button', { name: 'Options for Disposable folder' })
  await options.click()
  await page.getByRole('menuitem', { name: 'New chat in project' }).click()
  await expect(page.locator('.project-context-label')).toContainText('Disposable folder')
  await options.click()
  await page.getByRole('menuitem', { name: 'Delete project' }).click()
  await page.getByTestId('delete-project-confirm').click()
  await expect(options).toHaveCount(0)
  await page.getByTestId('composer-input').fill('Hello after removal')
  await page.getByTestId('send-button').click()
  await expect(page.getByTestId('assistant-message')).toHaveCount(1)
})

test('mobile file chooser returns to the draft and removal preserves text typed afterwards', async ({ page }) => {
  await openChat(page, true)
  const input = page.getByTestId('composer-input')
  await input.fill('Before')
  await page.getByRole('button', { name: 'Add context' }).click()
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('menuitem', { name: 'Attach a text file' }).click()
  await (await chooser).setFiles({ name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('File content') })
  await expect(page.locator('.mobile-scrim')).toHaveCount(0)
  const remove = page.getByRole('button', { name: 'Remove attached file' })
  await expect(remove).toBeVisible()
  await input.press('Control+End')
  await input.pressSequentially(' and after')
  await remove.click()
  await expect(input).toHaveValue('Before and after')
  await page.getByTestId('send-button').click()
  await expect(page.getByTestId('user-message')).toHaveText('Before and after')
})

test('public plugins preview a source without sending the draft and recover from lookup errors', async ({ page }) => {
  await page.route('https://api.github.com/repos/**', route => route.fulfill({
    headers: { 'access-control-allow-origin': '*' },
    json: { description: 'Public project', stargazers_count: 15, forks_count: 0, language: 'TypeScript' },
  }))
  await page.route('https://en.wikipedia.org/**', route => route.fulfill({
    headers: { 'access-control-allow-origin': '*' },
    json: { query: { pages: { '1': { title: 'Bangkok', extract: 'A city in Thailand' } } } },
  }))
  await openChat(page)
  const draft = page.getByTestId('composer-input')
  await draft.fill('Explain this source.')
  await page.getByTestId('plugins-nav').click()
  await page.getByRole('button', { name: /GitHub/ }).click()
  await page.getByLabel('Public repository').fill('https://example.com/repo')
  await page.getByRole('button', { name: 'Preview' }).click()
  await expect(page.getByRole('alert')).toContainText('owner/repository')
  await page.getByRole('button', { name: 'Use example' }).click()
  await page.getByRole('button', { name: 'Preview' }).click()
  await expect(page.getByText(/Stars: 15/)).toBeVisible()
  await page.getByRole('button', { name: 'Add to chat' }).click()
  await expect(page.getByTestId('user-message')).toHaveCount(0)
  await expect(draft).toHaveValue('Explain this source.')
  await page.getByTestId('more-nav').click()
  await page.getByRole('menuitem', { name: 'Wikipedia' }).click()
  await page.getByLabel('Article title').fill('Bangkok')
  await page.getByRole('button', { name: 'Preview' }).click()
  await page.getByRole('button', { name: 'Replace attachment' }).click()
  await page.getByTestId('send-button').click()
  await expect(page.getByTestId('user-message')).toContainText('A city in Thailand')
  await expect(page.getByTestId('user-message')).not.toContainText('Public project')
})

test('browser dictation adds a transcript for review without sending it', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'SpeechRecognition', { value: class {
      onresult?: (event: unknown) => void
      onend?: () => void
      start() {
        this.onresult?.({ results: [[{ transcript: 'Draft from speech' }]] })
        setTimeout(() => this.onend?.(), 30)
      }
      stop() { this.onend?.() }
    } })
  })
  await openChat(page, true)
  await page.getByTestId('send-button').click()
  await page.getByRole('button', { name: 'Dictate a message' }).click()
  await expect(page.getByTestId('composer-input')).toHaveValue('Draft from speech')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByTestId('user-message')).toHaveCount(0)
})
