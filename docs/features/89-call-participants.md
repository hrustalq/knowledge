# 89 — Call participants: who spoke in a recording

Issues [#1412](https://github.com/hrustalq/knowledge/issues/1412) and
[#1411](https://github.com/hrustalq/knowledge/issues/1411), phase 0 of
[#1401](https://github.com/hrustalq/knowledge/issues/1401) (milestone
[Call participants #13](https://github.com/hrustalq/knowledge/milestone/13)); umbrella
[#1400](https://github.com/hrustalq/knowledge/issues/1400).

This is the milestone's phase-0 decision record. #1412 fixes the speaker-embedding model and where a voice vector
lives, with measured numbers; #1411 completes the evidence ladder, the participant shape, consent and the deletion
matrix.

## What

A memo's transcript says **when** each voice speaks and never **who** it is. `stitchTranscript` numbers the voices a
diarizer separated (`Speaker 1`, `Участник 1`), and matching them to people is the uploader's manual act —
`memos.speakers`, `resolveSpeakers` (doc [68](68-memos.md) § Who the speakers are). This feature adds participant
metadata, separate tracks and voice profiles so a recording can be labelled without that pass.

A profile only **suggests**: the evidence ladder and the line where `auto` begins are #1411's, and phase 5 measures
the false-identification budget that decides whether `auto` ships at all.

## The rule

> **A speaker is auto-matched only when the evidence is strong, and a wrong name is worse than "Speaker 2". Meeting
> metadata and separate tracks are used before voice; a voice profile exists only with its owner's explicit consent;
> and being named grants nothing — identification annotates a transcript, it never grants access or attributes an
> act.**

Four consequences, each of which the rest of this record implements:

- **Auto is a measured line, not a default.** A machine answer becomes `auto` only above `SPEAKER_AUTO_THRESHOLD` and
  `SPEAKER_AUTO_MARGIN`, and phase 5 sets both from a labelled corpus. Until then auto is off and a candidate is only
  `suggestedUserId` (§ Thresholds).
- **A wrong name is worse than "Speaker 2".** Every failure path keeps the numbered voice: no model, no vector, a
  stale profile or too little speech all answer the label the diarizer wrote, never a guess presented as a fact
  (§ Fallback).
- **Tracks and metadata come before voice.** A source that already says who attended — and, with separate tracks, who
  spoke — is cheaper and exact, and needs no biometric data at all (§ Evidence ladder, § Separate tracks).
- **Consent is the person's, and being named grants nothing.** A profile exists only after its owner opts in, in one
  workspace; a match annotates the transcript, never the ACL, and notifies nobody (#880's "being named grants
  nothing" stands).

## Evidence ladder

Four rungs, in the order they are read (#1400 § Decisions assumed). The first rung that yields a confident answer
wins; a lower rung only fills the labels a higher one did not resolve.

| rung | may produce | what it needs | what is stored | absent or wrong |
| --- | --- | --- | --- | --- |
| **source track** | a `metadata` match (`evidence: 'track'`) | a `tracks` manifest whose every `audioKey` is the caller's and sits under the memo's prefix; one track per speaker | `memos.tracks` (the manifest, so a retry resumes) and one `SpeakerMatch` per label | no manifest: the mixed file takes today's diarization path; a wrong mapping is the uploader's to correct, and a re-run replaces the machine array |
| **named transcript / participant metadata** | a `metadata` match (`evidence: 'metadata'`) | a provider roster, a track manifest, or a transcript whose segments already carry speaker names; a name that matches exactly one participant or member | `participants` (with `source: 'metadata'`) and the same `SpeakerMatch` shape | no metadata: the next rung; an ambiguous name (two members called the same) or a name matching nobody is a suggestion, never a match |
| **voice profile** | `auto` above the threshold and margin, `suggested` below them | a consenting member's active profile in the same workspace, and at least `SPEAKER_MIN_SECONDS` of voiced audio for the label | a `SpeakerMatch` with `evidence: 'voice'`, `confidence`, `margin` and `model` | no profile or too little speech: unknown; a wrong match is the costly error, which is why the threshold is measured (phase 5) and never guessed here |
| **transcript-context guess** | `suggested` only — never a match | what was said (a self-introduction, an address); an LLM or the label's own name | `suggestedUserId` on the speaker, never a `SpeakerMatch` row and never a stored `userId` | nothing said: no suggestion; a wrong guess costs a dismissal, not a false identification |

The rungs are not interchangeable, and three rules keep them apart:

- **A numbered voice is never remembered or guessed from a name.** `Speaker 1` in one recording is not `Speaker 1` in
  the next, so `isNumberedVoice` (`apps/api/src/memos/speakers.ts:22`) blocks the remembered and the name-derived
  suggestion for it (doc [68](68-memos.md) § Who the speakers are). A voice match is the only machine rung that may
  touch such a label, and it needs a profile.
- **The LLM guess is `suggestedUserId` only.** It is shown as a guess, used for nothing until a person confirms it,
  and never stored as a match (#1400's "the model never identifies a voice").
- **Never identify a non-consenting person, never cross a workspace, never turn a guest into a user.** A profile
  without an active consent is not read at all; the vector query carries the memo's workspace inside and outside the
  HNSW walk (§ Vector store); and a name from metadata stays `external: true` (§ Participants).

`resolveSpeakers` already implements the last three for the rungs it has: a numbered voice skips `earlier` and
`byName` (`speakers.ts:61-65`), a guess fills `suggestedUserId` alone, and `member()` drops anyone who is not a
member of the memo's workspace.

## Model

### Candidates

Four candidates, the ones #1412 names. Latency is one whole-clip forward pass on a 20.000 s, 16 kHz mono clip, mean
of three warm runs over nine clips; the cold figure is the first pass after the weights are loaded, and file I/O is
outside the timer. RSS is the probe process: peak, and what it settled at after the weights were loaded.

| model | dimension | weights licence | params / on-disk size | runtime | CPU latency, 20 s clip (cold / warm) | peak RSS | Russian same-speaker | Russian different-speaker | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `speechbrain/spkrec-ecapa-voxceleb` | 192 | Apache-2.0 | 20.8 M / 83.3 MB `embedding_model.ckpt` | PyTorch 2.15.0 + speechbrain 1.1.2, and ONNX Runtime 1.32.0 from the same weights | 0.145 s / 0.137 s (torch); 0.186 s / 0.168 s (ORT) | 903 MB peak, 448 MB loaded (torch); 877 / 228 (ORT) | 0.870 – 0.964 (3 pairs) | 0.102 – 0.240 (12 pairs) | **chosen** |
| `pyannote/wespeaker-voxceleb-resnet34-LM` | 256 | CC-BY-4.0 | 6.6 M / 26.6 MB `pytorch_model.bin` | PyTorch 2.15.0 + pyannote.audio 4.1.1 | 0.308 s / 0.304 s | 1037 MB peak, 553 MB loaded | 0.843 – 0.980 (3 pairs) | 0.031 – 0.224 (12 pairs) | rejected: 2.2× slower, a worse worst case, attribution required |
| `pyannote/embedding` | not readable | MIT (per the card) | — | — | — | — | — | — | not measurable here: `gated: auto`, and `Model.from_pretrained('pyannote/embedding')` answers `GatedRepoError: 401 Client Error … Access to model pyannote/embedding is restricted. You must have access to it and be authenticated to access it.` The repository is gated end to end — even its `config.yaml` and `README.md` return the same 401 — so not even the dimension could be read, and there is no HF token on this machine |
| gen-api (`embeddings`, `whisper`, `vibe-voice`, `voice-changer`, `minimax-voice-clone`, `kling-video-create-voice`) | — | vendor API | — | HTTP | — | — | — | — | no such network: `GET https://api.gen-api.ru/api/v1/networks` on 2026-12-03 lists **365** networks; the six above are the ones whose name or description mentions speech, and none returns a speaker embedding — `embeddings` is text, `whisper` is ASR, the other four synthesise or convert a voice. Nothing to integrate |

The two measurable candidates were both ungated, both downloaded without a token, and both ran on the same nine clips,
so their rows are comparable. `pyannote/embedding` is the least restrictive licence here (MIT) — and it is the only
candidate that cannot be measured on this machine at all.

### Method

Machine: MacBook, Apple M4 (10 cores, 4 performance), 16 GB, macOS 15.3.1 (24D70), arm64. Python 3.14.7 in a
throwaway venv created and filled with
`/opt/homebrew/bin/python3.14 -m venv venv && ./venv/bin/pip install torch torchaudio speechbrain pyannote.audio
onnx onnxruntime onnxscript`, which resolved to `torch 2.15.0`, `torchaudio 2.11.1`, `speechbrain 1.1.2`,
`pyannote.audio 4.1.1`, `onnx 1.23.2`, `onnxscript 0.7.2`, `onnxruntime 1.32.0`, `numpy 2.5.5`,
`soundfile 0.14.0`, with `ffmpeg 8.0.1`. No GPU was used.

Nine 20.000 s, 16 kHz mono PCM clips, all normalised to exactly 20 s (trimmed, or padded with silence when the
source was shorter):

| clip | speaker | language | provenance |
| --- | --- | --- | --- |
| `ru_milena_a`, `ru_milena_b` | Milena | ru | macOS `say -v Milena`, two different texts — the only Russian voice installed (`say -v '?'` lists exactly one `ru_RU`) |
| `ru_ponomarenko_a`, `ru_ponomarenko_b` | Hanna Ponomarenko | ru | LibriVox, *Чортова кукла* (Gippius), section 00 at 0:30 and 2:30 — public domain |
| `ru_chulsky_a`, `ru_chulsky_b` | Mark Chulsky | ru | LibriVox, same book, section 01 at 1:00 and 3:00 — public domain |
| `en_samantha_a`, `en_samantha_b` | Samantha | en | macOS `say -v Samantha`, two different texts |
| `en_daniel_a` | Daniel | en | macOS `say -v Daniel`, the first Samantha text |

The LibriVox readings are public domain by LibriVox's own terms — "all our recordings are public domain … anyone can
use all our recordings however they wish (even to sell them)" (`https://librivox.org/pages/public-domain/`) — and the
item's reader list names both readers (`https://archive.org/details/chortova_kukla_2211_librivox`). The two Russian
human speakers come from the same book and the same production, which is the control the TTS pairs cannot give: a
different speaker at the same recording quality. Nothing here is a recording of a person who did not publish it.

The three `say` voices are macOS's built-in synthetic voices, generated locally for this probe and never
redistributed: no third-party recording, no personal data, and so no public clip and no licence URL to cite — the
class of sample a probe may use without one.

The embedding is the **whole clip**, one vector per utterance: `EncoderClassifier.encode_batch` for speechbrain
(fbank → sentence mean-var normalisation → ECAPA-TDNN), `Inference(model, window="whole")` for pyannote. No VAD, no
window pooling, no score calibration — the product will embed an enrollment sample the same way, and phase 3 decides
how a short diarized turn is compared against it.

**The numbers are a floor, not a forecast.** Every clip is clean, full-band, single-voice and free of crosstalk;
three of the five speakers are synthetic and the other two read in a studio. A real call arrives compressed (Opus,
16–24 kbps), with overlap, echo, 3–10 s turns and background noise, and the same-speaker scores will fall while
different-speaker scores rise. Phase 5 measures real recordings before any threshold is trusted.

### Measured separation

Cosine between every pair of the nine embeddings, grouped by what the pair is. `n` is the number of pairs.

| group | n | ECAPA min / mean / max | WeSpeaker min / mean / max |
| --- | --- | --- | --- |
| same speaker, Russian | 3 | 0.870 / 0.905 / 0.964 | 0.843 / 0.912 / 0.980 |
| same speaker, English | 1 | 0.970 | 0.962 |
| different speaker, Russian | 12 | 0.102 / 0.167 / 0.240 | 0.031 / 0.129 / 0.224 |
| different speaker, English | 2 | 0.043 / 0.047 / 0.051 | 0.135 / 0.136 / 0.136 |
| different speaker, cross-language | 18 | −0.012 / 0.102 / 0.273 | −0.067 / 0.124 / **0.355** |
| **all same** | 4 | **0.870** / 0.921 / 0.970 | **0.843** / 0.925 / 0.980 |
| **all different** | 32 | −0.012 / 0.123 / **0.273** | −0.067 / 0.127 / **0.355** |
| **margin** (min same − max different) | | **0.597** | **0.488** |

Both models separate the two populations without a single overlap, which is the property phase 3 needs: at any
threshold between the two columns, no different-speaker pair in this set would be accepted. The margin is what
differs, and it differs in three places:

- **The worst negative.** ECAPA's highest different-speaker score is 0.273 — two synthetic voices, one Russian and
  one English. WeSpeaker puts the same pair at 0.355, and the gap is not an artefact of one clip: the four
  TTS-female cross-language pairs sit at 0.310–0.355 on WeSpeaker against 0.244–0.273 on ECAPA.
- **English.** Samantha vs Daniel is the cleanest negative available — two synthetic speakers of the same language
  and the same text — and ECAPA answers 0.043 where WeSpeaker answers 0.136, a factor of three.
- **Russian humans.** Here the two models are close and WeSpeaker is slightly better on the negatives: the closest
  Ponomarenko×Chulsky pair is 0.214 (ECAPA) against 0.087 (WeSpeaker), and the Russian-only margin is 0.630 against
  0.619. Neither number decides anything on its own, because both sit far below any plausible threshold.

What the set cannot say: two Russian speakers of the same sex and a similar timbre, a speaker recorded on two
different microphones, or a speaker who changes language. Phase 5 owns those.

### Chosen model

**`speechbrain/spkrec-ecapa-voxceleb`, 192 dimensions, Apache-2.0, run through ONNX Runtime in the worker process.**

It wins on the measurements above — the best overall margin (0.597 against 0.488), the lowest worst-case negative
(0.273 against 0.355), a three-fold better English negative, and 2.2× the throughput (137 ms against 304 ms per 20 s
clip on this CPU). The licence also differs: Apache-2.0 lets the artifact be baked into and redistributed with the
image on the condition that its notices are kept, where CC-BY-4.0 puts a visible credit to the model's authors in
front of the product.

Two things about the weights are worth stating at the point of the decision. The card's licence is Apache-2.0, but
both models are trained on VoxCeleb (YouTube-sourced, released for research) — a permissive weights licence does not
by itself answer whether a VoxCeleb-derived model may be used commercially. That is a question for the release gate,
not for this section, and it is the one reason the choice could be reopened without any measurement changing.

**How the worker calls it.** The worker is Node, inside the API image (`Dockerfile.api`: `ffmpeg` and `git`, no
Python). So the model ships as an ONNX graph and runs **in process** through `onnxruntime-node`, not as a Python
step:

- The export is a one-off developer step (`scripts/`, phase 2): wrap the three speechbrain modules — fbank →
  sentence mean-var normalisation → ECAPA-TDNN — in one `nn.Module` and `torch.onnx.export` it with a dynamic time
  axis. Measured here: one 712 KB graph plus an 83.4 MB fp32 external-data file, and the exported graph reproduced
  the PyTorch embedding at **cosine 1.000000 on all nine clips** — a parity check, not an approximation.
- Cost beside the Node worker: **+84 MB** in the runtime image, **one native npm dependency**, and a build stage
  that downloads the pinned weights and exports the graph (a few minutes per image build; `pnpm install` already
  needs the network, so this adds no new class of dependency). Nothing is fetched from huggingface.co at runtime —
  a deployment that cannot reach it must still recognise a voice.
- The alternative — spawning a Python sidecar — was rejected on cost: `torch` alone is 634 MB of site-packages, the
  image carries no Python at all, and a process hop reloads 448 MB of model state on every spawn (0.4 s from a warm
  disk, measured) instead of once per worker. ONNX gives up 31 ms per clip (168 ms against 137 ms) to remove all of
  that.
- Runtime numbers are from this laptop, not the Mac mini that serves production; phase 2 re-measures on the
  deployment's CPU before it sets any per-job budget.

**What changing it later costs.** The embedding is the only copy of a voice — the raw enrollment sample is deleted
after processing (#1403). A model or dimension change therefore cannot re-embed anyone: every profile is
**re-enrolled by its owner**, not migrated. That is why `voice_profiles` carries `model` and `dimension` (#1403): a
row whose pair does not match the deployed constant is stale, and matching must skip it rather than compare across
two embedding spaces. A new dimension also means a new HNSW index at that dimension (§ Vector store).

### Vector store

A new vertex type, **`VoiceProfile`**, beside `Chunk`, `ChatChunk`, `MemoryUnit` and `NoteChunk`, with its own HNSW
index at the model's dimension. It is not folded into an existing type: `VectorType` is a code union and
`ensureSchema()` builds its four text types at `EMBEDDINGS_DIM` (default 384, `apps/api/src/config/env.ts:82`) with
four explicit `ensureVectorIndex` calls (`graph.service.ts:427-430`) — a dimension that is not 192 — and
`ensureVectorIndex` **drops and rebuilds** an index whose dimension differs (`graph.service.ts:502-505`), so a shared
type would wreck the text index or be wrecked by it.

The DDL, in the shape `NOTE_CHUNK_DDL` already has (`graph.service.ts:306`):

```sql
CREATE VERTEX TYPE VoiceProfile IF NOT EXISTS
CREATE PROPERTY VoiceProfile.profileId IF NOT EXISTS STRING
CREATE PROPERTY VoiceProfile.workspaceId IF NOT EXISTS STRING
CREATE PROPERTY VoiceProfile.userId IF NOT EXISTS STRING
CREATE PROPERTY VoiceProfile.embedding IF NOT EXISTS ARRAY_OF_FLOATS
CREATE INDEX IF NOT EXISTS ON VoiceProfile (profileId) UNIQUE
CREATE INDEX IF NOT EXISTS ON VoiceProfile (workspaceId) NOTUNIQUE
CREATE INDEX IF NOT EXISTS ON VoiceProfile (embedding) LSM_VECTOR METADATA { dimensions: 192, similarity: 'COSINE' }
```

Phase 2 adds `'VoiceProfile'` to `VectorType` and calls `ensureVectorIndex('VoiceProfile', VOICE_EMBEDDING_DIM)`
**separately** from the `EMBEDDINGS_DIM` loop at `graph.service.ts:427-430` — the union member exists so that
`vectorIndexFits`, `readVectorIndexDimension` and the rebuild log line type-check, not so the loop builds it. Two
consequences to carry into that change:

- The log line inside `ensureVectorIndex` reads "`EMBEDDINGS_DIM` is N" (`graph.service.ts:503`). For this call the
  dimension is not `EMBEDDINGS_DIM`, so phase 2 rewords it to name the type's configured dimension; otherwise the
  first rebuild warning lies about its own cause.
- `ensureSchema` runs on the worker's boot, so an enrollment that lands before the worker has ever started finds no
  index. `CREATE INDEX` builds over rows already in the type, so the profile is picked up by the next boot —
  `ensureNoteChunks` is the precedent for a type that bootstraps its own index before its first write
  (`graph.service.ts:448-476`) and phase 2 may copy it if enrollment must work on a fresh deployment.

**One vector per profile**, keyed by `profileId` (the Postgres row's id), stamped `workspaceId` and `userId`. Nothing
a reader could show lives on it: the model, the sample count, the consent version and every ACL fact stay in PG,
which is the final say — the same split `ChatChunk` uses.

The search is the `ChatChunk` form (`graph.service.ts:830`), workspace prefilter inside the HNSW walk and the
workspace repeated outside as a defensive re-check:

```sql
SELECT profileId, userId, workspaceId, distance FROM (
  SELECT expand(vector.neighbors('VoiceProfile[embedding]', :queryVector, :k,
    { efSearch: 400, filter: (SELECT @rid FROM VoiceProfile WHERE workspaceId = :workspaceId) })))
WHERE workspaceId = :workspaceId
```

and the JS filters `r.workspaceId === workspaceId` again before returning, so a store that ignored the filter could
not hand back another tenant's profile. `k` is the number of candidates a caller wants (1–3); the beam is not the
point here — the filter collects a workspace's tens of profiles, not 6.7k chunks — so `VECTOR_EF_SEARCH` (400) is
simply carried as the `Math.max` the other call sites use.

Both halves of that query were measured on the pinned ArcadeDB (`26.11.1`, § Probe): a 192-d `LSM_VECTOR` index and
a 384-d one coexist in one database (`schema:types` reports `dimensions: 192` and `dimensions: 384`), and a `ws1`
query with `k = 2` returned only `ws1` profiles while the nearest vector of all — `p3`, in `ws2` — was excluded by
the filter rather than by the outer predicate.

**Deletion.** Postgres is the truth; the vector follows it.

- Delete or revoke: `DELETE FROM VoiceProfile WHERE profileId = :profileId AND workspaceId = :workspaceId`, then the
  `voice_profiles` row. The workspace predicate is not optional — a delete is the last place to start trusting an
  id (`graph.service.ts:793`). The statement is `DELETE FROM <type> WHERE …`, the form `deleteWorkspaceGraph` and
  `deleteChatChunks` already use; **`DELETE VERTEX VoiceProfile WHERE …` does not parse on this version** — it
  answers `CommandSQLParsingException: SQL syntax error at line 1, column 14: missing FROM at 'VoiceProfile'`
  (measured, § Probe).
- Vector first, then the row. A crash between the two leaves a profile with no vector, which can never match and is
  re-enrollable; the reverse order leaves a vector with no row, which is the state this decision calls a defect.
- Workspace teardown needs no new code path: phase 2 adds `'VoiceProfile'` to `WORKSPACE_VERTEX_TYPES`
  (`graph.service.ts:292`), and `deleteWorkspaceGraph` deletes every vertex carrying the workspace id. `voice_profiles`
  joins `WORKSPACE_TEARDOWN` as `'workspace'` in `workspace-teardown.inventory.ts`; that inventory's spec fails when
  a Prisma model is missing, so phase 2 cannot forget either half.
- Account deletion is the one operation that crosses workspaces, because the person is the subject rather than a
  tenant: `DELETE FROM VoiceProfile WHERE userId = :userId` plus the PG rows, filed in `USER_TEARDOWN` as `delete`
  (its spec also fails on an unfiled `userId` model). It is not a search, so it does not weaken *one workspace,
  always*.
- **No sweeper.** A periodic reconcile would compare `VoiceProfile` vertices against PG the way the chat-chunk reap
  does (`chatChunkIds`), but there is no stream to reconcile: enrollment is a rare, user-initiated write and
  deletion is one statement. The two delete paths above are exhaustive, the read joins PG so an orphan vector can
  never produce a suggestion, and the workspace inventory covers the purge. If a later phase adds bulk enrollment
  (an import, a backfill), that is when a sweeper earns its place — not now.

Encryption at rest, the consent text and the deletion matrix are #1411's; this section fixes only where the vector
lives and how it dies.

### Fallback

The feature degrades to what exists today, never to a confident guess.

- **Model or runtime unavailable** — weights missing from the image, `onnxruntime-node` failing to load, the graph
  refusing the input: matching returns nothing. The transcript keeps its numbered voices, manual matching
  (`memos.speakers`, `resolveSpeakers`) works unchanged, metadata-derived participants (phase 1) and the label-based
  `suggestedUserId` (#880) still appear. No surface produces an `auto` result, because none ever could without a
  vector.
- **Index missing or rebuilding** — `vectorIndexFits` answers false, the search returns empty rather than scanning,
  and the uploader sees the same numbered voices plus whatever metadata supplies. A rebuild (`ensureVectorIndex`
  dropping an index of another dimension) is minutes of degraded matching, not an error.
- **Enrollment itself is refused while the model cannot load**: `503` with a `reason` the consent screen renders
  (the `{ statusCode, message, reason }` shape the note quotas already use), and nothing is written. Storing a
  profile whose vector can never be computed would let the consent screen promise recognition that cannot happen; a
  refusal with a reason is the honest failure. The same applies to a sample that fails the quality checks (#1403) —
  refused, not stored half-way.
- **The feature switch is off** — no enrollment route, no profile row, no vector, and memos and notes behave exactly
  as today (#1400's "off by default").

### Reopening this decision

The choice is measured, not permanent. It reopens on evidence, in this order:

1. **Phase 5's false-identification numbers.** If real calls put the different-speaker tail inside the same-speaker
   floor under any workable threshold, the model is what changes — raising a threshold until nothing matches is not a
   fix. The measurement to bring: impostor pairs from real recordings, per language.
2. **A licence or training-corpus ruling that forbids production use.** The weights are Apache-2.0 and the corpus is
   VoxCeleb; if the release gate reads that as unusable, WeSpeaker is not an escape (also VoxCeleb-trained) and the
   replacement is a model trained on a licensed corpus. That re-runs this probe, not a migration.
3. **Neither of the above is a licence for a casual swap.** A newer release, better separation on a benchmark or a
   smaller artifact does not reopen the decision on its own: the change is the same re-enrollment for every member
   and the same new index, so it waits until 1 or 2 makes it necessary.
4. **ArcadeDB dropping or changing `LSM_VECTOR`**, or a second index dimension proving unstable in operation. The
   store is a vertex type and one index; a replacement would carry the same 192-d vectors.

Thresholds are hypotheses here, not decisions: this section says what a voice vector is and where it lives, not
what cosine counts as a match.

## Participants

`memos.participants` and `notes.participants` are JSONB arrays of one shape — `MemoParticipant` in
`packages/contracts/src/memos/index.ts`, and `NoteParticipant` in `packages/contracts/src/notes/index.ts` widened to
the same fields. Two names rather than one shared type: each is exported from its own module, and `NoteParticipant`
today is `{ name: string }` (`notes/index.ts:237`), so the widening is additive and no import moves.

```ts
export interface MemoParticipant {
  name: string;                  // ≤ 200 characters
  email?: string | null;         // as the source gave it, never validated as deliverable
  userId?: string | null;        // a workspace member, resolved from a verified email
  external: boolean;             // derived on read: userId === null
  source: 'manual' | 'metadata';
  trackKey?: string | null;      // only when this person's audio arrived as its own track
}
```

| field | on the wire | who fills it | what a reader can trust |
| --- | --- | --- | --- |
| `name` | required, ≤ 200 | the uploader (`manual`), the source system (`metadata`), or the track's `participantExternalId` | a label, not an identity: what the list or the recording says, and nothing is matched from it |
| `email` | optional | the uploader or the source | the address the source gave; it is **not** validated as deliverable and never grants access |
| `userId` | optional | the server, from a **verified** `users.email` (`emailVerifiedAt` set, `schema.prisma:822`) that is a member of the resource's workspace | a member at write time; the read re-checks membership and drops the link when the person is gone |
| `external` | required | derived on read as `userId === null`; never stored | not a member: a guest, an unknown address, or a member who left |
| `source` | required | `'manual'` for a list a person typed, `'metadata'` for anything the source system supplied | how the person arrived; a provider name is not a value here — the memo's or note's own `source` already says where the recording came from, and one fact gets one home |
| `trackKey` | optional | the uploader's track manifest (§ Separate tracks) | this participant's audio is its own track, and its segments are attributed from that track |

**The mapping.** A participant whose `email` equals a `users.email` with `emailVerifiedAt` set, and whose person is a
`workspace_members` row of the resource's workspace, gets `userId`. A name-only participant, an unknown address and
an unverified address stay `external: true`. A display name never resolves an id — two members may share one, and a
name is a claim the source made, not a fact. A guest is never auto-created as a user; a member who leaves the
workspace loses `userId` on the next read and the row stays as external.

**Dedupe and caps.** Deduplicate by email first, then by normalised name (NFC, case, inner whitespace — the fold
`byName` already uses, `speakers.ts:79`); a malformed email is refused rather than dropped, and an unknown address is
kept as external. A memo's list is capped at 100 on the write (#1414), a note's at 40 on the ingest (doc
[88](88-notes.md) § Ingestion). A participant is detail: it never grants access to the memo or the note, and a
matched person is not notified (#880).

**Stored shape.** The JSON keeps `{ name, email?, userId?, source, trackKey? }` and does **not** store `external`:
it is derived on read, so it cannot go stale when a guest joins or a member leaves. `notes.participants` is written
name-only by a create and in the full shape by `PUT /v1/notes/:id/participants` (#1551); `parseParticipants` reads it
and `readParticipants` re-checks every stored `userId`. The read fills
`email: null`, `userId: null`, `external: true` and `source: 'metadata'` when the note's own `source` is not
`'manual'`, else `'manual'`; rows written from phase 1 on stamp the field explicitly. `parseParticipants` keeps its
refuse-not-guess rule — an entry that is not an object with a non-empty string `name` and a known `source` reads as
no participants — and gains the optional fields. Widening `NoteParticipant` is additive: no migration, and an old row
reads as one external person.

## Matches

`memos.speakers` stays the uploader's statement and is never written by a machine (#880). Machine answers live
beside it, in `memos.speaker_matches` and `notes.speaker_matches` (JSONB `SpeakerMatch[]`), the shape phase 3 fixed
(#1404):

```ts
export interface SpeakerMatch {
  label: string;
  userId: string;
  confidence: number | null;
  margin: number | null;
  model: string | null;
  evidence: 'track' | 'metadata' | 'voice';
  decidedAt: string;
}
```

`confidence`, `margin` and `model` are null for `track` and `metadata`, because those rungs are exact;
`evidence: 'track'` and `'metadata'` are written by phase 1 (#1415, #1416), `'voice'` by phase 3 (#1404). A re-run
replaces the whole machine array and never touches `memos.speakers`; a manual choice or a "not them" suppresses the
machine answer for that label.

`MemoSpeaker.source` (`memos/index.ts:168`) gains `'metadata'` and `'auto'`, and `resolveSpeakers` reads them in one
precedence, first match wins:

**`confirmed` > `remembered` > `metadata` > `auto` > `suggested`**

The winner fills `userId` and nothing else: `suggested` still fills `suggestedUserId` alone, and a label no rung
resolves reads `source: null` with the numbered voice it had. #1404's precedence line omits `metadata`; the ladder
puts a track and a named transcript above voice, so this record states the full order and phase 3 implements it.

Two guardrails read the resource's own roster (#1576) and sit below `confirmed`, `remembered` and `metadata`, which
keep their precedence. `resolveSpeakers` gains `roster` — the number of people the roster names and the folded names
of its rows that are not workspace members — read from the stored `participants` by one `speakerRoster` helper on
both the memo and the note path. A label whose folded name the roster names as a guest is never `auto` and gets no
`suggestedUserId` at all: the roster already says who it is, and a voice row naming a member is exactly the false
identification that § Thresholds measures. A recording whose distinct labels outnumber the named roster by more than
one — `labels > named + 1`, one extra being an ordinary unnamed speaker — suppresses `auto` for every label of that
recording, while its suggestions stay; two or more extra labels mean the diarizer and the roster are describing
different meetings. An absent or empty roster is no statement and suppresses nothing, and a malformed one reads as
empty rather than as a partial list.

`resolveSpeakers` stays pure: it gains `matches?: readonly SpeakerMatch[]` and `roster?: SpeakerRoster` as further
inputs beside `chosen`, `earlier` and `guessed` (`SpeakerInput`, `speakers.ts:36`), indexes the matches by label,
and keeps its `member()` filter on every field — a match naming someone who has left is dropped on read exactly as a
chosen one is. The stored array is evidence of what was decided; the read is the authority on who is still a member.

## Voice profiles

One row per (workspace, user), and the vector is not in it.

```prisma
/// A member's voice signature in one workspace (#1403). The vector is the
/// `VoiceProfile` vertex in ArcadeDB (#1412 § Vector store); this row is the
/// consent record and the ACL, and PG is the truth.
model VoiceProfile {
  id             String    @id @default(uuid()) @db.Uuid
  workspaceId    String    @map("workspace_id") @db.Uuid
  userId         String    @map("user_id") @db.Uuid
  /// The embedding model and its dimension, pinned to #1412's choice. A row
  /// whose pair differs from the deployed constants is stale and skipped.
  model          String
  dimension      Int
  sampleCount    Int       @map("sample_count")
  /// VOICE_CONSENT_VERSION at the time of the opt-in; a mismatch is no consent.
  consentVersion String    @map("consent_version")
  consentedAt    DateTime  @map("consented_at") @db.Timestamptz
  /// Set by a withdrawal; the row stays as the consent record and is never matched.
  revokedAt      DateTime? @map("revoked_at") @db.Timestamptz
  createdAt      DateTime  @default(now()) @map("created_at") @db.Timestamptz
  updatedAt      DateTime  @default(now()) @updatedAt @map("updated_at") @db.Timestamptz

  @@unique([workspaceId, userId])
  @@map("voice_profiles")
}
```

- **No `embedding` column.** The vector is the `VoiceProfile` vertex (`profileId`, `workspaceId`, `userId`,
  `embedding`), one per profile (§ Vector store). A copy in PG would have no reader — every search goes through the
  index — and two homes for one value. #1403's row list names `embedding`; this record supersedes it.
- **No FK** on `workspace_id` or `user_id` (house policy). The table joins `WORKSPACE_TEARDOWN` as `'workspace'` and
  `USER_TEARDOWN` as `'delete'`; both inventories' specs fail on an unfiled model, so phase 2 cannot forget either.
- **The pair is pinned.** `model` is `speechbrain/spkrec-ecapa-voxceleb` and `dimension` is 192 (§ Chosen model). A
  row whose pair differs from the deployed constants is stale: matching skips it rather than comparing two embedding
  spaces, and its owner re-enrolls — the embedding is the only copy of a voice, so a model change is a re-enrollment,
  not a migration. Enrollment is an upsert on the unique `(workspaceId, userId)` pair, so a stale or revoked row is
  updated in place rather than colliding with its own key.
- **PG is the truth, the vector follows it.** Matching reads the consent and the membership in PG before any
  suggestion, and a vector whose row is gone is never served. Deletion is vector first, then the row:
  `DELETE FROM VoiceProfile WHERE profileId = :profileId AND workspaceId = :workspaceId` — the statement
  `deleteWorkspaceGraph` and `deleteChatChunks` already use — and then the `voice_profiles` row.
  `DELETE VERTEX VoiceProfile WHERE …` does not parse on the pinned ArcadeDB (measured, § Probe), and the workspace
  predicate is not optional. Account deletion is the one cross-workspace statement:
  `DELETE FROM VoiceProfile WHERE userId = :userId` plus the rows, filed as `USER_TEARDOWN` `delete`.
- **No sweeper.** Enrollment is a rare, user-initiated write and deletion is one statement; the read joins PG, so an
  orphan vector cannot produce a suggestion (§ Vector store, "No sweeper").
- **Retention.** No inactivity window ships (#1577, phase 5's retention decision). Enrollment is an explicit, rare,
  user-initiated act; the row lives until its owner revokes or deletes it, or the workspace or account goes;
  deletion is one statement; and the read joins PG, so an orphan vector cannot match. #1412 rejected a reconcile,
  and a window would need a sweeper, an audit count and a deletion test for a risk this record already handles.
  No migration and no env key.

## Consent

A voice embedding is biometric data, so the row exists only after its owner reads a versioned text and opts in. The
text ships as a block in this record; the ru twin lands with the screen in phase 2.3, and both are the same
`VOICE_CONSENT_VERSION`.

> **Voice recognition.** You can let this workspace recognise your voice in its recordings. Enrolling stores one
> numeric signature of your voice — 192 numbers, computed by the `speechbrain/spkrec-ecapa-voxceleb` model — and
> nothing else: the recording you make is deleted as soon as the signature is written. Members of this workspace, and
> nobody outside it, can use the signature to suggest that a voice in a recording is you; a suggestion grants you no
> access to that recording and notifies nobody. You can withdraw at any time, which deletes the signature immediately,
> or delete the profile, which removes the signature and the record. A workspace admin can turn recognition on or off
> for this workspace, but cannot enroll you, read your signature or withdraw on your behalf.

**The version.** `VOICE_CONSENT_VERSION = 'v1'`. A row whose `consentVersion` differs from the constant is treated as
not consented and is not matched, so a text change forces a fresh opt-in with no silent grandfathering.

**Three gates, in order.** `VOICE_PROFILES_ENABLED` (the platform ceiling, default false) → the workspace's own
setting, `workspace_settings.voiceProfiles` (`null` = off, `'allow'` = on; admin-written through the existing settings
PATCH, no new route) → the person's explicit opt-in. Every gate is read on execution; a workspace with recognition off
offers no enrollment and writes no profile, and an admin cannot turn on what the env ceiling left off.

**The admin boundary.** An admin enables or disables recognition for the workspace and sees who is enrolled as a
count. They cannot enroll another person, cannot read a signature, and cannot withdraw or delete another person's
profile — the consent is the person's, and only the person can revoke or delete it.

**Revocation and deletion are different acts.** Withdrawing consent deletes the vector first and then sets
`revokedAt` on the row, which stays as the consent record: a revoked row is never matched, and a fresh opt-in clears
`revokedAt` and writes a new vector. Deleting the profile removes the row and the vector. Neither is a workspace
admin's act.

**Audit.** Four actions, one row each in `audit_logs`: `voice.consent` (the opt-in, with the version),
`voice.enrolled` (the embedding written; a re-enroll writes it again), `voice.revoked` (the withdrawal or the
delete) and `voice.matched` — one row per matching run that compared at least one label, with
`{ labels, matched, auto }`: the labels compared, the machine rows written and the rows that cleared both
`SPEAKER_AUTO_*` lines at the time of the run (zero while both lines are `1.0`). A run with nothing to compare
writes nothing, and the matching row never carries an embedding, a vector, a sample, a file name or a label text.
A consent row carries the person, the workspace, the version and the outcome — never the consent text, or any
value a reader could use to compare voices.

## Separate tracks

The best signal is not a model: a source that recorded each participant on their own track has already answered who
spoke. The upload/finalize path accepts a manifest (#1415):

```ts
export interface MemoTrack {
  key: string;                   // unique within the memo
  participantExternalId: string; // the participant this track belongs to
  audioKey: string;              // under the memo's prefix, owned by the caller
}
```

- **Where the objects live.** Every `audioKey` sits under the memo's own prefix — `workspaces/{ws}/memos/{id}/…`, the
  namespace `Memo.audioKey` already uses (`schema.prisma:4857`) — and a key outside it, or one the caller does not
  own, is refused. A missing or duplicate `key` is refused too, so a manifest names each speaker once.
- **Stored for resume.** The manifest is `memos.tracks` (JSONB), so a retry reads what it already transcribed instead
  of asking for the upload again — the same "the row carries its work" shape `audioKey` and `audioPurgedAt` have.
- **The label rule.** One track is one speaker. A track maps to a participant by `participantExternalId`; the
  segment's `speaker` is that participant's name, or the track's `key` when no participant matches. A track never
  auto-creates a person and never runs a voice model.
- **The mixed-file fallback.** A recording with no manifest keeps today's path unchanged: `ffmpeg` chunks,
  `stitchTranscript` and the diarizer's `Speaker 1..N`, which the voice rung may then match. The two paths are
  alternatives, not a pipeline: a track is transcribed on its own and never diarized.

## Backward compatibility

- `memos.speakers`, `PUT /v1/memos/:id/speakers` and `resolveSpeakers`' current behaviour are untouched. A machine
  match never writes `memos.speakers`; a person's confirmation does, exactly as today.
- `resolveSpeakers` stays pure and gains the machine matches as one more input (§ Matches), so the memo read, the
  write that confirms a match and the secretary's prompt still agree about who a label is.
- The memo list route omits `participants` (#1413); the memo read includes it. The note ingest keeps accepting its
  current `participants` body — a list of names — and reads it as `source: 'metadata'` (`'manual'` for a manual
  note) with `external: true`, which is what those rows are.
- With the feature off, memos and notes behave exactly as today: no profile row, no vector, no enrollment route, and
  no `speaker_matches` written (#1400's "off by default").
- `NoteParticipant`'s widening is additive: an old row reads as one external person, and no migration rewrites it.

## Deletion matrix

Six events, in doc [88](88-notes.md)'s table shape. Each row names the mechanism that performs it.

| event | profile row and vector | participants | matches | audio | what stays |
| --- | --- | --- | --- | --- | --- |
| **person deleted** | `voice_profiles` rows and their `VoiceProfile` vectors: `USER_TEARDOWN` `delete` plus `DELETE FROM VoiceProfile WHERE userId = :userId`. No account-deletion route exists yet, so a person is disabled today and keeps the profile; the inventory is filed before the route, so the first delete cannot orphan it | rows in other people's memos and notes keep the name; the read loses `userId`, because the `workspace_members` row went with the person and `member()` drops a non-member | the stored array keeps its `userId`; the read drops it the same way, and a re-run cannot match a person with no profile | their memos' audio stays with the workspace (`Memo` is `workspace`-scoped); their notes' audio is under `users/{ownerId}/`, named by `USER_TEARDOWN_PREFIXES` for the route | the transcript, the participant name, the memo and note rows |
| **workspace deleted** | rows deleted as `WORKSPACE_TEARDOWN` `workspace`; vertices deleted by `deleteWorkspaceGraph` once phase 2 adds `'VoiceProfile'` to `WORKSPACE_VERTEX_TYPES` (`graph.service.ts:292`) | a memo's JSONB goes with the memo row (`Memo: 'workspace'`) and its audio with `purgePrefix('workspaces/{ws}/')`; a note is `reference` — kept, `workspace_id`/`project_id` nulled, participants stay | a memo's array goes with its row; a note's stays with the note | memo audio purged by the workspace prefix; note audio under `users/` survives, because workspace teardown never touches it | a note's row, transcript and participant names; `audit_logs` |
| **profile revoked** | vector deleted first, then `revokedAt` set; the row stays as the consent record | unchanged | unchanged — nothing rewrites a past match, and no new one can be produced from this profile | none: an enrollment sample was deleted right after the embedding | the row, the transcript, past matches |
| **memo/note deleted** | untouched — the profile belongs to the person, not the recording | the JSONB goes with the row | the JSONB goes with the row | every version purged and the row deleted in one transaction; the memo's tracks sit under the memo's prefix and go with it | the profile; a note's `agent_runs` rows, as doc 88 § Deletion 4 states |
| **audio retention expired** | untouched | kept | kept | `MemoRetentionSweeper` purges every version after `MEMO_AUDIO_RETENTION_DAYS` (30) and stamps `audio_purged_at`; `NoteRetentionSweeper` does the same after `NOTE_AUDIO_RETENTION_DAYS` (90) | transcript, participants, matches and the profile; an enrollment sample is never under a retention window because it is deleted immediately after the embedding |
| **guest** | none: a guest is not a member and cannot enroll | `external: true`, no `userId` | none is written for them — `evidence` never names a non-member | their speech is in the recording; the recording follows the memo or note row | the name the source gave, until the resource row goes; no user is created |

**Leaving a workspace** is the seventh case doc 88 names, and it removes that workspace's profile: the membership row
goes, phase 2's membership-removal path deletes the `voice_profiles` row and its vector, and matching skips a profile
whose owner is no longer a member even before that delete runs. A profile in another workspace is untouched — the
profiles are per workspace, and one workspace's membership says nothing about another's.

**Backups.** A backup taken before a revocation or a deletion keeps the profile row and its vector until that
backup expires: the event removes the live copy, not the history. Enrollment samples are deleted as soon as the
signature is written, so a `VoiceProfile` vector **cannot** be rebuilt by a reindex — a restore that loses ArcadeDB
loses every profile's vector, and each member must re-enroll (doc 15 § 7.5).

The mechanisms are already in the tree and need only their entries: `WORKSPACE_TEARDOWN` /
`WORKSPACE_VERTEX_TYPES` for a workspace, `USER_TEARDOWN` and its prefix list for a person, the vector delete for
either, `MEMO_AUDIO_RETENTION_DAYS` and `NOTE_AUDIO_RETENTION_DAYS` for audio, and the row's own delete for the
JSONB. There is no sweeper and no inactivity window in this decision — #1412 rejected the reconcile, and phase 5
decided against one too (§ Voice profiles, #1577).

## Thresholds

Two knobs decide whether a voice answer is a fact or a question, and both default to "off":

| env | default | what it decides |
| --- | --- | --- |
| `SPEAKER_AUTO_THRESHOLD` | `1.0` — auto off | the cosine a voice match must reach to become `auto` |
| `SPEAKER_AUTO_MARGIN` | `1.0` — auto off | the lead the best candidate needs over the next distinct candidate |

`SPEAKER_MIN_SECONDS` is phase 3's sampling constant — the least voiced audio a label needs before it may be
compared at all — not a decision line, and this record does not fix its value.

**No cosine is decided here.** #1412 measured a 0.870 same-speaker floor and a 0.273 different-speaker ceiling on
nine clean, single-voice, 20-second clips, three of five speakers synthetic. That is a floor, not a forecast: a real
call is compressed, overlapped and noisy, the same-speaker scores fall while the different ones rise (§ Method, "The
numbers are a floor"). A threshold read off those numbers would be a guess wearing a measurement.

**The release gate is the false-identification budget, not a score.** Auto ships only if at most 1% of its labels on
the labelled corpus are wrong, with the target lower. Phase 5 measures it and sets both knobs from the corpus
(#1406); if the budget is missed, auto stays off and only suggestions ship. A suggestion may be shown
(`Ivan? — 0.72`) and is never stored as a `userId`.

**The 5.2 decision: auto stays off, and the guardrails that need no threshold ship (#1576).** The evaluation corpus
(§ Measured on the evaluation corpus) reports 0 false identifications in 115 auto labels, but the 95% Wilson upper
bound of that count is 3.2% — above the 1% budget — so the budget is **not met** and the measured floor cannot set
the two knobs.
`SPEAKER_AUTO_THRESHOLD` and `SPEAKER_AUTO_MARGIN` remain `1.0`/`1.0` and `.env.example` is unchanged: every
machine voice answer is still a suggestion. What ships without a threshold is the three rules that need none — the
guest rule and the disagreement rule at read time (§ Matches), and the sample-quality skip at write time, where a
label's joined PCM is measured with the enrollment gate's own `VOICE_SILENT_MEAN_DB` and `VOICE_CLIPPED_PEAK_DB`
lines and a silent or clipped sample is not embedded, not compared and not billed. There is no numeric quality
score, no second score on the wire and no new env key. Real consented calls remain the release gate.

**What phase 5 must measure.** Precision, recall and the false-identification rate per language and per speaker on
consented mixed calls in ru and en: with and without metadata, short and noisy speakers, overlapping speech, guests,
and a speaker recorded on two different microphones. The numbers it produces are the values these two env keys take;
until then both stay at `1.0`. The measured floor this repository's first corpus gives is in § Measured on the
evaluation corpus; it does not move these defaults.

### Measured on the evaluation corpus

`scripts/speaker-eval/` (#1575) builds 48 labelled mixed calls — 24 Russian and 24 English, 12 per language at each
Opus bitrate — from public-domain LibriVox readings and macOS `say` voices, and scores them through the shipped
matcher. The corpus carries 579 turns and 144 labels whose true speaker is enrolled, of which 120 reach the voice
rung (24 metadata-resolved labels leave it). Four more labels hold a 2.4 s turn, below `SPEAKER_MIN_SECONDS`, and
are counted as misses rather than false identifications; 116 labels are comparable. The ≥ 120 enrolled-label total
needs 24 calls per language, not 12: with three enrolled speakers per language a call contributes at most three
eligible labels, so 12 calls would cap the corpus at 72.

**Method.** One 30–45 s enrollment per enrolled speaker, disjoint from every test turn by at least 5 s and checked
with the one-voice rule (`splitHalves` → `embed` both halves → cosine ≥ `VOICE_SINGLE_VOICE_MIN = 0.53`; the six
clips score 0.891–0.979). The profile vector is the whole clip's embedding, as `VoiceProcessor` writes it. Each
label's sample comes from `SpeakerSamplingService` — the product's 3 s floor, 20 s cap and eight turns — is scored by
`cosineSimilarity` against every enrolled profile of the same language, reduced by `bestVoiceMatch`, and classified
by `resolveSpeakers`, never by a copy of its precedence. A metadata call contributes `metadata` rows for the roster's
names and those labels leave the voice metric. Model: `speechbrain/spkrec-ecapa-voxceleb`; `ecapa.onnx` sha256
`9c1910c708a1531f891e12ba2cd1bdb40a7bfe5dcb4cf5722ab60b3982e47be6` (711,847 B), `ecapa.onnx.data` sha256
`1144f64778640fa8f18b52ea475d33fb38549ee3c67c1cbdebd32fe3d4f86024` (83,418,688 B).

The tables are counted at the sweep's chosen pair — `auto 0.60`, `margin 0.00`, the grid's own floor (see the sweep
below). Overall: 120 eligible, 116 comparable, 115 auto, 115 correct, **0 false identifications**; false-ID rate
0/115 with a 95% Wilson upper bound of **3.2%**; coverage 95.8%, precision 100%, recall 95.8%.

| language | calls | eligible | auto | correct | false ID | false-ID rate (95% Wilson upper) | coverage | precision | recall |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| ru | 24 | 60 | 57 | 57 | 0 | 0.0% (6.3%) | 95.0% | 100% | 95.0% |
| en | 24 | 60 | 58 | 58 | 0 | 0.0% (6.2%) | 96.7% | 100% | 96.7% |

| speaker | language | calls | eligible | auto | correct | false ID | false-ID rate (95% Wilson upper) | coverage | precision | recall |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Hanna Ponomarenko | ru | 24 | 20 | 17 | 17 | 0 | 0.0% (18.4%) | 85.0% | 100% | 85.0% |
| Mark Chulsky | ru | 24 | 20 | 20 | 20 | 0 | 0.0% (16.1%) | 100% | 100% | 100% |
| Milena | ru | 24 | 20 | 20 | 20 | 0 | 0.0% (16.1%) | 100% | 100% | 100% |
| Olga10K (guest) | ru | 6 | — | 0 | — | 0 | — | — | — | — |
| David Barnes | en | 24 | 20 | 18 | 18 | 0 | 0.0% (17.6%) | 90.0% | 100% | 90.0% |
| Samantha | en | 24 | 20 | 20 | 20 | 0 | 0.0% (16.1%) | 100% | 100% | 100% |
| Daniel | en | 24 | 20 | 20 | 20 | 0 | 0.0% (16.1%) | 100% | 100% | 100% |
| Bob Neufeld (guest) | en | 6 | — | 0 | — | 0 | — | — | — | — |

The five missed labels are the four below-floor short turns — two Ponomarenko's and two Barnes' — plus one
Ponomarenko turn in a 10 dB call that fell below the auto line once the noise reached its declared level. A guest's
label has no eligible label to miss: the two guest rows show the guest appeared in six calls per language and never
became `auto`, which is a fact about this material, not a proof that the guest case is safe.

**The sweep.** 1,240 pairs — `auto` 0.60–0.99 and `margin` 0.00–0.30, step 0.01 — each classified by the shipped
`resolveSpeakers`. The pair with the lowest false-ID rate among pairs at ≥ 50% coverage is 0/115 at `auto 0.60`,
`margin 0.00` (coverage 95.8%, Wilson upper 3.2%); the largest coverage under a 1% false-ID rate is the same pair.
The grid's floor wins because no pair that fires produces an error on this material: the corpus cannot separate 0.60
from 0.99, which is why the numbers are a floor and not a threshold. Real consented calls remain the release gate.

**Limits.** The sources are studio readings and synthetic voices; compression, pink noise at 20 and 10 dB SNR, a
−12 dB/150 ms echo and overlap degrade them, but there is no real room, no crosstalk, and no microphone mismatch
except Barnes' two files — and that pair is a second recording, not a second microphone. For the Russian humans the
nearest analogue is a different offset in the same file; no second recording of them exists, so the two-source case
is measured on Barnes alone. Three enrolled speakers per
language, two of them synthetic in English and one in Russian, cannot represent a population. The 95% Wilson bound is the honest ceiling: 0/116 is consistent with a false-ID
rate as high as 3.2%, so the corpus cannot prove the 1% budget. `SPEAKER_AUTO_*` stay `1.0`/`1.0`, every machine
answer remains a suggestion, and auto stays off until real consented calls are measured.

## Rejected options

| option | why not |
| --- | --- |
| **LLM-only identification** | A model can suggest a name from what is said, but it cannot measure whether two recordings are one voice; an LLM answering "this is Anna" is a guess with a confident tone, and a wrong name is the costly error. The voice decision is an embedding comparison, and the model's answer is `suggestedUserId` only (#1400's "the model never identifies a voice"). |
| **One global profile per user, across workspaces** | A match in one workspace would read a profile another workspace enabled, so a workspace's admin would decide a person's exposure everywhere, and a person in two workspaces could be linked across them. Profiles are per (workspace, user), and the vector is filtered by workspace inside and outside the HNSW walk (§ Vector store). |
| **Storing the raw enrollment audio** | It is the richest biometric copy and the one a backup cannot revoke; the embedding is all a match needs, and the sample is deleted as soon as the signature is written, so no retention window ever applies to it (#1403). |
| **Auto-labelling below the threshold** | Below the line a candidate is `suggestedUserId`, shown as a question and used for nothing; auto-labelling a weak match is how a wrong name reaches a record. Phase 5 sets the line from measured data, and missing the budget turns auto off (#1406). |
| **Workspace-shared provider tokens for meeting providers** | A token shared across workspaces lets one workspace read another's recordings through a connection it does not own. A connection is workspace-scoped and dialled through its own credential (doc [69](69-connections.md)); the adapter writes as the grant holder's principal (doc 88 § Ingestion, the adapter door). |
| **Voice as authentication** | A voiceprint is not a secret: a recording replays it, and a synthesized sample can too. Identification annotates a transcript and grants nothing; authentication stays with credentials (#1400's "identification is not authorization"). |
| **Attendance tracking** | A participant list says who was named in a recording, not who attended. The feature labels speech; a register of presence is a claim the recording cannot prove, and #1400 excludes it. |
| **Cross-workspace matching** | A person in two workspaces has two profiles by design. Matching across them would let one workspace learn about a person's activity in another, which is the tenancy boundary the platform holds everywhere (#1400's "one workspace at a time"). |
| **Auto-creating members from guests** | A guest named by a provider is not a user; minting an account from a recording would let a source system create identities. Membership is an admin act, and a guest stays `external: true` (#1400's out of scope). |

## Operations

Everything below is shipped: each line names the phase that landed it, and its entry is the code on `dev` today.

| surface | kind | lands in | default / note |
| --- | --- | --- | --- |
| `VOICE_PROFILES_ENABLED` | env | #1403 / 2.1 | `false` — the platform ceiling; no profile, no route and no vector while off |
| `voice_profiles` | table | #1403 / 2.1 | `@@unique([workspaceId, userId])`; `WORKSPACE_TEARDOWN` `workspace`, `USER_TEARDOWN` `delete` |
| `VoiceProfile` | ArcadeDB vertex + `LSM_VECTOR` index at 192 | #1403 / 2.1 | one per profile; `DELETE FROM VoiceProfile WHERE …`, never `DELETE VERTEX` |
| `VOICE_CONSENT_VERSION` | code constant | #1403 / 2.1 | `'v1'`; a row with another value is not consented |
| `voice.consent`, `voice.enrolled`, `voice.revoked` | `AUDIT_ACTIONS` | #1403 / 2.2 | one row each, with the version (and the mode, for a revoke); no embedding, no sample, no consent text. `voice.enrolled` is the worker's, written when the embedding is (#1557) |
| `voice.matched` | `AUDIT_ACTIONS` | #1577 / 5.3 | one row per matching run, `{ labels, matched, auto }`; no vector, sample or label text |
| `workspace_settings.voice_profiles` | column | #1403 / 2.2 | `null` = off, `'allow'` = on; the column and the gate that reads it land in 2.2, the writer (the existing settings PATCH) in 2.3 |
| `memos.participants` | column | #1413 / 1.1 | JSONB, default `[]`; the memo read returns it, the list does not |
| `memos.tracks` | column | #1415 / 1.3 | JSONB manifest, so a retry resumes |
| `SPEAKER_MIN_SECONDS` | env | #1404 / 3.1 | phase 3's sampling floor; not a decision line |
| `memos.speaker_matches`, `notes.speaker_matches` | columns | #1416 / 1.4 | JSONB `SpeakerMatch[]`; 1.4 adds the columns and writes the `track` and `metadata` rows, #1404 / 3.2 writes `voice` into the same array |
| the `voice` evidence and its `confidence` / `margin` / `model` | writer | #1404 / 3.2 | replaces the whole machine array; never touches `memos.speakers` |
| `SPEAKER_AUTO_THRESHOLD`, `SPEAKER_AUTO_MARGIN` | env | #1404 / 3.2 | `1.0` / `1.0` — auto off until phase 5 sets them |
| `notes.participants` | contract widening | phase 1 | additive; no migration |

Routes, each labelled with the phase that lands it:

| route | who | lands in | note |
| --- | --- | --- | --- |
| `PUT /v1/memos/:id/participants` | uploader/editor | #1414 / 1.2 | cap 100; the note equivalent is owner-only |
| `GET /v1/memos/:id` gains `participants` | the memo's reader | #1413 / 1.1 | the list route omits it |
| `GET\|POST\|DELETE /v1/me/voice-profile` | the person | #1403 / 2.2 | no id in the path; the `/v1/me/…` shape |
| the workspace policy | admin | #1403 / 2.3 | rides the existing settings PATCH, no new route |
| matching | worker | #1404 / 3.2 | no route of its own |

## Open questions

Three, and none reopens the model:

- **VoxCeleb's commercial-use ruling.** The weights are Apache-2.0 and the corpus is VoxCeleb, released for research;
  a permissive weights licence does not answer whether a VoxCeleb-derived model may be used commercially. The release
  gate reads it (§ Chosen model, § Reopening 2), and a "no" replaces the model — WeSpeaker is no escape, also
  VoxCeleb-trained — not the ladder or the store.
- **Anti-spoofing and liveness.** Enrollment is an authenticated session act; a replayed or synthesized sample is a
  residual risk, named here and measured in phase 5, and no liveness check ships in this milestone (#1400's out of
  scope).
- **An inactivity window for profiles — decided in 5.3: none.** This record keeps a profile until its owner revokes
  or deletes it, or the workspace or account goes; enrollment is explicit and rare, deletion is one statement, and
  the read joins PG, so a window would add a sweeper, an audit count and a deletion test for a risk this record
  already handles (#1577; the reasoning is in § Voice profiles).

## How phase 1 starts

Phase 1 (#1402) can start at 1.1 without reopening anything above: it needs no model, no profile and no voice, and
every contract it writes is in § Participants and § Matches.

| session | issue | what it lands |
| --- | --- | --- |
| 1.1 — participants schema, contracts and reads | #1413 | `memos.participants` JSONB (default `[]`, no FK), `MemoParticipant`, `GET /v1/memos/:id` returns it; the list route does not |
| 1.2 — manual participants and email mapping | #1414 | the memo half: `PUT /v1/memos/:id/participants` (uploader/editor, cap 100), the verified-email → `userId` mapping, dedupe and the malformed-email refusal |
| 1.3 — separate tracks and named attribution | #1415 | the `tracks` manifest, per-track transcription, `memos.tracks` for resume, the mixed-file fallback |
| 1.4 — named transcript mapping | #1416 | an exact unique name → a `SpeakerMatch` with `evidence: 'metadata'`; an ambiguous name stays a suggestion |
| 1.5 — the note participants write | #1551 | the note half of 1.2: `PUT /v1/notes/:id/participants` (owner-only, cap 40), the same verified-email mapping and dedupe, the membership re-check on every detail read, and `NoteParticipant` widened additively |

What phase 1 does not touch: no embedding model, no `voice_profiles` row, no vector, no enrollment route, no
`SPEAKER_AUTO_*` value. `memos.speakers` and `resolveSpeakers`' current behaviour are unchanged, and a memo with no
participants reads exactly as today.

## Release gate

The milestone's last surface (#1578). This section records what phases 1–5 shipped and what the release
session still owns; nothing in it releases anything.

### The phase's criteria (#1406)

| criterion | status | evidence |
| --- | --- | --- |
| the doc reports measured precision/recall/false-ID and names the thresholds and the budget | met | § *Measured on the evaluation corpus* (#1575): 120 eligible, 116 comparable, 115 auto, 0 false identifications, Wilson upper bound 3.2% |
| the budget is met, or auto is off and only suggestions ship | met, by the second branch | § *Thresholds*, “The 5.2 decision” (#1576): the budget is not met; `SPEAKER_AUTO_*` stay `1.0`/`1.0` and `.env.example` is unchanged |
| deleting a user/profile removes the vector and the row; the memo still reads with the name removed | met | § *Deletion matrix* and § *Voice profiles*' retention line (#1577); `voice.spec.ts` deletes the vector and every sample before the row; `memo-speakers.spec.ts` drops a non-member wherever they came from |
| docs, CLAUDE row, changelog and MCP fields are consistent | met in #1578, one line pending | this file, doc [68](68-memos.md) § *Who the speakers are* and its route/MCP rows, `CHANGELOG.md` and `knowledge_get_memo`'s description are in this PR; `CLAUDE.md` row 89 is supplied in the PR body for the orchestrator's one-line apply, because that file is write-protected in this session |
| e2e covers consent, auto, correction, deletion, guest and cross-workspace isolation; CI green | met, with the browser gate's own limits named | consent at its route (`voice.spec.ts`); auto, correction, guest and the read-side deletion in `call-participants.spec.ts` (cases A, F, G); the next-run deletion and cross-workspace isolation in `speaker-match.spec.ts` / `voice.spec.ts`; the browser gate cannot enroll — one principal, no model artifact — so those halves are the API specs' |
| `make verify` | met | `make verify` exited 0 on this branch |

### The release checklist — not done here

**Status: not performed.** This PR ends at the checklist; each step below is the release session's, and each
has its own verification.

1. **The version bump, on `dev`.** `docs/versioning.md` picks the number from the commits since the last tag —
   any `feat` is MINOR, only `fix`/`perf` is PATCH — and the branch carries exactly two edits: `CHANGELOG.md`'s
   `## [Unreleased]` becomes `## [X.Y.Z] — YYYY-MM-DD` with its compare links, and `PRODUCT_VERSION` in
   `apps/api/src/config/version.ts`. Checked by: `git log --oneline "$LAST"..origin/dev` names every entry the
   number covers, and `check` is green on the squash.
2. **The promotion PR, `dev` → `main`.** `gh pr create --base main --head dev --title "chore(release): promote
   vX.Y.Z"`, then `gh pr merge <n> --merge` — never `--squash`, which rewrites every SHA and permanently diverges
   the branches. Checked by: its diff is the release and nothing else.
3. **The tag, which is the deploy.** `git tag -a vX.Y.Z "$(git rev-parse origin/main)" -m "vX.Y.Z"` and
   `git push origin vX.Y.Z`, after confirming `git rev-parse vX.Y.Z^{commit}` equals `origin/main` and that
   nothing merged into `dev` between the promotion and the tag. Checked by: `deploy.yml` accepts the tag — it
   refuses one that is not an ancestor of `origin/main`.
4. **The deployed-version check.** `curl -s https://knowledge.hrustalq.dev/api/docs-json` must report
   `.info.version` equal to the tag (a 200 alone only proves the box is up), every Knowledge container must
   report `:vX.Y.Z`, and `/api/health` must be healthy — the serving compose stack is deployed separately from
   the tag, per `references/release-and-deploy.md`.

## Appendix

### Probe

Everything below ran on 2026-12-03 on the machine described in § Method. The probe lives in
`~/.hermes/cache/scratch/voice-probe-1412/` — a cache, so the commands, versions and output lines are recorded here
rather than the scripts being committed.

```bash
cd ~/.hermes/cache/scratch/voice-probe-1412
mkdir -p clips out
/opt/homebrew/bin/python3.14 -m venv venv
./venv/bin/pip install torch torchaudio speechbrain pyannote.audio onnx onnxruntime onnxscript

# the texts the synthetic clips read: two per voice, different content, ~22-24 s at the default rate
RU_A='Сегодня мы обсудили результаты прошлого квартала и договорились, что команда сосредоточится на трёх главных направлениях: качестве поиска, скорости загрузки документов и удобстве работы с расшифровками встреч. Каждое направление получит отдельного ответственного и срок в две недели. После встречи я разошлю короткое резюме и попрошу каждого подтвердить свои задачи в письме.'
RU_B='Записываю эту мысль, пока не забыл: нужно перепроверить, как система ведёт себя, когда в одном разговоре участвуют шесть человек и микрофон у каждого свой. Особенно интересно, что произойдёт, если двое говорят одновременно, а третий молчит большую часть встречи. Ещё стоит посмотреть, не путает ли она людей с похожим тембром голоса.'
EN_A='Today we reviewed the results of the previous quarter and agreed that the team should focus on three main areas: search quality, document upload speed, and the usability of meeting transcripts. Each area will get its own owner and a two-week deadline. After the meeting I will send a short summary and ask everyone to confirm their action items in writing.'
EN_B='Making a note before I forget: we need to check how the system behaves when six people join the same call, each with their own microphone. I am especially curious what happens when two of them speak at once while a third stays quiet for most of the meeting. We should also check whether it confuses people with similar voices.'

say -v Milena   -o ru_milena_a.wav   --file-format=WAVE --data-format=LEI16@16000 "$RU_A"
say -v Milena   -o ru_milena_b.wav   --file-format=WAVE --data-format=LEI16@16000 "$RU_B"
say -v Samantha -o en_samantha_a.wav --file-format=WAVE --data-format=LEI16@16000 "$EN_A"
say -v Samantha -o en_samantha_b.wav --file-format=WAVE --data-format=LEI16@16000 "$EN_B"
say -v Daniel   -o en_daniel_a.wav   --file-format=WAVE --data-format=LEI16@16000 "$EN_A"

# the two public-domain readings, then 20 s excerpts at 0:30/2:30 (section 00) and 1:00/3:00 (section 01)
B=https://archive.org/download/chortova_kukla_2211_librivox
curl -sL "$B/chortovakukla_00_gippius_64kb.mp3" -o chortovakukla_00_gippius_64kb.mp3
curl -sL "$B/chortovakukla_01_gippius_64kb.mp3" -o chortovakukla_01_gippius_64kb.mp3
ffmpeg -ss 30  -t 20 -i chortovakukla_00_gippius_64kb.mp3 -ar 16000 -ac 1 -c:a pcm_s16le clips/ru_ponomarenko_a.wav
ffmpeg -ss 150 -t 20 -i chortovakukla_00_gippius_64kb.mp3 -ar 16000 -ac 1 -c:a pcm_s16le clips/ru_ponomarenko_b.wav
ffmpeg -ss 60  -t 20 -i chortovakukla_01_gippius_64kb.mp3 -ar 16000 -ac 1 -c:a pcm_s16le clips/ru_chulsky_a.wav
ffmpeg -ss 180 -t 20 -i chortovakukla_01_gippius_64kb.mp3 -ar 16000 -ac 1 -c:a pcm_s16le clips/ru_chulsky_b.wav

# the synthetic clips: pad to 20 s, then trim, so every clip is exactly 20.000 s
for v in ru_milena_a ru_milena_b en_samantha_a en_samantha_b en_daniel_a; do
  ffmpeg -i "$v.wav" -af "apad=whole_dur=20,atrim=0:20" -ar 16000 -ac 1 -c:a pcm_s16le "clips/$v.wav"
done

# embeddings, then pairwise cosine
./venv/bin/python probe.py ecapa      clips out/ecapa.json
./venv/bin/python probe.py wespeaker  clips out/wespeaker.json
./venv/bin/python -c "from pyannote.audio import Model; Model.from_pretrained('pyannote/embedding')"   # 401, quoted below

# latency, file read excluded (one cold pass, then three warm per clip)
./venv/bin/python latency.py ecapa     clips out/t-ecapa.json
./venv/bin/python latency.py wespeaker clips out/t-wespeaker.json
./venv/bin/python latency.py onnx      clips out/t-onnx.json

# ONNX export and the parity check against the torch embeddings
./venv/bin/python onnx_export.py out/ecapa.onnx

# the store, on a throwaway container of the repo's pinned image (never the dev server)
docker run -d --name voiceprobe-1412 -p 127.0.0.1:24980:2480 \
  -e JAVA_OPTS="-Darcadedb.server.rootPassword=<throwaway> -Darcadedb.server.defaultDatabases=voiceprobe1412[root]" \
  arcadedata/arcadedb:26.11.1@sha256:22a049898f34f01c256b56a1ba95fb01d32e5e14755d3c4367415c8e55ae5035
/opt/homebrew/bin/python3.14 arcade_probe.py     # DDL, a ws1/ws2 query, a wrong-dimension insert
docker rm -f voiceprobe-1412
```

Versions for the block above: `torch 2.15.0`, `torchaudio 2.11.1`, `speechbrain 1.1.2`, `pyannote.audio 4.1.1`,
`onnx 1.23.2`, `onnxscript 0.7.2`, `onnxruntime 1.32.0`, `numpy 2.5.5`, `soundfile 0.14.0`; the ArcadeDB image is
pinned by digest in the `docker run` line and in `docker-compose.yml`. The probe database's root password was a
throwaway value in an ephemeral container, never a credential this repository or its deployments use; it is elided
here and the container was removed.

Artefacts and hashes (sha256):

| artefact | size | sha256 |
| --- | --- | --- |
| `speechbrain/spkrec-ecapa-voxceleb` @ `0f99f2d0ebe89ac095bcc5903c4dd8f72b367286`, `embedding_model.ckpt` | 83,316,686 B | `0575cb64845e6b9a10db9bcb74d5ac32b326b8dc90352671d345e2ee3d0126a2` |
| `pyannote/wespeaker-voxceleb-resnet34-LM` @ `837717ddb9ff5507820346191109dc79c958d614`, `pytorch_model.bin` | 26,645,418 B | `366edf44f4c80889a3eb7a9d7bdf02c4aede3127f7dd15e274dcdb826b143c56` |
| exported `ecapa.onnx` | 711,847 B | `9c1910c708a1531f891e12ba2cd1bdb40a7bfe5dcb4cf5722ab60b3982e47be6` |
| exported `ecapa.onnx.data` (fp32 weights) | 83,418,688 B | `1144f64778640fa8f18b52ea475d33fb38549ee3c67c1cbdebd32fe3d4f86024` |

Measured output lines:

```
ecapa:      dimension 192  load 0.41 s (cached; 14.66 s on the first, downloading run)
            same_scores [0.8699, 0.8807, 0.9638, 0.9701]
            diff_scores min -0.0118  max 0.2730
            warm 0.137 s / cold 0.145 s   rss 447.8 MB loaded, 903.0 MB peak
wespeaker:  dimension 256  load 2.10 s (17.79 s on the first run)
            same_scores [0.8426, 0.9141, 0.9620, 0.9800]
            diff_scores min -0.0673  max 0.3551
            warm 0.304 s / cold 0.308 s   rss 553.2 MB loaded, 1036.6 MB peak
onnx:       ort 1.32.0   warm 0.168 s / cold 0.186 s   rss 228.2 MB loaded, 877.1 MB peak
            cos(torch, onnx) = 1.000000 on all nine clips
pyannote/embedding:
            GatedRepoError: 401 Client Error … Access to model pyannote/embedding is restricted.
            You must have access to it and be authenticated to access it. Please log in.
```

Store probe (ArcadeDB 26.11.1, throwaway database):

```
DDL ok | CREATE INDEX IF NOT EXISTS ON VoiceProfile (embedding) LSM_VECTOR METADATA { dimensions: 192, similarity: 'COSINE' }
DDL ok | CREATE INDEX IF NOT EXISTS ON Chunk (embedding) LSM_VECTOR METADATA { dimensions: 384, similarity: 'COSINE' }
schema: VoiceProfile [{'name': 'VoiceProfile[embedding]', 'type': 'LSM_VECTOR', 'dimensions': 192, 'scoring': 'distance_lower_is_better:COSINE'}]
schema: Chunk        [{'name': 'Chunk[embedding]',        'type': 'LSM_VECTOR', 'dimensions': 384, 'scoring': 'distance_lower_is_better:COSINE'}]
neighbors ws1: [{"profileId": "p2", "userId": "u2", "workspaceId": "ws1", "distance": 1.0318401},
                {"profileId": "p1", "userId": "u1", "workspaceId": "ws1", "distance": 1.0861568}]
neighbors ws2: [{"profileId": "p3", "distance": 0.92885506}]   # p3 is nearest overall, and never appears in a ws1 query
wrong-dim insert: 400 java.lang.IllegalArgumentException: Vector dimension does not match index dimension 192: got float[] of length 384
DELETE VERTEX VoiceProfile WHERE profileId = :id
  400 CommandSQLParsingException: SQL syntax error at line 1, column 14: missing FROM at 'VoiceProfile'
DELETE FROM VoiceProfile WHERE profileId = :id AND workspaceId = :ws
  {"count": 1}
```

The dev stack's own ArcadeDB could not be used: its `-Darcadedb.server.rootPassword` (from `docker-compose.yml`)
and the credentials in `.env` no longer match the password the running server was first booted with, so every
request answers 401. The container above is the same pinned image on an ephemeral port, and it was removed after the
probe.
