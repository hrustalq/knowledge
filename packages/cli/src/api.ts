import type {
  CaptureKitClient,
  CaptureKitResponse,
  CreateApiKeyResponse,
  ListProjectsResponse,
  ListWorkspacesResponse,
  McpConnectionInfo,
  MeResponse,
  SkillStackResponse,
} from '@knowledge/contracts';

/** A request the server refused, or that never reached it. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** `knowledge.hrustalq.dev` → `https://…`; loopback keeps http; trailing slash dropped. */
export function normalizeUrl(input: string): string {
  const trimmed = input.trim().replace(/\/+$/, '');
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?$/i.test(trimmed)) return `http://${trimmed}`;
  return `https://${trimmed}`;
}

export interface ApiOptions {
  url: string;
  apiKey?: string | null;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  redirect?: RequestRedirect;
}

/**
 * The read-mostly slice of the REST API a connect/install/doctor run needs.
 * `GET /v1/mcp/connection` is the one handshake: it answers the MCP endpoint,
 * server name, offered tools and the current skill stamp.
 */
export class ApiClient {
  readonly base: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;

  constructor(private readonly opts: ApiOptions) {
    this.base = normalizeUrl(opts.url);
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  /** One JSON call; `timeoutMs` overrides the client's default for a slow route (reflect, consolidate). */
  async request<T>(method: string, path: string, body?: unknown, opts: { timeoutMs?: number } = {}): Promise<T> {
    let res: Response;
    const budget = opts.timeoutMs ?? this.timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), budget);
    try {
      res = await this.fetchImpl(`${this.base}${path}`, {
        method,
        ...(this.opts.redirect && { redirect: this.opts.redirect }),
        headers: {
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...this.authHeaders(),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
    } catch (err) {
      const reason = (err as Error).name === 'AbortError' ? `timed out after ${budget}ms` : (err as Error).message;
      throw new ApiError(`cannot reach ${this.base}: ${reason}`, 0);
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new ApiError(`${method} ${path} → ${res.status}${errorDetail(text)}`, res.status);
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ApiError(`${method} ${path} answered something that is not JSON`, res.status);
    }
  }

  private async requestText(path: string): Promise<string> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}${path}`, { headers: this.authHeaders(), redirect: this.opts.redirect });
    } catch (err) {
      throw new ApiError(`cannot reach ${this.base}: ${(err as Error).message}`, 0);
    }
    if (!res.ok) throw new ApiError(`GET ${path} → ${res.status}${errorDetail(await res.text().catch(() => ''))}`, res.status);
    return res.text();
  }

  private authHeaders(): Record<string, string> {
    return this.opts.apiKey ? { authorization: `Bearer ${this.opts.apiKey}` } : {};
  }

  /** `GET /healthz`: the public liveness probe. */
  async health(): Promise<boolean> {
    try {
      await this.request<{ status: string }>('GET', '/healthz');
      return true;
    } catch {
      return false;
    }
  }

  whoami(): Promise<MeResponse> {
    return this.request('GET', '/v1/me');
  }

  connection(): Promise<McpConnectionInfo> {
    return this.request('GET', '/v1/mcp/connection');
  }

  workspaces(): Promise<ListWorkspacesResponse> {
    return this.request('GET', '/v1/workspaces');
  }

  projects(workspaceId: string): Promise<ListProjectsResponse> {
    return this.request('GET', `/v1/projects?workspaceId=${encodeURIComponent(workspaceId)}`);
  }

  createApiKey(input: { name: string; workspaceId?: string; scope?: 'read' | 'capture' | 'write' }): Promise<CreateApiKeyResponse> {
    return this.request('POST', '/v1/me/api-keys', input);
  }

  /** The skill stack for one skills directory (`claude` = `~/.claude/skills`, `agents` = `~/.agents/skills`). */
  skills(dir: 'claude' | 'agents' = 'claude'): Promise<SkillStackResponse> {
    return this.request('GET', `/v1/mcp/skills?dir=${dir}`);
  }

  skill(): Promise<string> {
    return this.requestText('/v1/mcp/skill');
  }

  captureKit(client: CaptureKitClient): Promise<CaptureKitResponse> {
    return this.request('GET', `/v1/mcp/capture-kit?client=${encodeURIComponent(client)}`);
  }
}

function errorDetail(text: string): string {
  if (!text) return '';
  try {
    const parsed = JSON.parse(text) as { message?: unknown };
    const message = Array.isArray(parsed.message) ? parsed.message.join(', ') : parsed.message;
    if (typeof message === 'string' && message) return ` (${message})`;
  } catch {
    // Not JSON: fall through to the first line of the body.
  }
  const line = text.split('\n')[0]?.slice(0, 200);
  return line ? ` (${line})` : '';
}
