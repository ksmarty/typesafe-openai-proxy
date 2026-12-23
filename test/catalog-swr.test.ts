import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// The snapshot lives under DATA_DIR, resolved when catalog.ts loads; point it at scratch.
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'trp-swr-'));

const { clearCatalogCache, getCatalog } = await import('../src/catalog.js');
const { defaultConfig } = await import('../src/config.js');

const TOKEN = 'swr-test-token';
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const REPLY_DELAY_MS = 150;

const ANSWERS: Record<string, unknown> = {
  'homeassistant/expose_entity/list': {
    exposed_entities: { 'light.kitchen_lights': { conversation: true }, 'switch.projector_power': { conversation: true } },
  },
  'config/area_registry/list': [{ area_id: 'kitchen', name: 'Kitchen' }],
  'config/device_registry/list': [],
  'config/floor_registry/list': [],
  'config/entity_registry/list': [
    { entity_id: 'light.kitchen_lights', name: 'Kitchen Lights', area_id: 'kitchen' },
    { entity_id: 'switch.projector_power', name: 'Projector Power', area_id: 'kitchen' },
  ],
  get_states: [
    { entity_id: 'light.kitchen_lights', state: 'on', attributes: {} },
    { entity_id: 'switch.projector_power', state: 'off', attributes: {} },
  ],
};

function accept(key: string): string {
  return createHash('sha1').update(key + GUID).digest('base64');
}

function frame(text: string): Buffer {
  const payload = Buffer.from(text);
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function readFrames(buffer: Buffer): { messages: string[]; rest: Buffer } {
  const messages: string[] = [];
  let rest = buffer;
  for (;;) {
    if (rest.length < 2) break;
    const opcode = rest[0]! & 0x0f;
    const masked = (rest[1]! & 0x80) !== 0;
    let length = rest[1]! & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (rest.length < 4) break;
      length = rest.readUInt16BE(2);
      offset = 4;
    }
    const maskKey = masked ? rest.subarray(offset, offset + 4) : Buffer.alloc(0);
    if (masked) offset += 4;
    if (rest.length < offset + length) break;
    const payload = Buffer.from(rest.subarray(offset, offset + length));
    if (masked) for (let i = 0; i < payload.length; i += 1) payload[i] = payload[i]! ^ maskKey[i % 4]!;
    if (opcode === 0x1) messages.push(payload.toString('utf8'));
    rest = rest.subarray(offset + length);
  }
  return { messages, rest };
}

/** A Home Assistant websocket that counts connections and answers slowly, on purpose. */
async function slowHomeAssistant(): Promise<{ url: string; connections: () => number; stop: () => void }> {
  let connections = 0;
  const server = createServer((_request, response) => {
    response.writeHead(400);
    response.end();
  });
  const sockets: Duplex[] = [];
  server.on('upgrade', (request, socket) => {
    sockets.push(socket);
    connections += 1;
    const key = request.headers['sec-websocket-key'];
    if (typeof key !== 'string') {
      socket.destroy();
      return;
    }
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept(key)}\r\n\r\n`,
    );
    socket.write(frame(JSON.stringify({ type: 'auth_required', ha_version: '2026.10.0' })));

    let buffer = Buffer.alloc(0);
    const pending: { id?: number; type: string }[] = [];
    let scheduled = false;

    socket.on('data', (chunk: Buffer) => {
      const parsed = readFrames(Buffer.concat([buffer, chunk]));
      buffer = parsed.rest;
      for (const message of parsed.messages) {
        const incoming = JSON.parse(message) as { id?: number; type: string };
        if (incoming.type === 'auth') {
          socket.write(frame(JSON.stringify({ type: 'auth_ok', ha_version: '2026.10.0' })));
          continue;
        }
        pending.push(incoming);
      }
      // The six-command batch and the one-command exposure probe share this socket code, so
      // settle briefly to collect the batch, then answer slowly on purpose.
      if (scheduled) return;
      scheduled = true;
      setTimeout(() => {
        setTimeout(() => {
          for (const incoming of pending) {
            const result = ANSWERS[incoming.type];
            socket.write(
              frame(
                JSON.stringify(
                  result === undefined
                    ? { id: incoming.id, type: 'result', success: false, error: { code: 'unknown_command', message: 'unknown command' } }
                    : { id: incoming.id, type: 'result', success: true, result },
                ),
              ),
            );
          }
        }, REPLY_DELAY_MS);
      }, 30);
    });
    socket.on('error', () => socket.destroy());
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    connections: () => connections,
    stop: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test('past its TTL the catalog is served at once and rebuilt behind the request', async () => {
  const ha = await slowHomeAssistant();
  try {
    clearCatalogCache();
    const config = defaultConfig();
    config.catalog = { ...config.catalog, haUrl: ha.url, haToken: TOKEN, cacheMs: 10 };

    const first = await getCatalog(config);
    assert.equal(first.entities.length, 2);
    const firstConnections = ha.connections();

    await sleep(25); // past the 10 ms TTL; the next build answers 180 ms later
    const started = Date.now();
    const stale = await getCatalog(config);
    const waited = Date.now() - started;
    assert.equal(stale, first, 'the cached catalog answers immediately');
    assert.ok(waited < 80, `should not wait for the rebuild, waited ${waited} ms`);

    // The rebuild did start, and once it lands the next read sees the newer catalog.
    for (let tries = 0; tries < 20 && ha.connections() === firstConnections; tries += 1) await sleep(10);
    assert.ok(ha.connections() > firstConnections, 'the rebuild was started in the background');
    await sleep(30 + REPLY_DELAY_MS + 100);
    const next = await getCatalog(config);
    assert.notEqual(next, first, 'the rebuilt catalog eventually replaces the stale one');
    assert.ok(next.builtAt >= first.builtAt);
  } finally {
    ha.stop();
  }
});

test('a state question asks for a fresh catalog and waits for it', async () => {
  const ha = await slowHomeAssistant();
  try {
    clearCatalogCache();
    const config = defaultConfig();
    config.catalog = { ...config.catalog, haUrl: ha.url, haToken: TOKEN, cacheMs: 10 };

    const first = await getCatalog(config);
    await sleep(25);
    const fresh = await getCatalog(config, undefined, { maxAgeMs: 1 });
    assert.notEqual(fresh, first, 'a question does not get the stale catalog');
    assert.equal(fresh.entities.length, 2);
  } finally {
    ha.stop();
  }
});
