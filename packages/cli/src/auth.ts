import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn } from 'node:child_process';
import * as readline from 'node:readline';
import type { ApiKeyScope } from '@knowledge/contracts';
import type { Profile } from './config.js';
import { CliError } from './errors.js';

/** How the CLI gets its API key: the env var, a flag, a hidden prompt, or the browser. */
export type AuthMode = 'env' | 'flag' | 'prompt' | 'browser';
export const AUTH_MODES: readonly AuthMode[] = ['env', 'flag', 'prompt', 'browser'];

export type AuthSource = 'flag' | 'env' | 'stored' | 'prompt' | 'browser' | 'minted' | 'none';

export interface AuthResult {
  apiKey: string | null;
  source: AuthSource;
}

export interface AuthOptions {
  auth?: AuthMode;
  apiKeyFlag?: string;
  profile: Profile;
  env: NodeJS.ProcessEnv;
  url: string;
  workspaceId?: string | null;
  keyScope?: ApiKeyScope;
  /** A terminal that can answer a prompt; false under `--yes`, `--json` or a pipe. */
  interactive: boolean;
  promptKey?: (hint: string) => Promise<string>;
  log?: (line: string) => void;
  open?: (url: string) => void;
  browserTimeoutMs?: number;
}

/** The key to use, and where it came from so a save never persists an env override. */
export async function resolveAuth(opts: AuthOptions): Promise<AuthResult> {
  const ask = opts.promptKey ?? (() => Promise.reject(new CliError('no terminal to ask for an API key; pass --api-key or set KNOWLEDGE_API_KEY')));
  switch (opts.auth) {
    case 'env': {
      const key = opts.env.KNOWLEDGE_API_KEY;
      if (!key) throw new CliError('--auth env needs KNOWLEDGE_API_KEY set in the environment');
      return { apiKey: key, source: 'env' };
    }
    case 'flag': {
      if (!opts.apiKeyFlag) throw new CliError('--auth flag needs --api-key <key>');
      return { apiKey: opts.apiKeyFlag, source: 'flag' };
    }
    case 'prompt': {
      if (!opts.interactive) throw new CliError('--auth prompt needs an interactive terminal');
      return { apiKey: await ask('Paste your Knowledge API key'), source: 'prompt' };
    }
    case 'browser': {
      if (!opts.interactive) throw new CliError('--auth browser needs an interactive terminal (or use --auth env / --api-key)');
      const key = await browserHandshake({
        url: opts.url,
        ...(opts.keyScope ? { keyScope: opts.keyScope } : {}),
        ...(opts.workspaceId ? { workspaceId: opts.workspaceId } : {}),
        ...(opts.log ? { log: opts.log } : {}),
        ...(opts.open ? { open: opts.open } : {}),
        ...(opts.browserTimeoutMs ? { timeoutMs: opts.browserTimeoutMs } : {}),
      });
      return { apiKey: key, source: 'browser' };
    }
    default:
      break;
  }
  if (opts.apiKeyFlag) return { apiKey: opts.apiKeyFlag, source: 'flag' };
  if (opts.env.KNOWLEDGE_API_KEY) return { apiKey: opts.env.KNOWLEDGE_API_KEY, source: 'env' };
  if (opts.profile.apiKey) return { apiKey: opts.profile.apiKey, source: 'stored' };
  // A development deployment (AUTH_MODE=none) answers without a key; the caller finds out on the first request.
  return { apiKey: null, source: 'none' };
}

export function openBrowser(url: string): void {
  const [bin, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(bin, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // No browser launcher: the URL is printed and the paste fallback works.
  }
}

export interface BrowserAuthOptions {
  /** REST base. The Connect page lives at its web origin, outside the API prefix. */
  url: string;
  workspaceId?: string;
  keyScope?: ApiKeyScope;
  timeoutMs?: number;
  log?: (line: string) => void;
  open?: (url: string) => void;
}

/**
 * Browser sign-in (#1781): the CLI opens the deployment's Connect page with a
 * loopback callback, the page mints the key (pinned to `workspaceId` when
 * given) and POSTs it back to `127.0.0.1:<port>/callback`. Pasting the key into
 * the terminal does the same thing when the page cannot reach the loopback.
 */
export async function browserHandshake(opts: BrowserAuthOptions): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const log = opts.log ?? (() => undefined);
  const open = opts.open ?? openBrowser;
  const target = new URL('/setup/connect', opts.url);
  const server = http.createServer();
  const received = deferred<string>();
  server.on('request', (req, res) => {
    const origin = req.headers.origin;
    const cors: Record<string, string> = {
      'access-control-allow-origin': origin ?? '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'cache-control': 'no-store',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/callback') {
      res.writeHead(404, cors);
      res.end('not found');
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => {
        body += chunk;
        if (body.length > 8192) req.destroy();
      });
      req.on('end', () => {
        const key = keyFromBody(body);
        if (!key) {
          res.writeHead(400, { ...cors, 'content-type': 'text/plain' });
          res.end('expected {"apiKey":"kn_…"}');
          return;
        }
        res.writeHead(200, { ...cors, 'content-type': 'text/html; charset=utf-8' });
        res.end('<p>Knowledge CLI connected. You can close this tab.</p>');
        received.resolve(key);
      });
      return;
    }
    const key = url.searchParams.get('apiKey');
    if (!key || !key.startsWith('kn_')) {
      res.writeHead(400, { ...cors, 'content-type': 'text/plain' });
      res.end('missing apiKey');
      return;
    }
    res.writeHead(200, { ...cors, 'content-type': 'text/html; charset=utf-8' });
    res.end('<p>Knowledge CLI connected. You can close this tab.</p>');
    received.resolve(key);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  target.searchParams.set('cli_callback', `http://127.0.0.1:${port}/callback`);
  if (opts.workspaceId) target.searchParams.set('workspace', opts.workspaceId);
  if (opts.keyScope) target.searchParams.set('scope', opts.keyScope);
  const signInUrl = target.toString();
  log(`Open this page to sign in: ${signInUrl}`);
  open(signInUrl);

  const paste = pasteKey(log);
  const timer = setTimeout(() => received.resolve(''), timeoutMs);
  try {
    const key = await Promise.race([received.promise, paste.promise]);
    if (!key) throw new CliError('timed out waiting for the browser sign-in; run with --auth prompt or --api-key');
    return key;
  } finally {
    clearTimeout(timer);
    paste.close();
    server.close();
  }
}

function keyFromBody(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as { apiKey?: unknown };
    if (typeof parsed.apiKey === 'string' && parsed.apiKey.startsWith('kn_')) return parsed.apiKey;
  } catch {
    // Fall through to a raw `apiKey=…` body.
  }
  const match = /(?:^|&)apiKey=([^&]+)/.exec(body);
  if (match) {
    const key = decodeURIComponent(match[1]!);
    if (key.startsWith('kn_')) return key;
  }
  return null;
}

interface Paste {
  promise: Promise<string>;
  close(): void;
}

/** The fallback: read a pasted key from the terminal while the browser may still answer. */
function pasteKey(log: (line: string) => void): Paste {
  let rl: readline.Interface | null = null;
  let closed = false;
  const promise = new Promise<string>((resolve) => {
    if (!process.stdin.isTTY) return resolve('');
    rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    log('Or paste your API key and press Enter:');
    rl.once('line', (line) => resolve(line.trim()));
    rl.once('close', () => resolve(''));
  });
  return {
    promise,
    close() {
      if (closed) return;
      closed = true;
      rl?.close();
    },
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}
