import { describe, expect, it } from 'vitest'
import type { VoiceProfileState, VoiceSettingsResponse } from '@knowledge/contracts'
import en from '@/shared/i18n/messages/en.json'
import ru from '@/shared/i18n/messages/ru.json'
import {
  VOICE_MAX_SECONDS,
  VOICE_MIN_SECONDS,
  consentParagraphs,
  isNotOffered,
  isVoiceRefusal,
  takeBounds,
  voiceEnabled,
  voiceEnrolled,
  voiceReasonKey,
  voiceStateOf,
  voiceWithdrawn,
  type VoiceRefusal,
} from './voice'

/** The three states the person's route can answer, as the wire spells them. */
const notEnrolled: VoiceProfileState = { enrolled: false, consentVersion: 'v1', sampleCount: 0, consentedAt: null, revokedAt: null }
const enrolled: VoiceProfileState = {
  enrolled: true,
  consentVersion: 'v1',
  sampleCount: 1,
  consentedAt: '2026-12-01T10:00:00.000Z',
  revokedAt: null,
}
const withdrawn: VoiceProfileState = {
  enrolled: false,
  consentVersion: 'v1',
  sampleCount: 1,
  consentedAt: '2026-12-01T10:00:00.000Z',
  revokedAt: '2026-12-02T09:00:00.000Z',
}

function settings(over: Partial<VoiceSettingsResponse> = {}): VoiceSettingsResponse {
  return { workspaceId: 'w1', voiceProfiles: 'allow', ceilingEnabled: true, enabled: true, enrolledCount: 0, ...over }
}

function resolves(catalogue: Record<string, unknown>, key: string): boolean {
  let node: unknown = catalogue
  for (const part of key.split('.')) {
    if (node === null || typeof node !== 'object') return false
    node = (node as Record<string, unknown>)[part]
  }
  return typeof node === 'string'
}

describe('the refusal map', () => {
  const reasons: VoiceRefusal[] = [
    'sample-too-short',
    'sample-too-long',
    'sample-silent',
    'sample-clipped',
    'sample-unreadable',
    'sample-missing',
    'consent-version',
    'model-unavailable',
  ]

  it('gives every reason the API can send its own line, in both catalogues', () => {
    const keys = reasons.map((reason) => {
      expect(isVoiceRefusal(reason), reason).toBe(true)
      return voiceReasonKey(reason)
    })
    // One key each: a copy-paste that pointed two reasons at one sentence would pass a mere "not unknown".
    expect(new Set(keys).size).toBe(reasons.length)
    expect(keys).not.toContain('profileSettings.voice.reason.unknown')
    for (const key of keys) {
      expect(resolves(en as Record<string, unknown>, key), `en ${key}`).toBe(true)
      expect(resolves(ru as Record<string, unknown>, key), `ru ${key}`).toBe(true)
    }
  })

  it('never puts a raw kebab or an empty line on screen for anything else', () => {
    for (const reason of [undefined, null, 'boom', 'sample-too-short-but-worse']) {
      expect(isVoiceRefusal(reason)).toBe(false)
      expect(voiceReasonKey(reason)).toBe('profileSettings.voice.reason.unknown')
      // The fallback is copy, not the reason the server sent — and it exists in both catalogues.
      expect(voiceReasonKey(reason)).not.toContain('boom')
      expect(resolves(en as Record<string, unknown>, voiceReasonKey(reason)), 'en unknown').toBe(true)
      expect(resolves(ru as Record<string, unknown>, voiceReasonKey(reason)), 'ru unknown').toBe(true)
    }
  })
})

describe('the recording bounds', () => {
  it('opens Stop at 30 s and ends the take at 60, so 29 cannot be sent and 61 never happens', () => {
    expect(VOICE_MIN_SECONDS).toBe(30)
    expect(VOICE_MAX_SECONDS).toBe(60)
    expect(takeBounds(0)).toEqual({ canStop: false, atLimit: false })
    expect(takeBounds(29)).toEqual({ canStop: false, atLimit: false })
    expect(takeBounds(30)).toEqual({ canStop: true, atLimit: false })
    expect(takeBounds(60)).toEqual({ canStop: true, atLimit: true })
    expect(takeBounds(61)).toEqual({ canStop: true, atLimit: true })
  })
})

describe('the 404-vs-error split', () => {
  it('reads a bare 404 as "not offered here", because either gate off hides the whole feature', () => {
    expect(isNotOffered({ status: 404 })).toBe(true)
  })

  it('treats every other failure as real — a network failure is not a missing feature', () => {
    expect(isNotOffered({ status: 500 })).toBe(false)
    expect(isNotOffered({ status: 403 })).toBe(false)
    expect(isNotOffered({ status: 0 })).toBe(false)
    expect(isNotOffered(null)).toBe(false)
    expect(isNotOffered(undefined)).toBe(false)
    expect(isNotOffered(new Error('offline'))).toBe(false)
    expect(isNotOffered('404')).toBe(false)
  })
})

describe('the profile states', () => {
  it('unwraps the response envelope first: `{ profile }` is not the state, and reading it as one reads as withdrawn', () => {
    expect(voiceStateOf({ profile: enrolled })).toBe(enrolled)
    expect(voiceStateOf({ profile: notEnrolled })).toBe(notEnrolled)
    expect(voiceStateOf(undefined)).toBeUndefined()
    expect(voiceEnrolled(voiceStateOf({ profile: enrolled }))).toBe(true)
    expect(voiceWithdrawn(voiceStateOf({ profile: notEnrolled }))).toBe(false)
  })

  it('names the three the route can answer, and none of them twice', () => {
    expect(voiceEnrolled(enrolled)).toBe(true)
    expect(voiceWithdrawn(enrolled)).toBe(false)

    expect(voiceEnrolled(notEnrolled)).toBe(false)
    expect(voiceWithdrawn(notEnrolled)).toBe(false)

    // Withdrawn keeps the row and its date: not enrolled, and not "never enrolled".
    expect(voiceEnrolled(withdrawn)).toBe(false)
    expect(voiceWithdrawn(withdrawn)).toBe(true)

    expect(voiceEnrolled(undefined)).toBe(false)
    expect(voiceWithdrawn(undefined)).toBe(false)
  })
})

describe('the admin state', () => {
  it('is on only when the ceiling and the stored policy are both on, which is what the API answers as enabled', () => {
    expect(voiceEnabled(settings())).toBe(true)
    expect(voiceEnabled(settings({ voiceProfiles: null, enabled: false }))).toBe(false)
    // The stored choice survives the ceiling; nothing is enabled by storing alone.
    expect(voiceEnabled(settings({ ceilingEnabled: false, enabled: false }))).toBe(false)
    expect(voiceEnabled(undefined)).toBe(false)
  })
})

describe('the consent text', () => {
  it('is one versioned paragraph with the bold lead-in and the model name in a code span', () => {
    const [paragraph, ...rest] = consentParagraphs(en.profileSettings.voice.consent.text)
    expect(rest).toEqual([])
    expect(paragraph!.lead).toBe('Voice recognition.')
    expect(paragraph!.body.startsWith(' You can let this workspace recognise your voice')).toBe(true)
    expect(paragraph!.body).toContain('`speechbrain/spkrec-ecapa-voxceleb`')
  })

  it('has its ru twin of the same shape, one version for both', () => {
    const [paragraph, ...rest] = consentParagraphs(ru.profileSettings.voice.consent.text)
    expect(rest).toEqual([])
    expect(paragraph!.lead).toBe('Распознавание голоса.')
    expect(paragraph!.body).toContain('`speechbrain/spkrec-ecapa-voxceleb`')
  })

  it('has a ru form for 2–4 and for 5+, so two enrolled members never read «2 участников»', () => {
    // The russian rule picks form 0/1/2/3 for 0/1/2–4/5+; three forms would put 2–4 on the 5+ copy.
    for (const value of [ru.profileSettings.voice.samples, ru.features.voice.count]) {
      expect(value.split(' | ')).toHaveLength(4)
    }
    expect(ru.features.voice.count.split(' | ')[2]).toContain('участника')
    expect(ru.features.voice.count.split(' | ')[3]).toContain('участников')
  })

  it('splits on a blank line, so a text with more than one block renders as more than one paragraph', () => {
    const paragraphs = consentParagraphs('**Voice recognition.** One.\n\nTwo.')
    expect(paragraphs).toEqual([
      { lead: 'Voice recognition.', body: ' One.' },
      { lead: null, body: 'Two.' },
    ])
  })
})
