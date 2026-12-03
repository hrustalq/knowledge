/**
 * The person's own voice profile in one workspace (#1403, docs/features/89 §
 * Consent). A contract named `VoiceProfile` would collide with the Prisma
 * model at every import site — `VoiceProfile` is the row, `VoiceProfileState`
 * is what the wire may say about it — so the two names stay apart.
 *
 * Nothing here can carry an embedding: the vector lives in ArcadeDB and never
 * leaves it (docs/features/89 § Voice profiles), and this type is the whole
 * answer of every route in the group.
 */

/** *GET /v1/me/voice-profile*: the person's own profile in one workspace. Never the embedding. */
export interface VoiceProfileState {
  /** A consent record exists and is not withdrawn. The vector lands asynchronously (#1557). */
  enrolled: boolean;
  /** The deployed VOICE_CONSENT_VERSION — what a new enrollment must echo. */
  consentVersion: string;
  sampleCount: number;
  consentedAt: string | null;
  revokedAt: string | null;
}
export interface VoiceProfileResponse { profile: VoiceProfileState }
