import type { AssistantThreadSummary } from '@knowledge/contracts'

// A preview can contain private text from either side of the conversation.
export function threadLabel(thread: AssistantThreadSummary, untitled: string): string {
  return thread.title ?? untitled
}
