import { execFileSync } from 'node:child_process'

/*
 * The database levers the browser gates share (#1573, docs/features/88 §
 * Testing): statements against the gate's own database, and the two person rows
 * a real member needs. `AUTH_MODE=none` answers the dev principal before any
 * token is read, so no route can create a second person — the database is the
 * only lever, and every caller must own it deliberately.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Run one statement against the gate's database, through the API package's
 * `prisma db execute` (the 8.4 precedent, and needs no generated client).
 *
 * **`E2E_DATABASE_URL` is required and this never falls back to
 * `apps/api/.env`**: on a developer host that file names the *deployment's*
 * database, and a stray write there is a real incident. Unset is a loud throw
 * before any statement is built.
 */
export function execute(sql: string): void {
  const url = process.env.E2E_DATABASE_URL
  if (!url) {
    throw new Error(
      'E2E_DATABASE_URL is unset: the browser gates write fixtures in the gate’s own database (a re-owned ' +
        'note, a seeded memo and its speaker matches, a real member), and this helper must never fall back to ' +
        'apps/api/.env — that file names the deployment’s database on a developer host. Export the gate’s own ' +
        'database URL (the `coedit-e2e` job derives it from apps/api/.env).',
    )
  }
  try {
    execFileSync('pnpm', ['--filter', '@knowledge/api', 'exec', 'prisma', 'db', 'execute', '--stdin', '--url', url], {
      input: sql,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? ''
    throw new Error(`prisma db execute refused the statement: ${stderr.trim() || String(error)}`)
  }
}

/** Both ids come from the API, so they are UUIDs; anything else is a bug in the caller, not SQL to run. */
export function requireIds(pairs: ReadonlyArray<readonly [string, string]>): void {
  for (const [name, value] of pairs) {
    if (!UUID.test(value)) throw new Error(`${name} is not a UUID: ${value}`)
  }
}

/**
 * A real member: `workspace_members` references `users`, so both rows are
 * needed, and the address is verified because `storedParticipants` maps only a
 * verified `users.email` of a member. The membership is `editor` so the person
 * can be a project owner if a later gate needs one.
 */
export function seedPerson(workspaceId: string, person: { id: string; email: string; name: string }): void {
  requireIds([['workspaceId', workspaceId], ['id', person.id]])
  const email = person.email.replace(/'/g, "''")
  const name = person.name.replace(/'/g, "''")
  execute(
    [
      `INSERT INTO users (id, email, display_name, email_verified_at, locale) VALUES ('${person.id}', '${email}', '${name}', now(), 'en');`,
      `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('${workspaceId}', '${person.id}', 'editor');`,
    ].join('\n'),
  )
}

/** The member row first (the FK is restrictive), then the user. */
export function removePerson(workspaceId: string, userId: string): void {
  requireIds([['workspaceId', workspaceId], ['userId', userId]])
  execute(
    [
      `DELETE FROM workspace_members WHERE workspace_id = '${workspaceId}' AND user_id = '${userId}';`,
      `DELETE FROM users WHERE id = '${userId}';`,
    ].join('\n'),
  )
}
