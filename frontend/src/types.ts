export type Session = {
  mode: 'demo' | 'live'
  model: string
  models: string[]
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
