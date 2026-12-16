import { PUT_FN } from '@knowledge/setup/installer-shell';

/**
 * The skill stack installer (#945) and the marker it leaves in every folder it
 * writes. Moved out of the API's skill renderer (#1780) so the installer, the
 * web fallback and the CLI all write the same files and recognise the same
 * folder as theirs.
 */
/** Bumped when the stack's layout changes. */
export const SKILL_STACK_VERSION = 1;
/** In every stack skill, and what the installer looks for before it replaces or removes a folder. */
export const STACK_MARKER = 'knowledge-skill-stack';

/** A rendered stack skill as the installer needs it: its folder name and its file. */
export interface StackSkillFile {
  name: string;
  content: string;
}

/**
 * A POSIX shell script that installs `skills` under a client's skills
 * directory: `curl … /skills/install?dir=… | sh`. It writes one folder per
 * skill, replaces only a folder an earlier run wrote (it holds the marker),
 * and removes a stack skill this caller is no longer offered. A folder of the
 * same name that it did not write is left alone and reported.
 */
export function renderSkillStackInstaller(skills: readonly StackSkillFile[], dir: string, sourceUrl: string): string {
  const eof = 'KNOWLEDGE_SKILL_EOF';
  const names = skills.map((skill) => skill.name);
  const body = skills.map((skill) => {
    if (skill.content.split('\n').includes(eof)) throw new Error(`skill stack: ${skill.name} contains the heredoc delimiter`);
    return [
      `if [ -e "$dir/${skill.name}" ] && ! ours "$dir/${skill.name}"; then`,
      `  echo "  skipped ${skill.name}: $dir/${skill.name} exists and this installer did not write it" >&2`,
      `else`,
      `  mkdir -p "$dir/${skill.name}"`,
      `  put "$dir/${skill.name}/SKILL.md" ${skill.name} <<'${eof}'\n${skill.content.replace(/\n$/, '')}\n${eof}`,
      `fi`,
    ].join('\n');
  });
  return `#!/bin/sh
# Knowledge skill stack v${SKILL_STACK_VERSION}: ${names.length} skills.
# Fetched from ${sourceUrl}
# Run it again to update. KNOWLEDGE_SKILLS_DIR overrides the directory.
set -eu
dir="\${KNOWLEDGE_SKILLS_DIR:-${dir.replace(/^~/, '$HOME')}}"
mkdir -p "$dir"
echo "Installing the knowledge skill stack into $dir"
ours() { [ -f "$1/SKILL.md" ] && grep -q '${STACK_MARKER}' "$1/SKILL.md"; }
${PUT_FN}

# A stack skill from an earlier run that this connection is no longer offered.
for old in "$dir"/knowledge-*; do
  [ -d "$old" ] || continue
  case " ${names.join(' ')} " in *" \${old##*/} "*) continue ;; esac
  if ours "$old"; then
    rm -rf "$old"
    echo "  removed \${old##*/}"
  fi
done

${body.join('\n\n')}

echo "Done. Start a new session to load the skills."
`;
}
