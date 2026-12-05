#!/usr/bin/env node
/**
 * The speaker-evaluation corpus builder (#1575, docs/features/89 § Thresholds).
 *
 * The manifest is the recipe and the provenance; this script turns it into the
 * corpus the harness scores. `--check` validates the recipe with no network and
 * no writes and prints the counts; a build fetches the LibriVox masters,
 * generates the `say` masters, cuts every enrollment and turn, assembles each
 * call in memory, encodes Opus and writes `corpus/build.json` with every hash.
 *
 * **Nothing here touches the product.** The 3 s floor, the 20 s cap and the
 * 8-turn bound belong to `SpeakerSamplingService`; the harness calls it. This
 * file only produces audio and the scored truth (`corpus/calls/<id>.json`).
 *
 * **Deterministic.** Gap lengths come from a mulberry32 stream seeded by the
 * call id, noise from a second stream, every cut offset from the manifest. The
 * same sources produce the same audio: the decoded PCM is byte-identical across
 * builds. The Opus bytes are not — libopus versions differ and the Ogg muxer
 * gives every file a random stream serial — so `build.json`'s hashes identify a
 * build as evidence, never as a byte-for-byte gate.
 *
 * Usage:
 *   node scripts/speaker-eval/build.mjs --check
 *   node scripts/speaker-eval/build.mjs [--only ru|en]
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';

const run = promisify(execFile);

const HERE = dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = join(HERE, 'manifest.json');
const CORPUS_DIR = join(HERE, 'corpus');
const CALLS_DIR = join(CORPUS_DIR, 'calls');
const ENROLLMENTS_DIR = join(CORPUS_DIR, 'enrollments');
const OUT_DIR = join(HERE, 'out');
const SOURCES_DIR = join(OUT_DIR, 'sources');

const SAMPLE_RATE = 16000;
const MIN_TURN_SECONDS = 1.0;
const SHORT_TURN_MIN_SECONDS = 2.0;
const SHORT_TURN_MAX_SECONDS = 2.5;
const MAX_TURN_SECONDS = 10;
/** The product's 3 s sampling floor, mirrored only to validate a short-turn label's shape — the builder never samples. */
const VOICE_FLOOR_SECONDS = 3;
const MIN_CALL_SECONDS = 60;
const MAX_CALL_SECONDS = 90;
const MIN_ENROLL_SECONDS = 30;
const MAX_ENROLL_SECONDS = 45;
const ENROLL_GAP_SECONDS = 5;
const TURNS_MIN = 8;
const TURNS_MAX = 16;
const ECHO_DELAY_SECONDS = 0.15;
const ECHO_GAIN = 0.25; // −12 dB, one tap
const PEAK_DBFS = -3;
const PEAK = 10 ** (PEAK_DBFS / 20);

/** The formats `manifest.json` may declare. */
const LANGUAGES = new Set(['ru', 'en']);
const SOURCE_KINDS = new Set(['librivox', 'say']);
const CODECS = new Set([16, 24]);
const NOISE_DBS = new Set([10, 20]);
const CONDITION_KEYS = ['codec', 'noiseDb', 'echo', 'overlap', 'metadata', 'shortTurns', 'twoSource'];

/** Nearest thousandth: the built JSON's unit, so `--check` and a build agree on a duration. */
const round3 = (seconds) => Math.round(seconds * 1000) / 1000;

/** Mulberry32: a 32-bit stream small enough to reimplement in the specs that need the same timeline. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a over the call id: stable across platforms and Node versions, unlike `Math.random`. */
export function seedFor(id) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * One call's timeline, expanded deterministically from its recipe. Gaps are
 * drawn from `gapSeconds` in order; a turn listed in `overlapAt` starts
 * `overlapSeconds` before the previous turn ends, so both labels keep their own
 * span. Labels are the roster's names when metadata is present and
 * `Speaker N` in order of first speak otherwise — never a name in a
 * no-metadata call, which would let `resolveSpeakers`' own name rung answer.
 */
export function expandCall(call) {
  const recipe = call.recipe;
  const rand = mulberry32(seedFor(call.id));
  const [gapMin, gapMax] = recipe.gapSeconds;
  const overlapAt = new Set(recipe.overlapAt ?? []);
  const firstSpoke = new Map();
  const raw = [];
  let cursor = 0;
  recipe.turns.forEach((turn, index) => {
    const start = index === 0 ? 0 : overlapAt.has(index) ? cursor - recipe.overlapSeconds : cursor + gapMin + rand() * (gapMax - gapMin);
    const end = start + turn.seconds;
    raw.push({ start: round3(start), end: round3(end), speaker: turn.speaker, offset: turn.offset, seconds: turn.seconds, sourceId: turn.sourceId ?? null });
    if (!firstSpoke.has(turn.speaker)) firstSpoke.set(turn.speaker, index);
    cursor = end;
  });
  const order = [...firstSpoke].sort((a, b) => a[1] - b[1]).map(([speaker]) => speaker);
  const rosterLabel = new Map((call.roster ?? []).map((entry) => [entry.speaker, entry.label]));
  const turns = raw.map((turn) => ({
    ...turn,
    label: call.roster ? rosterLabel.get(turn.speaker) : `Speaker ${order.indexOf(turn.speaker) + 1}`,
  }));
  return { turns, duration: round3(cursor) };
}

/** The file a source's master lives at under `out/sources/`. */
export function sourceFile(source) {
  return source.kind === 'librivox' ? basename(new URL(source.url).pathname) : `${source.id}.wav`;
}

/** A turn's master: its own `sourceId` override, the speaker's test source, or the enrollment source. */
function turnSource(turn, speaker, sources) {
  const id = turn.sourceId ?? speaker.testSourceId ?? speaker.enrollment.sourceId;
  return sources.get(id);
}

/** sha256 of a file's bytes. */
export async function sha256File(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

/** One cut of `seconds` from `offset`, exactly `round(seconds * rate)` float32 samples (zero-padded, never padded with noise). */
async function cut(sourcePath, offset, seconds) {
  const dir = await mkdtemp(join(tmpdir(), 'speaker-eval-cut-'));
  const out = join(dir, 'cut.f32');
  try {
    await run(
      'ffmpeg',
      ['-v', 'error', '-ss', String(offset), '-t', String(seconds), '-i', sourcePath, '-vn', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 'f32le', out],
      { maxBuffer: 8 * 1024 * 1024 },
    );
    const bytes = await readFile(out);
    const pcm = new Float32Array(Math.round(seconds * SAMPLE_RATE));
    const got = Math.min(pcm.length, Math.floor(bytes.byteLength / 4));
    for (let i = 0; i < got; i++) pcm[i] = bytes.readFloatLE(i * 4);
    return pcm;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** 16 kHz mono PCM16 WAV — what `VoiceEmbeddingService.decode` reads. */
function wav16(pcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length * 2, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length * 2, 40);
  const body = Buffer.alloc(pcm.length * 2);
  for (let i = 0; i < pcm.length; i++) {
    const sample = Math.max(-1, Math.min(1, pcm[i]));
    body.writeInt16LE(Math.round(sample * 32767), i * 2);
  }
  return Buffer.concat([header, body]);
}

/** Pink noise from a seeded white stream (Paul Kellet's ×7 filter). Its scale is irrelevant: the gain is measured. */
function pinkNoise(length, rand) {
  const out = new Float32Array(length);
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;
  for (let i = 0; i < length; i++) {
    const white = rand() * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.969 * b2 + white * 0.153852;
    b3 = 0.8665 * b3 + white * 0.3104856;
    b4 = 0.55 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.016898;
    out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) / 5;
    b6 = white * 0.115926;
  }
  return out;
}

const rms = (values, mask) => {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < values.length; i++) {
    if (mask && !mask[i]) continue;
    sum += values[i] * values[i];
    count++;
  }
  return count ? Math.sqrt(sum / count) : 0;
};

/**
 * The manifest as errors and counts. Pure except for the optional hash read:
 * `--check` never downloads and never writes, so a missing cached master is not
 * an error; a cached file that hashes differently is.
 */
export async function inspect(manifest, { hashCache = false } = {}) {
  const errors = [];
  const problem = (where, message) => errors.push(`${where}: ${message}`);
  const sources = new Map();
  const speakers = new Map();

  if (manifest.version !== 1) problem('manifest', 'version must be 1');
  if (!Array.isArray(manifest.sources) || manifest.sources.length === 0) problem('manifest', 'sources must be a non-empty array');
  if (!Array.isArray(manifest.speakers) || manifest.speakers.length === 0) problem('manifest', 'speakers must be a non-empty array');
  if (!Array.isArray(manifest.calls) || manifest.calls.length === 0) problem('manifest', 'calls must be a non-empty array');

  for (const source of manifest.sources ?? []) {
    const where = `source ${source.id}`;
    if (!source.id || sources.has(source.id)) problem(where, 'id is missing or repeated');
    if (!SOURCE_KINDS.has(source.kind)) problem(where, `kind must be one of ${[...SOURCE_KINDS].join('/')}`);
    if (!Number.isFinite(source.durationSeconds) || source.durationSeconds <= 1) problem(where, 'durationSeconds must be > 1');
    if (!/^[0-9a-f]{64}$/.test(source.sha256 ?? '')) problem(where, 'sha256 must be 64 lowercase hex characters');
    if (!source.licence) problem(where, 'licence is required');
    if (source.kind === 'librivox' && !/^https?:\/\//.test(source.url ?? '')) problem(where, 'url must be http(s)');
    if (source.kind === 'say' && (!source.voice || !source.text)) problem(where, 'voice and text are required');
    sources.set(source.id, source);
    if (hashCache && existsSync(join(SOURCES_DIR, sourceFile(source)))) {
      const actual = await sha256File(join(SOURCES_DIR, sourceFile(source)));
      if (actual !== source.sha256) problem(where, `cached master hashes ${actual}, not the pinned ${source.sha256}`);
    }
  }

  for (const speaker of manifest.speakers ?? []) {
    const where = `speaker ${speaker.id}`;
    if (!speaker.id || speakers.has(speaker.id)) problem(where, 'id is missing or repeated');
    if (!LANGUAGES.has(speaker.language)) problem(where, `language must be one of ${[...LANGUAGES].join('/')}`);
    if (!speaker.displayName) problem(where, 'displayName is required');
    if (typeof speaker.enrolled !== 'boolean') problem(where, 'enrolled must be a boolean');
    speakers.set(speaker.id, speaker);
    if (speaker.enrolled) {
      const enrollment = speaker.enrollment;
      if (!enrollment) {
        problem(where, 'an enrolled speaker needs an enrollment range');
      } else {
        const source = sources.get(enrollment.sourceId);
        if (!source) problem(where, `enrollment.sourceId ${enrollment.sourceId} is not a source`);
        else if (!(enrollment.start >= 0 && enrollment.end > enrollment.start && enrollment.end <= source.durationSeconds)) {
          problem(where, `enrollment ${enrollment.start}-${enrollment.end}s is outside ${enrollment.sourceId} (${source.durationSeconds}s)`);
        } else {
          const length = enrollment.end - enrollment.start;
          if (length < MIN_ENROLL_SECONDS || length > MAX_ENROLL_SECONDS) {
            problem(where, `enrollment is ${length}s, outside ${MIN_ENROLL_SECONDS}-${MAX_ENROLL_SECONDS}s`);
          }
        }
      }
    } else if (speaker.enrollment) {
      problem(where, 'a guest is not enrolled and must not carry an enrollment');
    }
    if (speaker.testSourceId && !sources.has(speaker.testSourceId)) problem(where, `testSourceId ${speaker.testSourceId} is not a source`);
  }

  const calls = manifest.calls ?? [];
  const seenCalls = new Set();
  const perLanguage = new Map();
  for (const call of calls) {
    const where = `call ${call.id}`;
    if (!call.id || seenCalls.has(call.id)) problem(where, 'id is missing or repeated');
    seenCalls.add(call.id);
    if (!LANGUAGES.has(call.language)) problem(where, `language must be one of ${[...LANGUAGES].join('/')}`);
    const conditions = call.conditions ?? {};
    if (!CODECS.has(conditions.codec)) problem(where, 'codec must be 16 or 24');
    if (conditions.noiseDb !== null && !NOISE_DBS.has(conditions.noiseDb)) problem(where, 'noiseDb must be null, 10 or 20');
    for (const key of ['echo', 'overlap', 'metadata', 'shortTurns', 'twoSource']) {
      if (typeof conditions[key] !== 'boolean') problem(where, `conditions.${key} must be a boolean`);
    }
    for (const key of Object.keys(conditions)) {
      if (!CONDITION_KEYS.includes(key)) problem(where, `unknown condition ${key}`);
    }

    const recipe = call.recipe ?? {};
    const turns = recipe.turns ?? [];
    if (!Number.isInteger(recipe.seed)) problem(where, 'recipe.seed must be an integer');
    if (!Array.isArray(recipe.gapSeconds) || recipe.gapSeconds.length !== 2) problem(where, 'recipe.gapSeconds must be [min, max]');
    else {
      const [min, max] = recipe.gapSeconds;
      if (!(min >= 0 && max >= min && max <= 2)) problem(where, 'recipe.gapSeconds must satisfy 0 <= min <= max <= 2');
    }
    if (turns.length < TURNS_MIN || turns.length > TURNS_MAX) problem(where, `has ${turns.length} turns, outside ${TURNS_MIN}-${TURNS_MAX}`);
    if (call.roster && conditions.metadata !== true) problem(where, 'a roster is only valid on a metadata call');
    if (!call.roster && conditions.metadata === true) problem(where, 'a metadata call needs a roster');

    const roster = new Map((call.roster ?? []).map((entry) => [entry.speaker, entry.label]));
    if (call.roster) {
      const seenLabels = new Set();
      for (const entry of call.roster) {
        if (!entry.speaker || !entry.label) problem(where, 'every roster entry needs speaker and label');
        if (seenLabels.has(entry.label)) problem(where, `roster label ${entry.label} is repeated`);
        seenLabels.add(entry.label);
        if (/^Speaker \d+$/.test(entry.label)) problem(where, 'a roster label must be a name, not a numbered voice');
      }
    }

    const durations = new Map();
    for (const turn of turns) {
      const speaker = speakers.get(turn.speaker);
      const turnWhere = `${where} turn ${turn.speaker}`;
      if (!speaker) {
        problem(turnWhere, 'speaker is not declared');
        continue;
      }
      if (speaker.language !== call.language) problem(turnWhere, `speaker is ${speaker.language}, call is ${call.language}`);
      if (!Number.isFinite(turn.seconds) || turn.seconds <= 0) problem(turnWhere, 'seconds must be positive');
      if (!Number.isFinite(turn.offset) || turn.offset < 0) problem(turnWhere, 'offset must be a non-negative number');
      if (turn.seconds > MAX_TURN_SECONDS) problem(turnWhere, `${turn.seconds}s is longer than ${MAX_TURN_SECONDS}s`);
      if (conditions.shortTurns) {
        if (turn.seconds < VOICE_FLOOR_SECONDS && (turn.seconds < SHORT_TURN_MIN_SECONDS || turn.seconds > SHORT_TURN_MAX_SECONDS)) {
          problem(turnWhere, `${turn.seconds}s is neither a normal turn (3-10s) nor a short one (2-2.5s)`);
        }
      } else if (turn.seconds < MIN_TURN_SECONDS) {
        problem(turnWhere, `${turn.seconds}s is shorter than ${MIN_TURN_SECONDS}s on a normal call`);
      }
      const source = turnSource(turn, speaker, sources);
      if (!source) {
        problem(turnWhere, 'no source resolves for the turn');
        continue;
      }
      if (turn.offset + turn.seconds > source.durationSeconds - 0.2) {
        problem(turnWhere, `${turn.offset}+${turn.seconds}s leaves less than 0.2s of ${source.id} (${source.durationSeconds}s)`);
      }
      if (speaker.enrollment && source.id === speaker.enrollment.sourceId) {
        const { start, end } = speaker.enrollment;
        const disjoint = turn.offset >= end + ENROLL_GAP_SECONDS || turn.offset + turn.seconds <= start - ENROLL_GAP_SECONDS;
        if (!disjoint) problem(turnWhere, `offset ${turn.offset}s is within ${ENROLL_GAP_SECONDS}s of the enrollment ${start}-${end}s`);
      }
      if (call.roster && !roster.has(turn.speaker)) problem(turnWhere, 'the roster does not name this speaker');
      durations.set(turn.speaker, (durations.get(turn.speaker) ?? 0) + turn.seconds);
    }

    const overlapAt = recipe.overlapAt ?? [];
    if (conditions.overlap) {
      if (!(recipe.overlapSeconds > 0)) problem(where, 'an overlap call needs recipe.overlapSeconds');
      if (overlapAt.length === 0) problem(where, 'an overlap call needs recipe.overlapAt');
      for (const index of overlapAt) {
        if (!Number.isInteger(index) || index < 1 || index >= turns.length) problem(where, `overlapAt ${index} is not a turn index`);
      }
    } else if (recipe.overlapSeconds || overlapAt.length > 0) {
      problem(where, 'overlapSeconds/overlapAt declared without conditions.overlap');
    }

    const expanded = expandCall(call);
    if (expanded.duration < MIN_CALL_SECONDS || expanded.duration > MAX_CALL_SECONDS) {
      problem(where, `expands to ${expanded.duration}s, outside ${MIN_CALL_SECONDS}-${MAX_CALL_SECONDS}s`);
    }
    for (const index of overlapAt) {
      const previous = expanded.turns[index - 1];
      const turn = expanded.turns[index];
      if (!(turn.start > previous.start + 0.5 && turn.start < previous.end)) {
        problem(where, `overlapAt ${index} does not start inside the previous turn`);
      }
    }

    const enrolledLabels = new Set();
    const belowFloor = [];
    for (const [speakerId, seconds] of durations) {
      const speaker = speakers.get(speakerId);
      if (!speaker) continue;
      if (speaker.enrolled) {
        enrolledLabels.add(speakerId);
        if (seconds < VOICE_FLOOR_SECONDS) belowFloor.push([speakerId, seconds]);
      }
    }
    if (conditions.shortTurns) {
      if (belowFloor.length !== 1) problem(where, `a short-turn call must leave exactly one enrolled label below ${VOICE_FLOOR_SECONDS}s, found ${belowFloor.length}`);
      else if (belowFloor[0][1] < SHORT_TURN_MIN_SECONDS || belowFloor[0][1] > SHORT_TURN_MAX_SECONDS) {
        problem(where, `the below-floor label has ${belowFloor[0][1]}s, expected 2-2.5s`);
      }
    } else if (belowFloor.length > 0) {
      problem(where, `${belowFloor.map(([id, seconds]) => `${id}=${seconds}s`).join(', ')} below the ${VOICE_FLOOR_SECONDS}s floor on a normal call`);
    }

    const entry = perLanguage.get(call.language) ?? {
      calls: 0,
      turns: 0,
      enrolledLabels: 0,
      voiceEligibleLabels: 0,
      conditions: Object.fromEntries(CONDITION_KEYS.map((key) => [key, new Map()])),
      guests: 0,
      speakers: new Set(),
    };
    entry.calls += 1;
    entry.turns += turns.length;
    entry.enrolledLabels += enrolledLabels.size;
    if (!conditions.metadata) entry.voiceEligibleLabels += enrolledLabels.size;
    const hasGuest = [...durations.keys()].some((id) => speakers.get(id)?.enrolled === false);
    if (hasGuest) entry.guests += 1;
    for (const key of CONDITION_KEYS) {
      const value = conditions[key];
      const bucket = entry.conditions[key];
      bucket.set(value, (bucket.get(value) ?? 0) + 1);
    }
    for (const speakerId of durations.keys()) entry.speakers.add(speakerId);
    perLanguage.set(call.language, entry);
  }

  for (const language of LANGUAGES) {
    const entry = perLanguage.get(language);
    if (!entry) continue;
    const where = `language ${language}`;
    if (entry.calls < 12) problem(where, `has ${entry.calls} calls, fewer than 12`);
    const count = (key, value) => entry.conditions[key].get(value) ?? 0;
    if (count('codec', 16) < 2 || count('codec', 24) < 2) problem(where, 'needs at least two calls at each codec');
    if (count('noiseDb', 20) < 2 || count('noiseDb', 10) < 2) problem(where, 'needs at least two calls at each noise level');
    if (count('echo', true) < 1) problem(where, 'needs an echo call');
    if (count('overlap', true) < 1) problem(where, 'needs an overlap call');
    if (count('metadata', true) < 1 || count('metadata', false) < 1) problem(where, 'needs calls with and without metadata');
    if (count('shortTurns', true) < 2) problem(where, 'needs two calls with 2-2.5s turns');
    if (entry.guests < 3) problem(where, `a guest appears in ${entry.guests} calls, fewer than 3`);
    if (language === 'en' && count('twoSource', true) < 2) problem(where, 'needs two calls whose test turns come from a second recording');
  }

  const totals = {
    sources: sources.size,
    speakers: speakers.size,
    enrolledSpeakers: [...speakers.values()].filter((s) => s.enrolled).length,
    calls: calls.length,
    turns: [...perLanguage.values()].reduce((sum, entry) => sum + entry.turns, 0),
    enrolledLabels: [...perLanguage.values()].reduce((sum, entry) => sum + entry.enrolledLabels, 0),
    voiceEligibleLabels: [...perLanguage.values()].reduce((sum, entry) => sum + entry.voiceEligibleLabels, 0),
  };
  if (totals.calls < 24) problem('totals', `${totals.calls} calls, fewer than 24`);
  if (totals.turns < 240) problem('totals', `${totals.turns} turns, fewer than 240`);
  if (totals.enrolledLabels < 120) problem('totals', `${totals.enrolledLabels} labels whose true speaker is enrolled, fewer than 120`);

  return { errors, totals, perLanguage };
}

/** Print the counts `--check` promises, deterministically. */
function printCounts(manifest, { totals, perLanguage }) {
  console.log(`manifest: ${MANIFEST_PATH}`);
  console.log(`sources: ${totals.sources} (${manifest.sources.filter((s) => s.kind === 'librivox').length} librivox, ${manifest.sources.filter((s) => s.kind === 'say').length} say)`);
  console.log(`speakers: ${totals.speakers} (${totals.enrolledSpeakers} enrolled, ${totals.speakers - totals.enrolledSpeakers} guests)`);
  for (const language of LANGUAGES) {
    const entry = perLanguage.get(language);
    if (!entry) continue;
    const condition = (key) =>
      [...entry.conditions[key]]
        .sort(([a], [b]) => String(a).localeCompare(String(b)))
        .map(([value, n]) => `${value === null ? 'none' : value}=${n}`)
        .join(' ');
    console.log(`${language}: ${entry.calls} calls, ${entry.turns} turns, ${entry.enrolledLabels} enrolled labels, ${entry.voiceEligibleLabels} voice-eligible labels, ${entry.guests} guest calls`);
    console.log(`  codec: ${condition('codec')}; noiseDb: ${condition('noiseDb')}; echo: ${condition('echo')}; overlap: ${condition('overlap')}`);
    console.log(`  metadata: ${condition('metadata')}; shortTurns: ${condition('shortTurns')}; twoSource: ${condition('twoSource')}`);
  }
  console.log(`totals: ${totals.calls} calls, ${totals.turns} turns, ${totals.enrolledLabels} enrolled labels, ${totals.voiceEligibleLabels} voice-eligible labels`);
}

/** A missing master is fetched (or generated); an existing one is never replaced behind the pinned hash. */
async function ensureSource(source, { checkOnly }) {
  const path = join(SOURCES_DIR, sourceFile(source));
  if (existsSync(path)) {
    const actual = await sha256File(path);
    if (actual !== source.sha256) {
      throw new Error(`${source.id}: the cached master ${path} hashes ${actual}, not the pinned ${source.sha256}`);
    }
    return path;
  }
  if (checkOnly) return null;
  if (source.kind === 'librivox') {
    try {
      await run('curl', ['-fL', '--retry', '2', '--connect-timeout', '20', source.url, '-o', path], { maxBuffer: 1024 * 1024 });
    } catch (error) {
      throw new Error(`${source.id}: download failed (${source.url}): ${error.stderr?.toString().trim() || error.message}`);
    }
  } else {
    await run('say', ['-v', source.voice, '-o', path, '--file-format=WAVE', '--data-format=LEI16@16000', source.text], { maxBuffer: 1024 * 1024 });
  }
  const actual = await sha256File(path);
  if (actual !== source.sha256) {
    throw new Error(`${source.id}: the freshly produced master hashes ${actual}, not the pinned ${source.sha256}; the manifest's provenance changed`);
  }
  return path;
}

/** Every enrolled speaker's 30-45 s clip, cut whole and written as PCM16 WAV. */
async function buildEnrollments(manifest, sources, only) {
  await mkdir(ENROLLMENTS_DIR, { recursive: true });
  const paths = new Map();
  for (const speaker of manifest.speakers) {
    if (!speaker.enrolled) continue;
    if (only && speaker.language !== only) continue;
    const source = sources.get(speaker.enrollment.sourceId);
    const seconds = speaker.enrollment.end - speaker.enrollment.start;
    const pcm = await cut(join(SOURCES_DIR, sourceFile(source)), speaker.enrollment.start, seconds);
    const path = join(ENROLLMENTS_DIR, `${speaker.id}.wav`);
    await writeFile(path, wav16(pcm));
    paths.set(speaker.id, path);
  }
  return paths;
}

/** One call: mix, noise, echo, normalise, encode Opus, decode-verify, write the scored truth. */
async function buildCall(call, manifest, sources) {
  const speakers = new Map(manifest.speakers.map((speaker) => [speaker.id, speaker]));
  const expanded = expandCall(call);
  const length = Math.ceil(expanded.duration * SAMPLE_RATE);
  const mix = new Float32Array(length);
  const speech = new Uint8Array(length);
  for (const turn of expanded.turns) {
    const source = turnSource(turn, speakers.get(turn.speaker), sources);
    const pcm = await cut(join(SOURCES_DIR, sourceFile(source)), turn.offset, turn.seconds);
    const at = Math.round(turn.start * SAMPLE_RATE);
    const end = Math.min(length, at + pcm.length);
    for (let i = 0; i < end - at; i++) mix[at + i] += pcm[i];
    if (end > at) speech.fill(1, at, end);
  }

  const speechRms = rms(mix, speech);
  if (!(speechRms > 0)) throw new Error(`${call.id}: the mixed call has no speech`);
  let achievedSnr = null;
  if (call.conditions.noiseDb !== null) {
    const noise = pinkNoise(length, mulberry32(seedFor(`${call.id}:noise`)));
    const noiseRms = rms(noise, speech);
    if (!(noiseRms > 0)) throw new Error(`${call.id}: the noise buffer is silent`);
    // The pink filter's output is not unit RMS, so the measured value is divided
    // out: the gain that hits the declared SNR is speechRms / (10^(snr/20) * noiseRms).
    const gain = speechRms / (10 ** (call.conditions.noiseDb / 20) * noiseRms);
    for (let i = 0; i < length; i++) mix[i] += noise[i] * gain;
    achievedSnr = round3(20 * Math.log10(speechRms / (noiseRms * gain)));
  }

  if (call.conditions.echo) {
    const delay = Math.round(ECHO_DELAY_SECONDS * SAMPLE_RATE);
    const dry = mix.slice();
    for (let i = delay; i < length; i++) mix[i] += ECHO_GAIN * dry[i - delay];
  }

  let peak = 0;
  for (let i = 0; i < length; i++) peak = Math.max(peak, Math.abs(mix[i]));
  if (!(peak > 0)) throw new Error(`${call.id}: the mix peaked at zero`);
  const scale = PEAK / peak;
  for (let i = 0; i < length; i++) mix[i] *= scale;

  const dir = await mkdtemp(join(tmpdir(), 'speaker-eval-call-'));
  try {
    const raw = join(dir, 'call.f32');
    const bytes = Buffer.alloc(mix.length * 4);
    for (let i = 0; i < mix.length; i++) bytes.writeFloatLE(mix[i], i * 4);
    await writeFile(raw, bytes);
    const opus = join(CALLS_DIR, `${call.id}.opus`);
    await run('ffmpeg', [
      '-v', 'error', '-y', '-f', 'f32le', '-ar', String(SAMPLE_RATE), '-ac', '1', '-i', raw,
      '-c:a', 'libopus', '-b:a', `${call.conditions.codec}k`, '-ar', '48000', '-ac', '1', opus,
    ]);
    const probed = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', opus]);
    const decoded = Number(probed.stdout.toString().trim());
    if (!(Math.abs(decoded - expanded.duration) <= 0.1)) {
      throw new Error(`${call.id}: the encoded call is ${decoded}s, the timeline ${expanded.duration}s — more than 0.1s off`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const roster = call.roster ? call.roster.map((entry) => ({ label: entry.label, userId: entry.speaker })) : null;
  const truth = {
    id: call.id,
    language: call.language,
    duration: expanded.duration,
    conditions: call.conditions,
    noiseSnr: achievedSnr,
    roster,
    turns: expanded.turns.map((turn) => ({
      start: turn.start,
      end: turn.end,
      label: turn.label,
      trueSpeaker: turn.speaker,
    })),
  };
  await writeFile(join(CALLS_DIR, `${call.id}.json`), `${JSON.stringify(truth, null, 2)}\n`);
  return truth;
}

/** `corpus/build.json`: what was built, hashed. Scans the directory so a `--only` build never claims a call it did not write. */
async function writeBuildIndex(manifest) {
  const calls = [];
  const enrollments = {};
  for (const call of manifest.calls) {
    const meta = join(CALLS_DIR, `${call.id}.json`);
    const opus = join(CALLS_DIR, `${call.id}.opus`);
    if (!existsSync(meta) || !existsSync(opus)) continue;
    calls.push({
      id: call.id,
      language: call.language,
      file: `calls/${call.id}.opus`,
      meta: `calls/${call.id}.json`,
      sha256: await sha256File(opus),
    });
  }
  for (const speaker of manifest.speakers) {
    if (!speaker.enrolled) continue;
    const path = join(ENROLLMENTS_DIR, `${speaker.id}.wav`);
    if (!existsSync(path)) continue;
    enrollments[speaker.id] = await sha256File(path);
  }
  const index = {
    version: 1,
    sampleRate: SAMPLE_RATE,
    sources: Object.fromEntries(manifest.sources.map((source) => [source.id, { sha256: source.sha256, durationSeconds: source.durationSeconds }])),
    speakers: manifest.speakers.map((speaker) => ({
      id: speaker.id,
      language: speaker.language,
      displayName: speaker.displayName,
      enrolled: speaker.enrolled,
      enrollment: speaker.enrolled ? `enrollments/${speaker.id}.wav` : null,
    })),
    calls,
    enrollments,
  };
  await writeFile(join(CORPUS_DIR, 'build.json'), `${JSON.stringify(index, null, 2)}\n`);
  return index;
}

function parseArgs(argv) {
  const args = { check: false, only: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') args.check = true;
    else if (arg === '--only') args.only = argv[++i];
    else if (arg.startsWith('--only=')) args.only = arg.slice('--only='.length);
    else throw new Error(`unknown argument ${arg}`);
  }
  if (args.only && !LANGUAGES.has(args.only)) throw new Error(`--only must be ru or en, not ${args.only}`);
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8'));
  const { errors, totals, perLanguage } = await inspect(manifest, { hashCache: true });
  if (args.check) {
    printCounts(manifest, { totals, perLanguage });
    if (errors.length) {
      console.error(`\n${errors.length} manifest error(s):`);
      for (const error of errors) console.error(`  - ${error}`);
      process.exitCode = 1;
    } else {
      console.log('\nmanifest ok — no network, no writes');
    }
    return;
  }
  if (errors.length) {
    for (const error of errors) console.error(`  - ${error}`);
    throw new Error(`${errors.length} manifest error(s); run --check`);
  }

  await mkdir(SOURCES_DIR, { recursive: true });
  await mkdir(CALLS_DIR, { recursive: true });
  const sources = new Map(manifest.sources.map((source) => [source.id, source]));
  const languages = args.only ? [args.only] : [...LANGUAGES];
  const needed = new Map();
  for (const call of manifest.calls) {
    if (!languages.includes(call.language)) continue;
    for (const turn of call.recipe.turns) {
      const speaker = manifest.speakers.find((entry) => entry.id === turn.speaker);
      const source = turnSource(turn, speaker, sources);
      needed.set(source.id, source);
    }
  }
  for (const speaker of manifest.speakers) {
    if (!speaker.enrolled || !languages.includes(speaker.language)) continue;
    needed.set(speaker.enrollment.sourceId, sources.get(speaker.enrollment.sourceId));
  }
  for (const source of needed.values()) {
    const path = await ensureSource(source, { checkOnly: false });
    console.log(`source ${source.id}: ${path}`);
  }
  const enrollments = await buildEnrollments(manifest, sources, args.only);
  for (const [id, path] of enrollments) console.log(`enrollment ${id}: ${path}`);

  const written = [];
  for (const call of manifest.calls) {
    if (!languages.includes(call.language)) continue;
    const truth = await buildCall(call, manifest, sources);
    written.push(call.id);
    console.log(`call ${call.id}: ${truth.duration}s, ${truth.turns.length} turns, ${call.conditions.codec}kbps`);
  }
  const index = await writeBuildIndex(manifest);
  console.log(`build.json: ${index.calls.length} calls, ${Object.keys(index.enrollments).length} enrollments`);
  const indexed = new Set(index.calls.map((entry) => entry.id));
  const missing = written.filter((id) => !indexed.has(id));
  if (missing.length) throw new Error(`build.json does not list the calls this build wrote: ${missing.join(', ')}`);
}

const isCli = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isCli) {
  main().catch((error) => {
    console.error(`✖ ${error.message}`);
    process.exitCode = 1;
  });
}
