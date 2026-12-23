import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { addAbortSignal } from 'node:stream';
import { connect, type TLSSocket } from 'node:tls';
import type { SkillScriptRequest, SkillScriptResult } from '@knowledge/contracts/ai/skills';
import { parseSkillScriptResult } from './skill-script-contract.js';

const MAX_REPLY = 192 * 1024;

function frame(key: Buffer, { resources, ...options }: SkillScriptRequest) {
  const json = Buffer.from(JSON.stringify({ ...options, resources: resources.map(({ file }) => ({ file })) }));
  if (json.length > 2 * 1024 * 1024) throw new Error();
  const size = Buffer.alloc(4);
  size.writeUInt32BE(json.length);
  const body = Buffer.concat([size, json, ...resources.map(r => r.bytes)]);
  const header = randomBytes(28);
  header.writeUInt32BE(body.length);
  header.writeBigUInt64BE(BigInt(Date.now()), 4);
  const mac = createHmac('sha256', key).update('knowledge.skill.v1\0').update(header).update(body).digest();
  return Buffer.concat([header, mac, body]);
}

async function receive(socket: TLSSocket, limit: number): Promise<SkillScriptResult | null> {
  const data = Buffer.alloc(4 + MAX_REPLY);
  let offset = 0;
  for await (const chunk of socket) {
    if (chunk.length > data.length - offset) return null;
    offset += chunk.copy(data, offset);
    if (offset >= 4 && (data.readUInt32BE() > MAX_REPLY || offset > 4 + data.readUInt32BE())) return null;
  }
  if (offset < 4 || offset !== data.readUInt32BE() + 4) return null;
  const json = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data.subarray(4, offset));
  const value = JSON.parse(json);
  if (JSON.stringify(value) !== json) return null;
  for (const stream of [value?.stdout, value?.stderr]) {
    if (stream === undefined) continue;
    if (typeof stream?.bytes !== 'string') return null;
    const bytes = Buffer.from(stream.bytes, 'base64');
    if (bytes.toString('base64') !== stream.bytes) return null;
    stream.bytes = bytes;
  }
  return parseSkillScriptResult(value, limit);
}

/** Deployment-owned TLS peer and separate request key. No configured peer ships with Knowledge. */
interface RunnerPeer {
  host: string;
  port: number;
  ca: Buffer;
  key: Buffer;
}

export class SkillRunnerClient {
  constructor(private readonly peer: RunnerPeer | null) {}

  get configured() { return this.peer !== null; }

  async run(signal: AbortSignal, authorize: (send: (request: SkillScriptRequest) => void) => Promise<void>): Promise<SkillScriptResult | null> {
    if (!this.peer || this.peer.key.length !== 32 || !this.peer.ca.length) return null;
    const { host, port, ca, key } = this.peer;
    signal.throwIfAborted();
    const socket = connect({ host, port, servername: host, ca, rejectUnauthorized: true, minVersion: 'TLSv1.3' });
    // A disconnect can also arrive while waiting for the final permission checks.
    socket.on('error', () => socket.destroy());
    addAbortSignal(signal, socket);
    try {
      await once(socket, 'secureConnect', { signal });
      if (!socket.authorized) return null;
      let limit = 0;
      await authorize(request => {
        signal.throwIfAborted();
        if (limit || socket.destroyed || socket.readableLength || !socket.writable) throw new Error();
        limit = request.outputBytes;
        socket.write(frame(key, request));
      });
      if (!limit || signal.aborted) return null;
      // The one-job peer closes stdout after its reply. Closing our input early cancels it.
      return await receive(socket, limit);
    } finally {
      socket.destroy();
    }
  }
}
