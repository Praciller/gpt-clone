import { expect, test, type Page } from '@playwright/test'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'

test.use({ viewport: { width: 1470, height: 870 }, deviceScaleFactor: 2 })

async function openSettings(page: Page, menuItem = 'Profile') {
  await page.goto('/')
  await expect(page.getByTestId('composer-input')).toBeVisible()
  if ((page.viewportSize()?.width ?? 1470) <= 760) await page.getByRole('button', { name: 'Open conversations' }).click()
  await page.getByTestId('profile-menu-trigger').click()
  await page.getByRole('menuitem', { name: menuItem, exact: true }).click()
  await expect(page.getByTestId('settings-screen')).toBeVisible()
}

async function saveSettingsScreenshot(page: Page, fileName: string) {
  if (process.env.UPDATE_SCREENSHOTS !== '1') return
  const screenshotDirectory = resolve(process.cwd(), '../docs/screenshots')
  await mkdir(screenshotDirectory, { recursive: true })
  await page.screenshot({ path: resolve(screenshotDirectory, fileName), animations: 'disabled' })
}

test('settings edits a guest profile, personalizes replies, searches sections, and changes theme', async ({ page }) => {
  await openSettings(page)

  await page.getByTestId('settings-edit-display-name').click()
  const displayName = page.getByTestId('profile-display-name')
  await expect(displayName).toHaveValue('')
  await displayName.fill('Unsaved Sample')
  await page.getByTestId('settings-cancel-display-name').click()
  await expect(page.getByText('Not set')).toBeVisible()
  await page.getByTestId('settings-edit-display-name').click()
  await expect(displayName).toHaveValue('')
  await displayName.fill('Mina Sample')
  await page.getByTestId('settings-save-display-name').click()
  await expect(page.locator('.settings-profile-name')).toHaveText('Mina Sample')
  await expect(page.getByRole('status')).toContainText('Display name saved.')
  await saveSettingsScreenshot(page, 'luma-settings-account.png')
  await page.getByTestId('settings-account-data-link').click()
  await expect(page.getByTestId('settings-section-data')).toBeVisible()

  await page.getByTestId('settings-nav-personalization').click()
  await page.getByTestId('profile-nickname').fill('Mina')
  await page.getByTestId('profile-instructions').fill('Use brief, clear bullet points.')
  await page.getByTestId('settings-save-profile').click()
  await expect(page.getByRole('status')).toContainText('Personalization saved.')
  await saveSettingsScreenshot(page, 'luma-settings-personalization.png')

  await page.getByTestId('settings-search').fill('archive')
  await expect(page.getByTestId('settings-nav-archived')).toBeVisible()
  await expect(page.getByTestId('settings-nav-account')).toHaveCount(0)
  await page.getByTestId('settings-nav-archived').click()
  await expect(page.getByTestId('settings-section-archived')).toBeVisible()

  await page.getByTestId('settings-search').fill('')
  await page.getByTestId('settings-nav-appearance').click()
  await page.getByTestId('settings-theme-light').click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await page.getByTestId('settings-theme-system').click()
  await expect.poll(() => page.evaluate(() => localStorage.getItem('luma-theme'))).toBe('system')

  await page.getByTestId('settings-nav-usage').click()
  await expect(page.getByTestId('settings-section-usage')).toBeVisible()
  await expect(page.getByText('No metered usage')).toBeVisible()

  await page.reload()
  await openSettings(page)
  await page.getByTestId('settings-edit-display-name').click()
  await expect(page.getByTestId('profile-display-name')).toHaveValue('Mina Sample')
  await page.getByTestId('settings-nav-personalization').click()
  await expect(page.getByTestId('profile-nickname')).toHaveValue('Mina')
  await expect(page.getByTestId('profile-instructions')).toHaveValue('Use brief, clear bullet points.')
})

test('voice settings persist browser-local input and read-aloud preferences', async ({ page }) => {
  await openSettings(page, 'Voice')
  await expect(page.getByText(/Your browser may process audio/)).toBeVisible()

  const voiceInput = page.getByTestId('settings-voice-input')
  const readAloud = page.getByTestId('settings-voice-read-aloud')
  await expect(voiceInput).toHaveAttribute('aria-checked', 'true')
  await voiceInput.click()
  await expect(voiceInput).toHaveAttribute('aria-checked', 'false')
  await readAloud.click()
  await expect(readAloud).toHaveAttribute('aria-checked', 'true')

  await expect.poll(() => page.evaluate(() => localStorage.getItem('luma-voice-input-enabled'))).toBe('false')
  await expect.poll(() => page.evaluate(() => localStorage.getItem('luma-voice-read-aloud'))).toBe('true')
  await expect(page.getByTestId('settings-voice-preview')).toBeEnabled()
  await page.getByTestId('settings-voice-rate').focus()
  await page.getByTestId('settings-voice-rate').press('ArrowRight')
  await expect.poll(() => page.evaluate(() => localStorage.getItem('luma-voice-rate'))).not.toBeNull()
})

test('archived chats can be restored and permanently deleted', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('composer-input')).toBeVisible()
  const createdIds: string[] = []
  try {
    const firstResponse = await page.request.post('/api/conversations', { data: {} })
    expect(firstResponse.ok()).toBeTruthy()
    const first = await firstResponse.json() as { id: string }
    createdIds.push(first.id)
    const firstArchiveResponse = await page.request.patch(`/api/conversations/${encodeURIComponent(first.id)}`, { data: { title: 'Synthetic archive to restore', archived: true } })
    expect(firstArchiveResponse.ok()).toBeTruthy()

    const secondResponse = await page.request.post('/api/conversations', { data: {} })
    expect(secondResponse.ok()).toBeTruthy()
    const second = await secondResponse.json() as { id: string }
    createdIds.push(second.id)
    const secondArchiveResponse = await page.request.patch(`/api/conversations/${encodeURIComponent(second.id)}`, { data: { title: 'Synthetic archive to delete', archived: true } })
    expect(secondArchiveResponse.ok()).toBeTruthy()

    await openSettings(page)
    await page.getByTestId('settings-nav-archived').click()
    await expect(page.getByTestId(`settings-restore-${first.id}`)).toBeVisible()
    await expect(page.getByTestId(`settings-delete-${second.id}`)).toBeVisible()

    await page.getByTestId(`settings-restore-${first.id}`).click()
    await expect(page.getByText('“Synthetic archive to restore” restored to your history.')).toBeVisible()
    await expect(page.getByTestId(`settings-restore-${first.id}`)).toHaveCount(0)

    await page.getByTestId(`settings-delete-${second.id}`).click()
    const deleteDialog = page.getByRole('alertdialog', { name: 'Delete this archived chat?' })
    await expect(deleteDialog).toBeVisible()
    await deleteDialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(page.getByTestId(`settings-delete-${second.id}`)).toBeVisible()
    await page.getByTestId(`settings-delete-${second.id}`).click()
    await page.getByTestId('settings-delete-confirm').click()
    await expect(page.getByText('“Synthetic archive to delete” deleted.')).toBeVisible()
    await expect(page.getByTestId(`settings-delete-${second.id}`)).toHaveCount(0)
  } finally {
    for (const id of createdIds) await page.request.delete(`/api/conversations/${encodeURIComponent(id)}`).catch(() => {})
  }
})

test('data controls download JSON and warn when the server marks an export truncated', async ({ page }) => {
  await openSettings(page)
  await page.getByTestId('settings-nav-data').click()

  const downloadPromise = page.waitForEvent('download')
  await page.getByTestId('settings-export').click()
  const download = await downloadPromise
  expect(download.suggestedFilename()).toBe('luma-data-export.json')
  await expect(page.getByText('Your data export has started downloading.')).toBeVisible()

  await page.route('**/api/export', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ profile: { displayName: '', nickname: '', customInstructions: '' }, projects: [], conversations: [], truncated: true }),
  }))
  const truncatedDownloadPromise = page.waitForEvent('download')
  await page.getByTestId('settings-export').click()
  await truncatedDownloadPromise
  await expect(page.getByText(/This export is truncated by server limits/)).toBeVisible()
})

test('erasing a guest session requires confirmation and clears its voice settings', async ({ page }) => {
  await openSettings(page)
  await page.evaluate(() => {
    localStorage.setItem('luma-voice-input-enabled', 'false')
    localStorage.setItem('luma-voice-read-aloud', 'true')
    localStorage.setItem('luma-voice-name', 'Synthetic Voice')
    localStorage.setItem('luma-voice-rate', '1.15')
  })

  await page.getByTestId('settings-nav-data').click()
  await page.getByTestId('settings-erase-session').click()
  const dialog = page.getByRole('alertdialog', { name: 'Erase this guest session?' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByTestId('settings-screen')).toBeVisible()

  await page.getByTestId('settings-erase-session').click()
  const deletion = page.waitForResponse((response) => response.request().method() === 'DELETE' && response.url().endsWith('/api/session'))
  await page.getByTestId('settings-erase-confirm').click()
  expect((await deletion).status()).toBe(204)
  await expect(page.getByTestId('composer-input')).toBeVisible()
  await expect.poll(() => page.evaluate(() => [
    localStorage.getItem('luma-voice-input-enabled'),
    localStorage.getItem('luma-voice-read-aloud'),
    localStorage.getItem('luma-voice-name'),
    localStorage.getItem('luma-voice-rate'),
  ])).toEqual([null, null, null, null])

  await openSettings(page)
  await page.getByTestId('settings-edit-display-name').click()
  await expect(page.getByTestId('profile-display-name')).toHaveValue('')
})

test('settings navigation adapts to a narrow viewport and can be controlled by keyboard', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openSettings(page)
  await page.getByTestId('settings-search').focus()
  await page.getByTestId('settings-search').fill('keyboard')
  await expect(page.getByTestId('settings-nav-shortcuts')).toBeVisible()
  await page.getByTestId('settings-nav-shortcuts').focus()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('settings-section-shortcuts')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('settings-screen')).toHaveCount(0)
  await expect(page.getByTestId('composer-input')).toBeVisible()
})
