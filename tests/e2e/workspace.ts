import type { APIRequestContext } from '@playwright/test'

export async function bootstrapWorkspace(request: APIRequestContext): Promise<{
  headers: Record<string, string>
  session: { mode: string }
  user: { id: string; email: string; provider: 'email' | 'google' } | null
}> {
  const session = await request.get('/api/session')
  if (!session.ok()) throw new Error('The demo session could not be initialized.')
  const sessionInfo = await session.json() as { mode: string }
  const auth = await request.get('/api/auth')
  if (!auth.ok()) throw new Error('The auth workspace could not be loaded.')
  const result = await auth.json() as { user: { id: string; email: string; provider: 'email' | 'google' } | null }
  return { headers: { 'X-Workspace': result.user?.id ?? 'guest' }, session: sessionInfo, user: result.user }
}
