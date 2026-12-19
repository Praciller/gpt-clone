import { expect, test } from '@playwright/test'
import { dirname, resolve } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { bootstrapWorkspace } from './workspace'

test('a response streams through the same-origin app and persists after reload', async ({ page }) => {
  test.setTimeout(300_000)
  await page.setViewportSize({ width: 1472, height: 750 })
  const { headers: workspaceHeaders } = await bootstrapWorkspace(page.request)
  await page.goto('/')
  await expect(page.getByTestId('new-chat')).toBeVisible()
  await expect(page.getByTestId('conversation-list')).toBeVisible()

  await page.getByTestId('new-chat').click()

  const prompt = 'ช่วยแนะนำวิธีเริ่มทำโปรเจกต์ใหม่แบบสั้น ๆ'
  await page.getByTestId('composer-input').fill(prompt)
  await page.getByTestId('send-button').click()

  await expect(page).toHaveURL(/\/c\/[^/]+$/)
  await expect(page.getByTestId('user-message').last()).toContainText(prompt)
  const answer = page.getByTestId('assistant-message').last()
  await expect(answer).toBeVisible()
  await expect(answer).toHaveText(/\S/, { timeout: 240_000 })
  await expect(page.getByTestId('stop-button')).toBeHidden({ timeout: 240_000 })

  const conversationId = new URL(page.url()).pathname.split('/').at(-1)
  expect(conversationId).toBeTruthy()
  const savedResponse = await page.request.get(`/api/conversations/${encodeURIComponent(conversationId!)}`, { headers: workspaceHeaders })
  expect(savedResponse.ok()).toBeTruthy()
  const saved = await savedResponse.json()
  const savedUser = saved.messages.at(-2)
  const savedAnswer = saved.messages.at(-1)
  expect(savedUser).toMatchObject({ role: 'user', content: prompt, status: 'completed' })
  expect(savedAnswer).toMatchObject({ role: 'assistant', status: 'completed' })
  expect(savedAnswer.content.trim().length).toBeGreaterThan(40)

  const screenshotPath = process.env.SCREENSHOT_PATH
  if (screenshotPath) {
    const absoluteScreenshotPath = resolve(process.cwd(), '..', screenshotPath)
    await mkdir(dirname(absoluteScreenshotPath), { recursive: true })
    await page.screenshot({ path: absoluteScreenshotPath, fullPage: true })
  }

  await page.reload()
  await expect(page.getByTestId('user-message').last()).toContainText(prompt)
  await expect(page.getByTestId('assistant-message').last()).toHaveText(/\S/)
})
