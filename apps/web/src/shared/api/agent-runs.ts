import { useApiMutation } from './queries'

/** One manual launch mutation across the palette, agent roster and coverage findings. */
export function useStartAgentRun() {
  return useApiMutation('post', '/v1/ai/agents/{key}/run', {
    invalidates: () => [['/v1/ai/agents'], ['/v1/ai/agents/runs']],
  })
}
