import type { AuthBootstrap, Conversation, ConversationSummary, Profile, Project, Session, TurnEvent, TurnReceipt, Usage, UserPreferences } from './types'

let activeWorkspace: string | null = null

function isBootstrapRequest(path: string, method: string) {
  return (path === '/api/session' && method === 'GET') || path === '/api/auth' || path.startsWith('/api/auth/')
}

async function fetchApi(path: string, init: RequestInit = {}) {
  const method = (init.method ?? 'GET').toUpperCase()
  const headers = new Headers(init.headers)
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  if (!isBootstrapRequest(path, method)) {
    if (!activeWorkspace) throw new Error('The account is still loading. Please try again.')
    headers.set('X-Workspace', activeWorkspace)
  }
  return fetch(path, { credentials: 'same-origin', ...init, headers })
}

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
    if (response.status === 409 && detail === 'Workspace changed. Reload to continue.') {
      activeWorkspace = null
      window.location.replace('/')
    }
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
  const response = await fetchApi(path, init)
  if (!response.ok) throw await errorFrom(response)
  if (response.status === 204) return undefined as T
  return (await response.json()) as T
}

export const api = {
  setWorkspace: (workspace: string) => { activeWorkspace = workspace },
  clearWorkspace: () => { activeWorkspace = null },
  getSession: () => requestJson<Session>('/api/session'),
  getAuth: () => requestJson<AuthBootstrap>('/api/auth'),
  requestEmailLink: (email: string, purpose: 'verify' | 'reset') =>
    requestJson<void>('/api/auth/email/request', {
      method: 'POST', body: JSON.stringify({ email, purpose }),
    }),
  confirmEmailLink: (token: string, purpose: 'verify' | 'reset', password: string) =>
    requestJson<void>('/api/auth/email/confirm', {
      method: 'POST', body: JSON.stringify({ token, purpose, password }),
    }),
  register: (email: string, password: string) => requestJson<void>('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  }),
  login: (email: string, password: string) => requestJson<void>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  }),
  loginWithGoogle: (credential: string) => requestJson<void>('/api/auth/google', {
    method: 'POST',
    body: JSON.stringify({ credential }),
  }),
  logout: () => requestJson<void>('/api/auth/logout', {
    method: 'POST',
    body: JSON.stringify({}),
  }),
  getPreferences: () => requestJson<UserPreferences>('/api/preferences'),
  updatePreferences: (patch: Partial<UserPreferences>) => requestJson<UserPreferences>('/api/preferences', {
    method: 'PATCH',
    body: JSON.stringify(patch),
  }),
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
  exportData: () => fetchApi('/api/export').then(async (response) => {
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
    payload: { clientTurnId: string; content: string; model?: string; image?: string; pdf?: string; geminiConsent?: boolean; keepForVoice?: boolean } | { clientTurnId: string; regenerate: true; model?: string; geminiConsent?: boolean },
    signal: AbortSignal,
  ) => {
    const response = await fetchApi(`/api/conversations/${encodeURIComponent(id)}/turns`, {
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

export function broadcastAuthChange() {
  const token = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random()}`
  localStorage.setItem('luma-auth-change', token)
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
