import { NOTE_FORMATS } from '@knowledge/contracts';

/** The note queue (#1425): one job per note that has work to do. */
export const NOTES_QUEUE = 'note';

/**
 * The work a note's job row may carry, and the BullMQ job name each is
 * enqueued under — the name is the type, so the processor branches on
 * `job.name` and a relayed job keeps meaning the work it was created for.
 */
export const NOTE_JOB_TYPES = ['transcribe', 'audit'] as const;
export type NoteJobType = (typeof NOTE_JOB_TYPES)[number];

/**
 * The audit's job type and BullMQ name, named once: the producer enqueues it,
 * the processor branches on it, the lease claim creates it and the sweeper
 * counts it, and a literal that drifted in one of the four would either queue
 * work nobody runs or count work nobody queued.
 */
export const NOTE_AUDIT_JOB: NoteJobType = 'audit';

/**
 * The audit lease (#1438, docs/features/88 § Cross-workspace audit): a second
 * re-audit inside it is a 409, and it doubles as the crash-recovery window — a
 * lease older than this may be taken again, including when a dead job row
 * still says `running`. Set by the route and by the transcription settle in the
 * same transaction as the audit job, cleared by `NoteAuditSweeper` once the
 * last pass settles.
 */
export const AUDIT_LEASE_MS = 30 * 60_000;

/**
 * How long a claim is left alone before the sweeper may clear it: the route
 * commits the lease before the worker can fan out its runs, so a pass that
 * reads the lease a second later must not see “nothing queued” and free it
 * under a job that is about to exist. It also covers the queued window.
 */
export const AUDIT_SETTLE_GRACE_MS = 60_000;

/**
 * The `agent_runs.subject_key` of a note's audit runs: one note, one key, so
 * the sweeper can ask whether any of its passes is still live. In
 * `PRIVATE_PREFIXES` since 3.4 (#1439), read by `privateRunWhere`, `mayReadRun`
 * and `runFrameAddress` alike — and owner-or-dev, never `isAdmin`: a note run
 * holds page quotes and the note's analysis.
 */
export const NOTE_RUN_PREFIX = 'note:';

/**
 * The content type a note's recording is stored under: the format's own first
 * type, never the header or the client's claim (#1425, #1427). Generic when a
 * stored key outlived its format — the service and the worker both name the
 * type this way, so a fetched recording and an uploaded one agree.
 */
export function noteContentTypeOf(extension: string): string {
  return NOTE_FORMATS.find((f) => f.extension === extension)?.contentTypes[0] ?? 'application/octet-stream';
}

/**
 * Segments embedded and written per batch by `NoteIndexWriter` (#1395): one
 * `embedBatch` call per this many segments, and the vertices of a batch are
 * written as soon as it is embedded, so a long recording does not hold every
 * vector in memory before the first one exists.
 */
export const NOTE_INDEX_BATCH = 64;

/**
 * How much of the citing segment a search hit carries (#1395): enough to see
 * why the note matched, cut at a word boundary rather than mid-word.
 */
export const NOTE_SNIPPET_CHARS = 280;

/**
 * How many candidates each leg fetches per hit returned (#1395) — the page
 * search's over-fetch. The vector prefilter is `ownerId` alone and the pin and
 * every other rule are applied by PG afterwards, so a dropped hit must not
 * shrink the page the caller asked for.
 */
export const NOTE_SEARCH_POOL = 3;

/**
 * The text a note chunk is embedded under (#1395): the note's title, a
 * newline, then the segment's own text — the page recipe's reasoning
 * (`chunkEmbedText`), so a query naming the note's title ranks its segments.
 * The vertex still stores the segment's text alone: this string is what the
 * model sees, never what a reader is shown.
 */
export function noteChunkEmbedText(title: string, text: string): string {
  return title ? `${title}\n${text}` : text;
}
