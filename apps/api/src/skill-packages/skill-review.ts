import { isDeepStrictEqual } from 'node:util';
import type { Prisma, SkillPackageVersion, SkillReviewAttempt } from '@prisma/client';
import { SKILL_FILE_KINDS } from '@knowledge/contracts/ai/skills';
import { z } from 'zod';
import { declaredRasterType, detectRasterMagic, SKILL_PREFLIGHT_POLICY_VERSION, SKILL_PREFLIGHT_RULES } from './skill-preflight.js';
import { readSkillManifest } from './skill-storage.js';
import { skillTreeDigest, SKILL_TREE_MAX_PATH_LENGTH } from './skill-tree.js';

export const REVIEW_BACKOFF_MS = [30_000, 120_000];
export const MAX_REVIEW_RUNS = REVIEW_BACKOFF_MS.length + 1;

/** Work the outbox may deliver and a replacement must fence. */
export const outstandingReview = {
  actorId: { not: null },
  dueAt: { not: null },
  OR: [{ status: { in: ['pending', 'reviewing'] } }, { status: 'inconclusive', failureCode: 'transient' }],
} satisfies Prisma.SkillReviewAttemptWhereInput;

/** A new policy must not transfer billing to whoever restaged or restored these bytes. */
export async function originalReviewActor(
  db: Prisma.TransactionClient, versionId: string, digest: string, claim?: { importId: string; actorId: string },
) {
  const actors = await db.skillReviewAttempt.findMany({
    where: { versionId, digest }, distinct: ['actorId'], select: { actorId: true },
  });
  if (actors.length === 1) return actors[0].actorId;
  if (actors.length || !claim) return null;
  // A stored but unclaimed tree can still have a first stager. Never guess on legacy history.
  const first = await db.skillPackageVersion.findFirst({
    where: {
      id: versionId, activationEvents: { none: {} }, reviewAttempts: { none: {} },
      stagedJobs: { none: { id: { not: claim.importId } } },
    },
    select: { id: true },
  });
  return first ? claim.actorId : null;
}

export const reviewRange = z.strictObject({
  manifestIndex: z.int().nonnegative(), start: z.int().nonnegative(), end: z.int().nonnegative(),
});

// A fixed vocabulary prevents a model from laundering source excerpts or secrets into findings.
export const reviewFinding = z.strictObject({
  path: z.string().min(1).max(SKILL_TREE_MAX_PATH_LENGTH),
  severity: z.enum(['warning', 'block']),
  reason: z.enum([
    'Prompt injection', 'Credential access', 'Data disclosure', 'Unsafe execution',
    'Privilege escalation', 'Destructive action', 'Untrusted dependency', 'Obfuscated behavior',
    'Insufficient evidence',
  ]),
});

// Usage is recorded asynchronously. Bound spend even if every budget read sees the same balance.
export const MAX_REQUESTS = 16;
const MAX_CHARS = 12_000;
export const MAX_RANGES = 16;

type Range = z.infer<typeof reviewRange>;
type Batch = { ranges: Range[]; chars: number };

/** UTF-16 offsets, end exclusive. Keep small files together and never split a surrogate pair. */
export function planSkillReview(bytes: Uint8Array[]) {
  const passiveImages: number[] = [];
  const batches: Batch[] = [];
  const texts: string[] = [];
  for (const [manifestIndex, file] of bytes.entries()) {
    // Only after preflight has validated structure, type and size for every raster signature.
    if (detectRasterMagic(file)) {
      passiveImages.push(manifestIndex);
      continue;
    }
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file);
    texts[manifestIndex] = text;
    let start = 0;
    do {
      let end = Math.min(start + MAX_CHARS, text.length);
      if (end < text.length && text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff) end--;
      let batch = batches.at(-1);
      if (!batch || batch.chars + end - start > MAX_CHARS || batch.ranges.length >= MAX_RANGES) {
        batch = { ranges: [], chars: 0 };
        batches.push(batch);
      }
      batch.ranges.push({ manifestIndex, start, end });
      batch.chars += end - start;
      start = end;
    } while (start < text.length);
  }
  return { passiveImages, batches, texts, planned: batches.flatMap(batch => batch.ranges) };
}

const preflightFinding = z.strictObject({
  rule: z.string(), severity: z.enum(['warning', 'block']), message: z.string(),
}).refine(({ rule, severity, message }) => {
  const definition = SKILL_PREFLIGHT_RULES[rule as keyof typeof SKILL_PREFLIGHT_RULES];
  return definition?.severity === severity && message === definition.message;
});

/** Validate the persisted JSON before either displaying findings or trusting a verdict. */
export const reviewEvidence = z.object({
  preflight: z.strictObject({
    digest: z.string(), policyVersion: z.literal(SKILL_PREFLIGHT_POLICY_VERSION),
    complete: z.boolean(), blocked: z.boolean(), reportFindings: z.array(preflightFinding),
    entries: z.array(z.strictObject({
      manifestIndex: z.int().nonnegative(), path: z.string(), kind: z.enum(SKILL_FILE_KINDS),
      disposition: z.enum(['allow', 'warn', 'block', 'unreviewable']), findings: z.array(preflightFinding),
    })),
  }),
  findings: z.array(reviewFinding),
  coverage: z.strictObject({
    complete: z.boolean(), passiveImages: z.array(z.int().nonnegative()),
    planned: z.array(reviewRange), reviewed: z.array(reviewRange),
  }),
});

type ReviewVersion = Pick<SkillPackageVersion, 'id' | 'digest'> & { manifest: unknown };

/** Confirm and discover use the same test. A status alone cannot authorize a legacy or partial review. */
export function hasPassingReview(version: ReviewVersion, attempt: SkillReviewAttempt | null | undefined): boolean {
  if (!attempt?.actorId || attempt.versionId !== version.id || attempt.digest !== version.digest ||
      attempt.policyVersion !== SKILL_PREFLIGHT_POLICY_VERSION || attempt.status !== 'passed' ||
      attempt.failureCode !== null || attempt.dueAt !== null || attempt.runCount < 1 || attempt.runCount > MAX_REVIEW_RUNS) {
    return false;
  }
  let manifest;
  try {
    manifest = readSkillManifest(version.manifest);
  } catch {
    return false;
  }
  if (!manifest.some(file => file.path === 'SKILL.md' && file.size > 0) || skillTreeDigest(manifest) !== version.digest) {
    return false;
  }
  const evidence = reviewEvidence.safeParse(attempt).data;
  if (!evidence) return false;
  const { preflight: report, findings, coverage } = evidence;
  if (!report.complete || report.blocked || report.digest !== version.digest || report.entries.length !== manifest.length ||
      report.reportFindings.some(f => f.severity === 'block') ||
      !coverage.complete || !coverage.planned.length || !isDeepStrictEqual(coverage.planned, coverage.reviewed) ||
      findings.some(f => f.severity === 'block' || f.reason === 'Insufficient evidence' ||
        !manifest.some(file => file.path === f.path))) return false;

  // Each manifest entry has either one passive image index or consecutive UTF-16 ranges
  // starting at zero. UTF-8 byte sizes bound the offsets, but are not character counts.
  let image = 0;
  let range = 0;
  for (const [index, file] of manifest.entries()) {
    const entry = report.entries[index];
    if (entry.manifestIndex !== index || entry.path !== file.path || entry.kind !== file.kind ||
        entry.disposition === 'block' || entry.disposition === 'unreviewable' ||
        entry.findings.some(f => f.severity === 'block')) return false;
    if (coverage.passiveImages[image] === index) {
      if (!declaredRasterType(file) || !file.size) return false;
      image++;
      continue;
    }
    let offset = 0;
    do {
      const part = coverage.planned[range++];
      if (part?.manifestIndex !== index || part.start !== offset || part.end > file.size || part.end - offset > MAX_CHARS ||
          (file.size > 0 && part.end <= offset)) return false;
      offset = part.end;
    } while (coverage.planned[range]?.manifestIndex === index && file.size > 0);
    if (offset * 3 < file.size) return false;
  }
  return image === coverage.passiveImages.length && range === coverage.planned.length;
}
