export type Session = {
  mode: 'demo' | 'live'
  model: string
  models: string[]
  geminiModel?: string
  liveVoice?: boolean
  openRouter?: Record<string, { image: boolean }>
}

export type AuthUser = {
  id: string
  email: string
  provider: 'email' | 'google'
  emailVerified?: boolean
}

export type AuthBootstrap = {
  emailLinks?: boolean
  user: AuthUser | null
  googleClientId: string | null
  googleNonce: string | null
}

export type UserPreferences = {
  theme: 'dark' | 'light' | 'system'
  model: string
  voiceInputEnabled: boolean
  readAloudEnabled: boolean
  voiceName: string
  voiceRate: number
}

export type Profile = {
  displayName: string
  nickname: string
  customInstructions: string
}

export type UsageModel = {
  model: string
  requests: number
  requestLimit: number
  reservedTokens: number
  tokenLimit: number
}

export type Usage = {
  resetAt: string
  models: UsageModel[]
}

export type Project = {
  id: string
  name: string
}

export type ConversationSummary = {
  id: string
  title: string
  updatedAt: string
  pinned: boolean
  archived: boolean
  projectId: string | null
  temporary: boolean
}

export type Conversation = ConversationSummary & {
  messages: Message[]
}

export type Message = {
  voiceFileUntil?: string
  hadPdf?: boolean
  hadImage?: boolean
  id: string
  role: 'user' | 'assistant'
  content: string
  status: 'streaming' | 'completed' | 'stopped' | 'failed' | 'interrupted'
  createdAt: string
  model?: string
}

export type TurnEvent =
  | { type: 'accepted'; messageId: string; model?: string }
  | { type: 'delta'; text: string; model?: string }
  | { type: 'completed' | 'stopped'; model?: string }
  | {
      type: 'failed'
      detail: string
      scope?: 'model' | 'global'
      retryAfterSeconds?: number
      model?: string
    }

export type TurnReceipt = {
  messageId: string
  status: Message['status']
  model?: string
}
