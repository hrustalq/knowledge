/** The pinned embedding model (#1412 § Chosen model). A profile's `model` must equal it. */
export const VOICE_EMBEDDING_MODEL = 'speechbrain/spkrec-ecapa-voxceleb';
/** The model's output width; the VoiceProfile index is built for this, not EMBEDDINGS_DIM. */
export const VOICE_EMBEDDING_DIM = 192;
/** The consent text's version (#1403 § Consent); a row with another value is not consented. */
export const VOICE_CONSENT_VERSION = 'v1';
/**
 * The exported graph, as `Dockerfile.api`'s `voice-model` stage writes it
 * (#1412 § Appendix) and as `VOICE_MODEL_DIR` finds it under `apps/api/models`.
 */
export const VOICE_MODEL_FILE = 'ecapa.onnx';
/**
 * The graph's fp32 weights, an ONNX external-data file: ORT resolves it by the
 * model path, so it sits in the same directory and both files are required.
 */
export const VOICE_MODEL_DATA_FILE = 'ecapa.onnx.data';
/**
 * The one-voice floor: the cosine two halves of one enrollment sample must
 * reach. Measured on the probe's nine clips (#1412 § Appendix) through the
 * exported graph, halves of ≈10 s each: the lowest same-speaker half-cosine was
 * **0.7835** (`ru_chulsky_a`) and the highest different-speaker one — the first
 * half of one speaker spliced onto the second half of another — was **0.2842**.
 * The gap is 0.4993, and this constant sits on its middle (0.534), rounded to
 * 0.53. A sample below it holds more than one voice and is refused with
 * `multiple-voices` rather than embedded.
 */
export const VOICE_SINGLE_VOICE_MIN = 0.53;
/**
 * The hand-off from an enrollment to the embedding (#1403, docs/features/89 §
 * Vector store): one job per profile, `{ profileId, key }`. Enqueued by the
 * enrollment route and consumed by `VoiceProcessor`; the key is the sample
 * object the route just wrote, because the extension is not stored on the row.
 */
export const VOICE_QUEUE = 'voice';
/**
 * The most audio one diarized label's sample may hold (#1561, docs/features/89
 * § Chosen model): the model was measured on 20.000 s clips, so a different cap
 * would silently change what it sees. A constant, not env, for that reason.
 */
export const SPEAKER_SAMPLE_SECONDS = 20;
/**
 * The most turns one label's sample is built from (#1561): each turn is one
 * ffmpeg cut, and the plan bounds the work a matching run does per label.
 */
export const SPEAKER_SAMPLE_MAX_TURNS = 8;
