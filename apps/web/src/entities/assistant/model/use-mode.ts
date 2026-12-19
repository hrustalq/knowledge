import { useStorage } from '@vueuse/core'
import type { AssistantChatMode } from '@knowledge/contracts'

// The persisted default for new chats. Each open conversation owns its mode.
export const assistantMode = useStorage<AssistantChatMode>('kn_assistant_mode', 'ask')
