/**
 * How a client reaches a memory bank (#1765, docs/features/80): this platform's
 * own memory API, and the platform MCP server whose `memory` toolset reads and
 * writes every bank. Pure: the settings page shows these, and nothing here
 * knows a key — the placeholder stands in for it.
 */

export interface MemoryEndpoints {
  /** The memory API: `/v1/memory/banks/:id/…`, and the base a bank's own routes hang off. */
  api: string
  /** The platform MCP server: one endpoint, the `memory` toolset among its tools. */
  mcp: string
}

export function memoryEndpoints(apiUrl: string): MemoryEndpoints {
  return { api: `${apiUrl}/v1/memory`, mcp: `${apiUrl}/v1/mcp` }
}

/** The bridge's command line, as the docs name it: a stdio-only client starts it in place of a server. */
export const BRIDGE_COMMAND = 'npx mcp-remote <url> --header "Authorization: Bearer …"'

/**
 * A stdio-only client's config: `mcp-remote` bridges it to an HTTP endpoint.
 * The space in "Bearer …" lives in env, not args, because several hosts split
 * args on spaces (the Claude Desktop form on the Connect AI page).
 */
export function stdioBridgeConfig(url: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        memory: {
          command: 'npx',
          args: ['-y', 'mcp-remote', url, '--header', 'Authorization:${AUTH_HEADER}', '--transport', 'http-only'],
          env: { AUTH_HEADER: 'Bearer <your-api-key>' },
        },
      },
    },
    null,
    2,
  )
}
