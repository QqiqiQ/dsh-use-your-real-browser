/**
 * M0 smoke test: no Chrome, no DSH. A mock Eye speaks the same WS protocol
 * and answers a viewport screenshot + click.
 *
 *   node test/m0.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';

import { BridgeServer } from '../src/bridge-server.js';
import { registerTools } from '../src/tools.js';
import { parseDataUrl } from '../src/screenshot.js';

const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6nH0AAAAASUVORK5CYII=';

const meta = {
  url: 'https://example.test/',
  title: 'Mock',
  capture: 'viewport',
  expand: 'none',
  coordinateSpace: 'viewport',
  cssViewport: { width: 1280, height: 800 },
  image: { width: 1280, height: 800 },
  dpr: 1,
  scroll: { x: 0, y: 0 },
  marks: 1,
  refs: [{ ref: 'e1', role: 'button', name: '搜索', rect: { x: 10, y: 20, w: 80, h: 30 } }],
  scrollables: [],
  media: [],
};

const stateDir = await mkdtemp(join(tmpdir(), 'sighthand-m0-'));
const bridge = new BridgeServer({ port: 17421, stateDir });
await bridge.start();
assert.equal(bridge.status().listening, true);

const ws = new WebSocket(`ws://127.0.0.1:${bridge.status().port}`);
await new Promise((resolve, reject) => {
  ws.once('open', resolve);
  ws.once('error', reject);
});

let token = '';
const calls = [];
const send = (id, method, params = {}) => ws.send(JSON.stringify({ id, method, params }));

ws.on('message', (raw) => {
  const message = JSON.parse(String(raw));
  if (!message.method) return;
  if (message.id === undefined) return;
  calls.push(message.method);
  let result;
  if (message.method === 'pair.request') {
    result = { ok: true, data: { pairingRequired: true, expiresIn: 600, instanceId: bridge.status().instanceId } };
  } else if (message.method === 'pair.confirm') {
    const good = message.params.code === bridge.status().pairingCode;
    result = good
      ? { ok: true, data: { token: bridge.token, paired: true } }
      : { ok: false, error: { code: 'AUTH_FAILED', message: '配对码错误' } };
  } else if (message.method === 'hello') {
    result = {
      ok: true,
      data: {
        serverVersion: '0.1.0',
        protocol: 1,
        port: bridge.status().port,
        instanceId: bridge.status().instanceId,
        workspace: null,
        cdpAuth: 'manual',
      },
    };
  } else if (message.method === 'cmd.screenshot') {
    result = { ok: true, data: { dataUrl: PNG, meta } };
  } else if (message.method === 'cmd.click') {
    result = { ok: true, data: { clicked: true, ref: message.params.ref, screenshot: null } };
  } else if (message.method === 'cmd.workspace') {
    result = { ok: true, data: { workspace: { windowId: 9, controlled: [] } } };
  } else {
    result = { ok: false, error: { code: 'UNKNOWN_METHOD', message: message.method } };
  }
  ws.send(JSON.stringify({ id: message.id, result }));
});

send(1, 'pair.request', { extensionId: 'mock', version: '0.1.0' });
await new Promise((resolve) => setTimeout(resolve, 60));
assert.ok(bridge.status().pairingCode, 'bridge should expose a pairing code');

send(2, 'pair.confirm', { code: bridge.status().pairingCode });
await new Promise((resolve) => setTimeout(resolve, 120));
token = bridge.token;
assert.equal(bridge.status().paired, true);
assert.ok(token);

send(3, 'hello', { token, extensionId: 'mock', version: '0.1.0' });
await new Promise((resolve) => setTimeout(resolve, 60));
assert.equal(bridge.status().connected, true);

const shot = await bridge.request('cmd.screenshot', { capture: 'viewport' }, { timeoutMs: 3000 });
assert.equal(shot.meta.capture, 'viewport');
assert.equal(parseDataUrl(shot.dataUrl)?.mediaType, 'image/png');

const tools = [];
const attachments = {
  saveImage: async ({ data, mediaType }) => ({ kind: 'image', mediaType, size: data.length }),
};
const ctx = {
  tools: { register: (tool) => tools.push(tool) },
  attachments,
  get: (name) => (name === 'attachments' ? attachments : null),
  effect: () => {},
};
registerTools(ctx, { bridge, logger: { warn() {} }, parseDataUrl });
assert.equal(tools.length, 15);

const look = tools.find((tool) => tool.name === 'browser_look');
const rendered = await look.execute({ capture: 'viewport' });
assert.ok(rendered.attachment, 'browser_look should save an attachment');
assert.match(rendered.text, /viewport/);

const click = tools.find((tool) => tool.name === 'browser_click');
const clicked = await click.execute({ ref: 'e1' });
assert.match(clicked.text, /clicked/);

const open = tools.find((tool) => tool.name === 'browser_open');
const opened = await open.execute({ action: 'createWorkspace', url: 'https://example.test/' });
assert.equal(opened.workspace.windowId, 9);

ws.close();
await bridge.stop();
console.log('M0 smoke test passed:', calls.join(', '));
