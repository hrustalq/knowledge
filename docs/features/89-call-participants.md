# 89 — Call participants: who spoke in a recording

Issue [#1412](https://github.com/hrustalq/knowledge/issues/1412), phase 0 of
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
