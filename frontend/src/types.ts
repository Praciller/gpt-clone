export type Session = {
  mode: 'demo' | 'live'
  model: string
  models: string[]
}

export type ConversationSummary = {
  id: string
  title: string
  updatedAt: string
}

export type Message = {
  id: string
  role: 'user' | 'assistant'
  content: string
  status: 'streaming' | 'completed' | 'stopped' | 'failed' | 'interrupted'
  createdAt: string
  model?: string
}

export type Conversation = ConversationSummary & {
  messages: Message[]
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
