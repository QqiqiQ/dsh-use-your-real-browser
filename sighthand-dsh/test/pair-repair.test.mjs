/**
 * Pairing repair test: a Bridge that is already paired must not strand an
 * extension whose token was lost. A one-time repair code should rotate the
 * token, while a normal (non-repair) code still must not overwrite a paired
 * Bridge.
 *
 *   node test/pair-repair.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';

import { BridgeServer } from '../src/bridge-server.js';

const stateDir = await mkdtemp(join(tmpdir(), 'sighthand-pair-repair-'));
const bridge = new BridgeServer({ port: 17422, stateDir });
await bridge.start();

function openClient() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${bridge.status().port}`);
    const pending = new Map();
    ws.on('message', (raw) => {
      const message = JSON.parse(String(raw));
      if (!message.id) return;
      const item = pending.get(String(message.id));
      if (!item) return;
      pending.delete(String(message.id));
      if (message.error) item.reject(message.error);
      else item.resolve(message.result?.data ?? {});
    });
    ws.once('open', () => {
      resolve({
        ws,
        rpc(id, method, params = {}) {
          return new Promise((resolveRpc, rejectRpc) => {
            pending.set(String(id), { resolve: resolveRpc, reject: rejectRpc });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
      });
    });
    ws.once('error', reject);
  });
}

const first = await openClient();
await first.rpc(1, 'pair.request', { extensionId: 'mock', version: '0.1.0' });
const firstCode = bridge.status().pairingCode;
assert.ok(firstCode, 'first pairing should expose a code');
const firstPair = await first.rpc(2, 'pair.confirm', { code: firstCode });
const token1 = String(firstPair.token ?? '');
assert.ok(token1, 'first pairing should return a token');
assert.equal(bridge.status().paired, true);
await first.rpc(3, 'hello', { token: token1, extensionId: 'mock', version: '0.1.0' });
assert.equal(bridge.status().connected, true);
first.ws.close();
await new Promise((resolve) => setTimeout(resolve, 120));
assert.equal(bridge.status().connected, false);

const second = await openClient();
let badTokenError = null;
try {
  await second.rpc(4, 'hello', { token: 'not-the-token', extensionId: 'mock', version: '0.1.0' });
} catch (error) {
  badTokenError = error;
}
assert.equal(badTokenError?.code, 'AUTH_FAILED');

const repairRequest = await second.rpc(5, 'pair.request', { extensionId: 'mock', version: '0.1.0' });
assert.equal(repairRequest.paired, true);
assert.equal(repairRequest.repair, true);
assert.equal(repairRequest.pairingRequired, true);
const repairCode = bridge.status().pairingCode;
assert.ok(repairCode, 'repair request should expose a replacement code');
assert.notEqual(repairCode, firstCode);

const repaired = await second.rpc(6, 'pair.confirm', { code: repairCode });
const token2 = String(repaired.token ?? '');
assert.ok(token2, 'repair should return a new token');
assert.notEqual(token2, token1, 'repair must rotate the token');
await second.rpc(7, 'hello', { token: token2, extensionId: 'mock', version: '0.1.0' });
assert.equal(bridge.status().connected, true);
assert.equal(bridge.status().repair, false);

second.ws.close();
await bridge.stop();
console.log('Pairing repair test passed: paired bridge accepts one-time repair code and rotates token');
