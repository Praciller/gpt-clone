import { expect, test } from '@playwright/test'

test.beforeEach(async ({ page }) => {
  await page.route('**/api/session', async route => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...await response.json(), liveVoice: true } })
  })
  await page.goto('/')
  await page.getByRole('button', { name: 'Open voice mode' }).click()
  await expect(page.getByRole('dialog', { name: 'Voice mode' })).toBeVisible()
})

test('voice asks first, then recovers from denied permission without connecting', async ({ page }) => {
  await page.evaluate(() => {
    navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('Denied', 'NotAllowedError') }
  })
  let sockets = 0
  page.on('websocket', () => sockets++)
  await page.getByRole('button', { name: 'English' }).click()
  await page.getByRole('button', { name: 'Agree and start' }).click()
  await expect(page.getByRole('alert')).toContainText('microphone')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('composer-input')).toBeVisible()
  expect(sockets).toBe(0)
})

test('continuous Thai conversation supports interruption, mute and hang up on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 645 })
  await page.evaluate(() => {
    const ctx = new AudioContext()
    const mic = ctx.createMediaStreamDestination()
    navigator.mediaDevices.getUserMedia = async () => mic.stream
    mic.stream.getTracks()[0].addEventListener('ended', () => ctx.close())
    Object.assign(window, { micTrack: mic.stream.getTracks()[0] })
  })
  let frames = 0
  const id = 'voice-conversation'
  const messages = [
    { id: 'a', role: 'user', content: 'สวัสดี', status: 'completed', model: 'gemini-live-1' },
    { id: 'b', role: 'assistant', content: 'ยินดีที่ได้รู้จัก', status: 'interrupted', model: 'gemini-live-1' },
  ]
  await page.route('**/api/conversations/' + id, route => route.fulfill({ json: { id, messages } }))
  await page.routeWebSocket('**/api/voice', ws => {
    ws.onMessage(msg => {
      if (msg === 'end') {
        ws.send(JSON.stringify({ type: 'saved', conversationId: id }))
        ws.send(JSON.stringify({ type: 'ended' }))
        return
      }
      if (typeof msg === 'string') {
        expect(JSON.parse(msg)).toMatchObject({
          consent: true, saveTranscript: true, language: 'th', workspace: 'guest',
          conversationId: null, temporary: false,
        })
        ws.send(JSON.stringify({ type: 'ready', seconds: 180 }))
      } else {
        expect(msg.length).toBe(1280)
        if (++frames === 1) {
          ws.send(JSON.stringify({ type: 'input', text: 'สวัสดี' }))
          ws.send(JSON.stringify({ type: 'output', text: 'ยินดีที่ได้รู้จัก' }))
          ws.send(Buffer.alloc(240000))
        }
        if (frames === 35) ws.send(JSON.stringify({ type: 'interrupted' }))
      }
    })
  })
  expect(frames).toBe(0)
  await page.getByRole('button', { name: 'ยอมรับและเริ่มคุย' }).click()
  await expect(page.getByText('Speaking', { exact: true })).toBeVisible()
  await expect(page.getByText('ยินดีที่ได้รู้จัก')).toBeVisible()
  await expect(page.getByText('Listening', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Mute microphone' }).click()
  await expect(page.getByText('Muted', { exact: true })).toBeVisible()
  const count = frames
  await page.waitForTimeout(180)
  expect(frames).toBeLessThanOrEqual(count + 1)
  await page.getByRole('button', { name: 'Unmute microphone' }).click()
  await expect.poll(() => frames).toBeGreaterThan(count + 2)
  await page.getByRole('button', { name: 'End call' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(await page.evaluate(() => (window as Window & { micTrack: MediaStreamTrack }).micTrack.readyState)).toBe('ended')
  await expect(page).toHaveURL('/c/' + id)
  await expect(page.getByTestId('user-message')).toContainText('สวัสดี')
  await expect(page.getByTestId('assistant-message')).toContainText('ยินดีที่ได้รู้จัก')
  await page.reload()
  await expect(page.getByTestId('user-message')).toHaveCount(1)
  await expect(page.getByTestId('assistant-message')).toContainText('interrupted')
})

test('voice includes only selected, unexpired message IDs and shows PDF progress', async ({ page }) => {
  const until = new Date(Date.now() + 3600000).toISOString()
  const messages = [
    { id: 'old', hadImage: true, content: 'Old photo' },
    { id: 'a', hadImage: true, content: 'Sky' },
    { id: 'b', hadImage: true, content: 'Bridge' },
    { id: 'c', hadPdf: true, content: 'Invoice' },
  ].map(m => ({ ...m, role: 'user', status: 'completed', voiceFileUntil: m.id === 'old' ? '2001-01-01' : until }))
  await page.route('**/api/conversations/media', route => route.fulfill({ json: { id: 'media', messages } }))
  await page.goto('/c/media')
  await page.evaluate(() => {
    navigator.mediaDevices.getUserMedia = async () => new AudioContext().createMediaStreamDestination().stream
  })
  await page.routeWebSocket('**/api/voice', ws => {
    ws.onMessage(msg => {
      if (typeof msg !== 'string' || msg === 'end') return
      expect(JSON.parse(msg)).toMatchObject({ imageMessageId: 'a', pdfMessageId: 'c', conversationId: 'media' })
      expect(msg).not.toContain('base64')
      ws.send(JSON.stringify({ type: 'ready', seconds: 180 }))
      ws.send(JSON.stringify({ type: 'readingPdf' }))
    })
  })
  await page.getByRole('button', { name: 'Open voice mode' }).click()
  const image = page.getByRole('combobox', { name: 'รูปภาพ' })
  await expect(image).toHaveValue('b')
  await expect(image.locator('option')).toHaveCount(3)
  await image.selectOption('a')
  await page.getByRole('button', { name: 'ยอมรับและเริ่มคุย' }).click()
  await expect(page.getByText('กำลังอ่าน PDF…')).toBeVisible()
})
