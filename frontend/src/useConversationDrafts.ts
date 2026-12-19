import { useCallback, useRef, useState } from 'react'

type Ref<T> = { current: T }
type DraftUpdate = string | ((current: string) => string)

function keyFor(conversationId: string | null) {
  return conversationId ?? '__new_chat__'
}

export function useConversationDrafts(activeIdRef: Ref<string | null>, inputRef: Ref<HTMLTextAreaElement | null>) {
  const [draft, setDraft] = useState('')
  const draftRef = useRef('')
  const draftsRef = useRef(new Map<string, string>())

  const setDraftForConversation = useCallback((conversationId: string | null, next: DraftUpdate) => {
    const key = keyFor(conversationId)
    const current = activeIdRef.current === conversationId ? draftRef.current : draftsRef.current.get(key) ?? ''
    const value = typeof next === 'function' ? next(current) : next
    draftsRef.current.set(key, value)
    if (activeIdRef.current === conversationId) {
      draftRef.current = value
      setDraft(value)
    }
  }, [activeIdRef])

  const setCurrentDraft = useCallback((next: DraftUpdate) => {
    setDraftForConversation(activeIdRef.current, next)
  }, [activeIdRef, setDraftForConversation])

  const activateDraft = useCallback((nextConversationId: string | null) => {
    draftsRef.current.set(keyFor(activeIdRef.current), draftRef.current)
    const next = draftsRef.current.get(keyFor(nextConversationId)) ?? ''
    draftRef.current = next
    setDraft(next)
    return next
  }, [activeIdRef])

  const getDraftForConversation = useCallback((conversationId: string | null) => (
    activeIdRef.current === conversationId ? draftRef.current : draftsRef.current.get(keyFor(conversationId)) ?? ''
  ), [activeIdRef])

  const restoreDraft = useCallback((conversationId: string | null, content: string) => {
    const key = keyFor(conversationId)
    const existing = activeIdRef.current === conversationId ? draftRef.current : draftsRef.current.get(key) ?? ''
    if (existing) return
    setDraftForConversation(conversationId, content)
    if (activeIdRef.current === conversationId && inputRef.current) inputRef.current.style.height = '0px'
  }, [activeIdRef, inputRef, setDraftForConversation])

  const clearConversationDraft = useCallback((conversationId: string) => {
    draftsRef.current.delete(keyFor(conversationId))
  }, [])

  return { draft, setCurrentDraft, setDraftForConversation, activateDraft, getDraftForConversation, restoreDraft, clearConversationDraft }
}
