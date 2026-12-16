import { PUT_FN } from '@knowledge/setup/installer-shell';
import type { PlanResult, PlannedFile } from '@knowledge/setup/plan';

/**
 * The two copy-paste emitters (#1780): one connects a harness by rendering the
 * same file plan as a POSIX shell script or a PowerShell script. The API's
 * existing installers keep their own output; a plan rendered here is what the
 * CLI writes natively, for a machine without the CLI (or for curl on Windows).
 */
export interface EmitOptions {
  /** Extra comment lines for the top of the script. */
  header?: string;
}

const SH_EOF = 'KNOWLEDGE_SETUP_EOF';
const PS_EOF = "'@";

function sh(path: string, os: PlanResult['os']): string {
  let value = path;
  if (os === 'windows') value = value.replace(/^%USERPROFILE%/, '${USERPROFILE:-$HOME}').replace(/\\/g, '/');
  // Double-quoted so $HOME expands, with quotes/backticks/backslashes escaped. Paths come from descriptors or a validated relative path.
  return `"${value.replace(/(["`\\])/g, '\\$1')}"`;
}

function ps(path: string, os: PlanResult['os']): string {
  let value = path.replace(/%USERPROFILE%/g, '$env:USERPROFILE');
  if (os === 'windows') value = value.replace(/^\$HOME/, '$env:USERPROFILE').replace(/\//g, '\\');
  return `"${value.replace(/["`]/g, '`$&')}"`;
}

function dirOf(path: string): string {
  const at = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return at <= 0 ? '.' : path.slice(0, at);
}

function shText(content: string): string {
  if (content.split('\n').includes(SH_EOF)) throw new Error('setup emitter: content contains the heredoc delimiter');
  return `<<'${SH_EOF}'\n${content.replace(/\n$/, '')}\n${SH_EOF}`;
}

/** PowerShell here-strings have no configurable delimiter; a content line of `'@` cannot be written this way. */
function psText(content: string): string {
  if (content.split(/\r?\n/).includes(PS_EOF)) throw new Error('setup emitter: content contains the PowerShell here-string delimiter');
  return `@'\n${content.replace(/\r\n/g, '\n').replace(/\n+$/, '')}\n'@`;
}

/** Remember whether the content ended with a newline, so the PowerShell write does not drop or double it. */
function psWithNewline(content: string): string {
  const body = psText(content);
  return content.endsWith('\n') ? `(${body} + [Environment]::NewLine)` : `(${body})`;
}

const MERGE_JQ =
  'reduce ($cfg[0] | to_entries[]) as $e (.; .[$e.key] = (if ($e.value | type) == "object" and ((.[$e.key] // {}) | type) == "object" then (.[$e.key] // {}) + $e.value else (.[$e.key] // $e.value) end))';

function shellFile(file: PlannedFile, os: PlanResult['os']): { code: string; usesUpsert: boolean } {
  const target = sh(file.path, os);
  const dir = sh(dirOf(file.path), os);
  const mkdir = dirOf(file.path) !== '.' ? `mkdir -p ${dir}\n` : '';
  if (file.action === 'write') {
    return {
      usesUpsert: false,
      code: `${mkdir}put ${target} ${target} ${shText(file.content)}${file.executable ? `\nchmod +x ${target}` : ''}`,
    };
  }
  if (file.action === 'merge-json') {
    return {
      usesUpsert: false,
      code: [
        `_cfg=$(mktemp)`,
        `cat > "$_cfg" ${shText(file.content)}`,
        `if [ ! -f ${target} ] || [ ! -s ${target} ]; then`,
        ...(mkdir ? [mkdir.trimEnd()] : []),
        `  put ${target} ${target} < "$_cfg"`,
        `elif command -v jq >/dev/null 2>&1 && jq --slurpfile cfg "$_cfg" '${MERGE_JQ}' ${target} > "$_cfg.out" 2>/dev/null; then`,
        `  put ${target} ${target} < "$_cfg.out"`,
        `else`,
        `  echo "  ${file.path} exists and could not be merged (jq is missing or the file is not JSON). Merge this into it by hand:"`,
        `  cat "$_cfg"`,
        `fi`,
        `rm -f "$_cfg" "$_cfg.out"`,
      ].join('\n'),
    };
  }
  if (file.action === 'upsert-toml') {
    return {
      usesUpsert: true,
      code: [
        ...(mkdir ? [mkdir.trimEnd()] : []),
        `_tab=$(mktemp)`,
        `cat > "$_tab" ${shText(file.content)}`,
        `upsert_toml ${target} "$_tab"`,
        `rm -f "$_tab"`,
      ].join('\n'),
    };
  }
  return {
    usesUpsert: false,
    code: [`echo "  apply this ${file.part} configuration by hand:"`, `cat ${shText(file.content)}`].join('\n'),
  };
}

const UPSERT_TOML_SH = `upsert_toml() {
  _t=$1; _tab=$2; _out=$(mktemp)
  _hdr=$(head -n 1 "$_tab" | sed 's/[[:space:]]*#.*$//; s/^[[:space:]]*//; s/[[:space:]]*$//; s/[[:space:]][[:space:]]*/ /g')
  if [ -f "$_t" ]; then
    awk -v hdr="$_hdr" '
      function norm(s) { sub(/[[:space:]]*#.*$/, "", s); sub(/^[[:space:]]+/, "", s); sub(/[[:space:]]+$/, "", s); gsub(/[[:space:]]+/, " ", s); return s }
      BEGIN { skip = 0; n = 0 }
      {
        if (skip) { if ($0 ~ /^[[:space:]]*\\[/) skip = 0; else next }
        if ($0 ~ /^[[:space:]]*\\[/ && norm($0) == hdr) { skip = 1; next }
        lines[++n] = $0
      }
      END { while (n > 0 && lines[n] ~ /^[[:space:]]*$/) n--; for (i = 1; i <= n; i++) print lines[i]; if (n > 0) print "" }
    ' "$_t" > "$_out"
  fi
  cat "$_tab" >> "$_out"
  put "$_t" "$_t" < "$_out"
  rm -f "$_out"
}`;

export function emitShell(plan: PlanResult, options: EmitOptions = {}): string {
  const rendered = plan.files.map((file) => shellFile(file, plan.os));
  const usesUpsert = rendered.some((r) => r.usesUpsert);
  const body = [
    ...plan.refused.map(
      (r) => `echo "  skipped: ${r.part} (${r.scope}) is not supported for ${plan.harness.name}: ${r.reason}"`,
    ),
    ...rendered.map((r) => r.code),
  ];
  return `#!/bin/sh
# Knowledge setup for ${plan.harness.name} (${plan.os}): generated by @knowledge/setup.
${options.header ? `${options.header.replace(/\n?$/, '\n')}` : ''}# Run it again to update: it replaces only what it wrote. It never prints the key.
set -eu
set +x
${PUT_FN}
${usesUpsert ? `\n${UPSERT_TOML_SH}\n` : ''}
${body.join('\n\n')}

echo "Setup done."
`;
}

function pwshFile(file: PlannedFile, os: PlanResult['os']): string {
  const target = ps(file.path, os);
  if (file.action === 'write') {
    return [
      `$text = ${psWithNewline(file.content)}`,
      `Write-KnowledgeFile -Path ${target} -Content $text`,
      ...(file.executable ? [`Write-Host "  note: ${file.path} needs the executable bit; run chmod +x on it if your filesystem supports it"`] : []),
    ].join('\n');
  }
  if (file.action === 'merge-json') {
    return [
      `$patchJson = ${psWithNewline(file.content)}`,
      `$patch = $patchJson | ConvertFrom-Json -AsHashtable`,
      `if (-not (Test-Path -LiteralPath ${target} -PathType Leaf) -or [string]::IsNullOrWhiteSpace([System.IO.File]::ReadAllText(${target}))) {`,
      `  Write-KnowledgeFile -Path ${target} -Content (($patch | ConvertTo-Json -Depth 100) + [Environment]::NewLine)`,
      `} else {`,
      `  $existing = $null`,
      `  try { $existing = [System.IO.File]::ReadAllText(${target}) | ConvertFrom-Json -AsHashtable } catch { $existing = $null }`,
      `  if ($existing -isnot [System.Collections.IDictionary]) {`,
      `    Write-Host "  ${file.path} exists and could not be read as JSON. Merge this into it by hand:"`,
      `    Write-Host $patchJson`,
      `  } else {`,
      `    foreach ($key in @($patch.Keys)) {`,
      `      $pv = $patch[$key]; $ev = $existing[$key]`,
      `      if (($pv -is [System.Collections.IDictionary]) -and ($ev -is [System.Collections.IDictionary])) {`,
      `        $merged = @{}; foreach ($k in @($ev.Keys)) { $merged[$k] = $ev[$k] }; foreach ($k in @($pv.Keys)) { $merged[$k] = $pv[$k] }; $existing[$key] = $merged`,
      `      } else { $existing[$key] = $pv }`,
      `    }`,
      `    Write-KnowledgeFile -Path ${target} -Content (($existing | ConvertTo-Json -Depth 100) + [Environment]::NewLine)`,
      `  }`,
      `}`,
    ].join('\n');
  }
  if (file.action === 'upsert-toml') {
    return [
      `$table = ${psWithNewline(file.content)}`,
      `$target = ${target}`,
      `$kept = New-Object System.Collections.Generic.List[string]`,
      `if (Test-Path -LiteralPath $target -PathType Leaf) {`,
      `  $header = (((($table -split "\`r?\`n")[0]) -replace '\\s+#.*$', '').Trim()) -replace '\\s+', ' '`,
      `  $skip = $false`,
      `  foreach ($line in [System.IO.File]::ReadAllLines($target)) {`,
      `    if ($skip) { if ($line -match '^\\s*\\[') { $skip = $false } else { continue } }`,
      `    if ($line -match '^\\s*\\[') {`,
      `      $norm = ((($line -replace '\\s+#.*$', '').Trim()) -replace '\\s+', ' ')`,
      `      if ($norm -eq $header) { $skip = $true; continue }`,
      `    }`,
      `    $kept.Add($line)`,
      `  }`,
      `  while ($kept.Count -gt 0 -and [string]::IsNullOrWhiteSpace($kept[$kept.Count - 1])) { $kept.RemoveAt($kept.Count - 1) }`,
      `}`,
      `if ($kept.Count -gt 0) { $out = ($kept -join [Environment]::NewLine) + [Environment]::NewLine + [Environment]::NewLine + $table } else { $out = $table }`,
      `Write-KnowledgeFile -Path $target -Content $out`,
    ].join('\n');
  }
  return [`Write-Host "  apply this ${file.part} configuration by hand:"`, `Write-Host ${psText(file.content)}`].join('\n');
}

export function emitPowerShell(plan: PlanResult, options: EmitOptions = {}): string {
  const refusals = plan.refused.map(
    (r) => `Write-Host "  skipped: ${r.part} (${r.scope}) is not supported for ${plan.harness.name}: ${r.reason}"`,
  );
  const body = [...refusals, ...plan.files.map((file) => pwshFile(file, plan.os))];
  return `# Knowledge setup for ${plan.harness.name} (${plan.os}): generated by @knowledge/setup.
${options.header ? `${options.header.replace(/\n?$/, '\n')}` : ''}# Run it again to update: it replaces only what it wrote. It never prints the key.
$ErrorActionPreference = 'Stop'

function Write-KnowledgeFile {
  param([string]$Path, [string]$Content)
  $dir = Split-Path -Parent $Path
  if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  if (Test-Path -LiteralPath $Path -PathType Leaf) {
    $old = [System.IO.File]::ReadAllText($Path)
    if ($old -ceq $Content) { Write-Host "  unchanged $Path"; return }
  }
  [System.IO.File]::WriteAllText($Path, $Content)
  Write-Host "  wrote $Path"
}

${body.join('\n\n')}

Write-Host "Setup done."
`;
}
