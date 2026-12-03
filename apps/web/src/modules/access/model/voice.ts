/**
 * The voice consent screen's pure rules (#1403, docs/features/89 § Consent):
 * which refusal becomes which copy, the 30–60 s bounds of a take, the states a
 * profile can be in, and the shape of the consent text.
 *
 * Nothing here calls the API or touches the DOM, so the model spec drives every
 * refusal and every state without mounting a component — the web vitest config
 * stubs `.vue` on purpose.
 */
import type { VoiceProfileResponse, VoiceProfileState, VoiceSettingsResponse } from '@knowledge/contracts'

/** A sample shorter than this cannot be stopped-and-sent; the server refuses it too, on purpose. */
export const VOICE_MIN_SECONDS = 30
/** The take ends itself here: more is more than the person agreed to hand over. */
export const VOICE_MAX_SECONDS = 60

/**
 * Every refusal the enrollment POST can carry in `details.reason`: the five
 * quality reasons `voice-quality.ts` throws, and the three the service answers
 * before a sample is read.
 */
export type VoiceRefusal =
  | 'sample-too-short'
  | 'sample-too-long'
  | 'sample-silent'
  | 'sample-clipped'
  | 'sample-unreadable'
  | 'sample-missing'
  | 'consent-version'
  | 'model-unavailable'

/** One key per reason, so a new reason cannot ship without copy and the screen never prints a raw kebab. */
const REFUSAL_KEY: Record<VoiceRefusal, string> = {
  'sample-too-short': 'profileSettings.voice.reason.sampleTooShort',
  'sample-too-long': 'profileSettings.voice.reason.sampleTooLong',
  'sample-silent': 'profileSettings.voice.reason.sampleSilent',
  'sample-clipped': 'profileSettings.voice.reason.sampleClipped',
  'sample-unreadable': 'profileSettings.voice.reason.sampleUnreadable',
  'sample-missing': 'profileSettings.voice.reason.sampleMissing',
  'consent-version': 'profileSettings.voice.reason.consentVersion',
  'model-unavailable': 'profileSettings.voice.reason.modelUnavailable',
}

/** Whether the API's `reason` is one of the refusals this screen has its own sentence for. */
export function isVoiceRefusal(reason: unknown): reason is VoiceRefusal {
  return typeof reason === 'string' && reason in REFUSAL_KEY
}

/** The catalogue key for a refusal; anything unrecognised reads as the generic one rather than as a kebab. */
export function voiceReasonKey(reason: unknown): string {
  return isVoiceRefusal(reason) ? REFUSAL_KEY[reason] : 'profileSettings.voice.reason.unknown'
}

/**
 * A take's bounds from its wall-clock seconds. Stop becomes available at 30 s —
 * a shorter take could only be refused, and there is no reason to send it and
 * wait for the server to say what the page already knows — and the take ends
 * itself at 60 s. The upload path has no such bounds: the browser cannot read
 * an arbitrary file's duration, so the server's 422 is that refusal.
 */
export function takeBounds(seconds: number): { canStop: boolean; atLimit: boolean } {
  return { canStop: seconds >= VOICE_MIN_SECONDS, atLimit: seconds >= VOICE_MAX_SECONDS }
}

/** An `ApiRequestError`'s status; 0 for anything that never reached the server, so a network failure is not a 404. */
function statusOf(error: unknown): number {
  const status = (error as { status?: unknown } | null | undefined)?.status
  return typeof status === 'number' ? status : 0
}

/**
 * The person's routes answer a bare 404 while either gate is off, and that is
 * "not offered here", not a failure: the section renders nothing. Every other
 * error is real and gets a retry line — a biometric switch that silently
 * disappears reads as "I enrolled and it is gone".
 */
export function isNotOffered(error: unknown): boolean {
  return statusOf(error) === 404
}

/**
 * The wire wraps the state: `GET /v1/me/voice-profile` answers `{ profile }`.
 * Reading the envelope as the state leaves every field undefined — which reads
 * as "withdrawn" rather than as a bug, so the unwrap has one home.
 */
export function voiceStateOf(response: VoiceProfileResponse | null | undefined): VoiceProfileState | undefined {
  return response?.profile
}

/** A live consent: the row exists and is not withdrawn. */
export function voiceEnrolled(profile: VoiceProfileState | null | undefined): boolean {
  return profile?.enrolled === true
}

/** A withdrawn consent: the row is kept as the record and carries the date it happened. */
export function voiceWithdrawn(profile: VoiceProfileState | null | undefined): boolean {
  return profile != null && !profile.enrolled && profile.revokedAt !== null
}

/** The effective admin switch: the deployment's ceiling and the stored policy both on. */
export function voiceEnabled(settings: VoiceSettingsResponse | null | undefined): boolean {
  return settings != null && settings.ceilingEnabled && settings.voiceProfiles === 'allow'
}

/** One paragraph of the consent text: the `**…**` lead-in, split off, and the body that may hold code spans. */
export interface ConsentParagraph {
  lead: string | null
  body: string
}

/**
 * The consent text as paragraphs. The catalogue keeps it as one JSON value with
 * `\n\n` between blocks — one versioned string, not a list a translator can
 * disagree with — and the page draws the blocks, with the bold lead-in split
 * off its first one.
 */
export function consentParagraphs(text: string): ConsentParagraph[] {
  return text
    .split('\n\n')
    .map((raw) => {
      // The separator after `**` is kept: it is what puts a space between the bold lead-in and the body on screen.
      const match = /^\*\*(.+?)\*\*/.exec(raw)
      return match ? { lead: match[1]!, body: raw.slice(match[0].length) } : { lead: null, body: raw }
    })
    .filter((paragraph) => paragraph.lead !== null || paragraph.body.length > 0)
}
