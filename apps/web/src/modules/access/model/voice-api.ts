/**
 * The voice calls the query builder cannot express (#1403, docs/features/89 §
 * Consent): the multipart enrollment, the two delete shapes, and the admin's
 * PUT. The reads go through `apiQueryOptions` in the components, like every
 * other read in this app — that is where the query key and the abort signal
 * come from.
 *
 * The enrollment POST is `multipart/form-data` and goes through `http` rather
 * than `api.post`: that route's typed body is the JSON DTO, so the typed client
 * would serialise a `File` as JSON. Axios writes the boundary itself (setting
 * `Content-Type` by hand loses it), and the shared interceptors carry the
 * session, CSRF header, locale and trace id unchanged.
 *
 * The sample lives for one request: it is a `File` built at stop, handed to
 * `enrollVoice` and dropped. Nothing here stores it or keeps a URL.
 */
import type { VoiceProfileResponse, VoiceProfilesPolicy, VoiceSettingsResponse } from '@knowledge/contracts'
import { api } from '@/shared/api/client'
import { http } from '@/shared/api/http'

/** Enroll, or re-enroll in place: one sample and the consent version the screen showed. */
export async function enrollVoice(workspaceId: string, file: File, consentVersion: string): Promise<VoiceProfileResponse> {
  const form = new FormData()
  form.append('file', file)
  form.append('consentVersion', consentVersion)
  const { data } = await http.post<VoiceProfileResponse>('/v1/me/voice-profile', form, { params: { workspaceId } })
  return data
}

/**
 * Withdraw (`withdraw`) keeps the revoked row as the consent record; `delete`
 * removes the row and the vector. Neither is an admin's act — the route takes
 * the person from the session.
 */
export async function revokeVoice(workspaceId: string, mode: 'withdraw' | 'delete'): Promise<void> {
  await api.delete('/v1/me/voice-profile', { query: mode === 'withdraw' ? { workspaceId, mode } : { workspaceId } })
}

/** Admin-only write; the answer is the new state, and the switch shows it rather than what was clicked. */
export function saveVoiceSettings(workspaceId: string, voiceProfiles: VoiceProfilesPolicy): Promise<VoiceSettingsResponse> {
  return api.put('/v1/workspaces/{id}/voice-settings', { path: { id: workspaceId }, body: { voiceProfiles } })
}
