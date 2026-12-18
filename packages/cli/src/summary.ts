import type { ChangeResult } from './apply.js';
import { learnedSkillsCheck } from './doctor.js';
import type { InstallReport } from './install.js';

/** One line of the human install report: `add ~/.claude.json`, `skipped .mcp.json (no-project-config)`. */
export function describeChange(change: ChangeResult): string {
  return `${change.kind.padEnd(9)} ${change.path}${change.reason ? ` (${change.reason})` : ''}`;
}

/** The `--json` document of an install: the same facts the report prints, without file contents. */
export function summarizeInstall(report: InstallReport) {
  return {
    profile: report.profile,
    url: report.url,
    os: report.os,
    dryRun: report.dryRun,
    server: report.server
      ? {
          name: report.server.serverName,
          url: report.server.url,
          version: report.server.version,
          authMode: report.server.authMode,
          memory: report.server.memory,
          learnedSkills: learnedSkillsCheck(report.server),
          skill: { stamp: report.server.skill.stamp, kitVersion: report.server.skill.kitVersion },
        }
      : null,
    harnesses: report.harnesses.map((h) => ({
      harness: h.harness,
      notes: h.notes,
      refused: h.refused,
      changes: h.changes.map((c) => ({
        part: c.part,
        scope: c.scope,
        path: c.path,
        action: c.action,
        kind: c.kind,
        reason: c.reason ?? null,
        marker: c.marker,
        skillStamp: c.skillStamp,
        kitVersion: c.kitVersion,
      })),
    })),
    counts: report.counts,
  };
}
