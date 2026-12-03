/** The pinned embedding model (#1412 § Chosen model). A profile's `model` must equal it. */
export const VOICE_EMBEDDING_MODEL = 'speechbrain/spkrec-ecapa-voxceleb';
/** The model's output width; the VoiceProfile index is built for this, not EMBEDDINGS_DIM. */
export const VOICE_EMBEDDING_DIM = 192;
/** The consent text's version (#1403 § Consent); a row with another value is not consented. */
export const VOICE_CONSENT_VERSION = 'v1';
