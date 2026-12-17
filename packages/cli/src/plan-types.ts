import type { HarnessScope } from '@knowledge/setup/harness';
import type { LedgerPart } from './config.js';

/** One file the CLI would write, and how it must be written. */
export interface PlannedChange {
  harness: string;
  part: LedgerPart;
  scope: HarnessScope;
  /** Portable spelling shown in reports and stored in the ledger: `~/.claude.json` or `.mcp.json`. */
  path: string;
  absPath: string;
  action: 'write' | 'merge-json' | 'upsert-toml';
  /** The full desired content, or the patch/snippet a merge applies. */
  content: string;
  /** Proves a `write` file is ours (checked before replacing or deleting it). */
  marker: string | null;
  executable: boolean;
  repoRoot: string | null;
  skillStamp: string | null;
  kitVersion: number | null;
}

/** A part the harness or the key does not allow, with the named reason. */
export interface Refusal {
  part: LedgerPart;
  scope: HarnessScope;
  reason: string;
}
