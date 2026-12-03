/** The pinned embedding model (#1412 § Chosen model). A profile's `model` must equal it. */
export const VOICE_EMBEDDING_MODEL = 'speechbrain/spkrec-ecapa-voxceleb';
/** The model's output width; the VoiceProfile index is built for this, not EMBEDDINGS_DIM. */
export const VOICE_EMBEDDING_DIM = 192;
/** The consent text's version (#1403 § Consent); a row with another value is not consented. */
export const VOICE_CONSENT_VERSION = 'v1';
/**
 * The hand-off from an enrollment to the embedding (#1403, docs/features/89 §
 * Vector store): one job per profile, `{ profileId }`. Enqueued by the
 * enrollment route here and consumed by #1557's processor — a queue with no
 * consumer yet, which the health inventory names anyway so it cannot ship
 * unnamed.
 */
export const VOICE_QUEUE = 'voice';
