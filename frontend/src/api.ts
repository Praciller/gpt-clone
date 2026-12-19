import type { Conversation, ConversationSummary, Profile, Project, Session, TurnEvent, TurnReceipt, Usage } from './types'

export class ApiError extends Error {
  status: number
  scope?: 'model' | 'global'
  retryAfterSeconds?: number
  model?: string

  constructor(
    message: string,
    status: number,
    metadata?: { scope?: 'model' | 'global'; retryAfterSeconds?: number; model?: string },
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.scope = metadata?.scope
    this.retryAfterSeconds = metadata?.retryAfterSeconds
    this.model = metadata?.model
  }
}

async function errorFrom(response: Response): Promise<ApiError> {
  try {
    const body = (await response.json()) as {
      detail?: unknown
      scope?: unknown
      retryAfterSeconds?: unknown
      model?: unknown
    }
    const retryHeader = response.headers.get('Retry-After')
    const retryAfterSeconds = typeof body.retryAfterSeconds === 'number'
      ? body.retryAfterSeconds
      : retryHeader && Number.isFinite(Number(retryHeader)) ? Number(retryHeader) : undefined
    const detail = typeof body.detail === 'string' && body.detail.trim()
      ? body.detail
      : `The request could not be completed (${response.status}).`
    return new ApiError(detail, response.status, {
      scope: body.scope === 'model' || body.scope === 'global' ? body.scope : undefined,
      retryAfterSeconds,
      model: typeof body.model === 'string' ? body.model : undefined,
    })
  } catch {
    return new ApiError(`The request could not be completed (${response.status}).`, response.status)
  }
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  })
  if (!response.ok) throw await errorFrom(response)
  if (response.status === 204) return undefined as T
  return (await response.json()) as T
}

export const api = {
  getSession: () => requestJson<Session>('/api/session'),
  getProfile: () => requestJson<Profile>('/api/profile'),
  updateProfile: (patch: Partial<Profile>) => requestJson<Profile>('/api/profile', {
    method: 'PATCH',
    body: JSON.stringify(patch),
  }),
  getUsage: () => requestJson<Usage>('/api/usage'),
  getConversations: (query = '', archived = false) => {
    const params = new URLSearchParams()
    if (query) params.set('q', query)
    if (archived) params.set('archived', 'true')
    const suffix = params.size ? `?${params.toString()}` : ''
    return requestJson<{ conversations: ConversationSummary[] }>(`/api/conversations${suffix}`)
  },
  createConversation: (options: { projectId?: string; temporary?: boolean } = {}) =>
    requestJson<ConversationSummary>('/api/conversations', {
      method: 'POST',
      body: JSON.stringify(options),
    }),
  getConversation: (id: string) =>
    requestJson<Conversation>(`/api/conversations/${encodeURIComponent(id)}`),
  updateConversation: (id: string, patch: Partial<Pick<ConversationSummary, 'title' | 'pinned' | 'archived' | 'projectId'>>) =>
    requestJson<ConversationSummary>(`/api/conversations/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteConversation: (id: string) =>
    requestJson<void>(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getProjects: () => requestJson<{ projects: Project[] }>('/api/projects'),
  createProject: (name: string) => requestJson<Project>('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ name }),
  }),
  updateProject: (id: string, name: string) => requestJson<Project>(`/api/projects/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ name }),
  }),
  deleteProject: (id: string) => requestJson<void>(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  deleteSession: () => requestJson<void>('/api/session', { method: 'DELETE' }),
  exportData: () => fetch('/api/export', { credentials: 'same-origin' }).then(async (response) => {
    if (!response.ok) throw await errorFrom(response)
    return response.blob()
  }),
  stopConversation: (id: string) =>
    requestJson<void>(`/api/conversations/${encodeURIComponent(id)}/stop`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  startTurn: async (
    id: string,
    payload: { clientTurnId: string; content: string; model?: string } | { clientTurnId: string; regenerate: true; model?: string },
    signal: AbortSignal,
  ) => {
    const response = await fetch(`/api/conversations/${encodeURIComponent(id)}/turns`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream, application/json' },
      body: JSON.stringify(payload),
      signal,
    })
    if (!response.ok) throw await errorFrom(response)
    const contentType = response.headers.get('content-type') ?? ''
    if (contentType.includes('application/json')) {
      return (await response.json()) as TurnReceipt
    }
    if (!response.body) throw new Error('The response stream was empty. Please try again.')
    return response
  },
}

export async function readEventStream(
  response: Response,
  onEvent: (event: TurnEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (!response.body) throw new Error('The response stream was empty. Please try again.')

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let dataLines: string[] = []
  let terminalEventReceived = false
  let aborted = signal?.aborted ?? false
  const cancelReader = () => {
    aborted = true
    void reader.cancel().catch(() => {})
  }

  if (signal) {
    if (aborted) cancelReader()
    else signal.addEventListener('abort', cancelReader, { once: true })
  }

  const dispatch = () => {
    if (dataLines.length === 0) return
    const data = dataLines.join('\n')
    dataLines = []
    const event = JSON.parse(data) as TurnEvent
    onEvent(event)
    terminalEventReceived = event.type === 'completed' || event.type === 'stopped' || event.type === 'failed'
  }

  const consumeLine = (line: string) => {
    if (line === '') {
      dispatch()
      return
    }
    if (line.startsWith(':')) return
    if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
  }

  try {
    while (true) {
      if (aborted) return
      const { value, done } = await reader.read()
      if (aborted) return
      buffer += decoder.decode(value, { stream: !done })
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        consumeLine(buffer.slice(0, newline).replace(/\r$/, ''))
        buffer = buffer.slice(newline + 1)
        if (terminalEventReceived) {
          await reader.cancel().catch(() => {})
          return
        }
        newline = buffer.indexOf('\n')
      }
      if (done) break
    }

    if (!aborted) {
      if (buffer) consumeLine(buffer.replace(/\r$/, ''))
      if (!aborted) dispatch()
    }
  } finally {
    signal?.removeEventListener('abort', cancelReader)
    if (aborted) await reader.cancel().catch(() => {})
    try { reader.releaseLock() } catch { /* The stream may already be closed. */ }
  }
}
