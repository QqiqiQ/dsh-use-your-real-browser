/**
 * SightHand Bridge — WebSocket server.
 *
 * Binds 127.0.0.1 only, accepts one Eye session, enforces token + origin /
 * extensionId, and multiplexes request/response over the socket. Browser
 * policy (workspace / tab / action safety) belongs to the Eye; this layer
 * transports and times out.
 */

import { EventEmitter } from 'node:events';
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { WebSocketServer } from 'ws';

import { DEFAULT_PORT, ERROR_CODES, PORT_RANGE, PROTOCOL_VERSION, fail, ok } from './protocol.js';

const STATE_VERSION = 1;
const PAIRING_TTL_MS = 10 * 60 * 1000;
const MAX_PAIR_ATTEMPTS = 5;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export class BridgeError extends Error {
  constructor(code, message, hint = '', extra = {}) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    this.hint = hint;
    this.retryable = Boolean(extra.retryable);
    this.detail = extra.detail;
  }
}

export class BridgeServer extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = {
      host: '127.0.0.1',
      port: options.port ?? DEFAULT_PORT,
      portRange: options.portRange ?? PORT_RANGE,
      protocol: PROTOCOL_VERSION,
      extensionId: options.extensionId ?? '',
      cdpAuth: options.cdpAuth ?? 'manual',
      stateDir: options.stateDir ?? join(homedir(), '.dsh', 'browser-bridge'),
      version: options.version ?? '0.1.0',
      requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    };
    this.instanceId = randomBytes(8).toString('hex');
    this.listening = false;
    this.port = null;
    this.paired = false;
    this.token = '';
    this.workspace = null;
    this.tabs = [];
    this.eye = null;
    this.pending = new Map();
    this.seq = 0;
    this.pairing = null;
    this.pairAttempts = 0;
    this._wss = null;
    this._stopped = false;
  }

  get stateFile() {
    return join(this.options.stateDir, 'state.json');
  }

  async start() {
    if (this.listening) return this.status();
    await this._loadState();

    const ports = [this.options.port, ...this.options.portRange].filter(
      (value, index, all) => Number.isInteger(value) && value > 0 && all.indexOf(value) === index,
    );

    let lastError = null;
    for (const port of ports) {
      try {
        const wss = new WebSocketServer({ host: this.options.host, port });
        await new Promise((resolve, reject) => {
          const onError = (error) => {
            wss.off('listening', onListening);
            reject(error);
          };
          const onListening = () => {
            wss.off('error', onError);
            resolve();
          };
          wss.once('error', onError);
          wss.once('listening', onListening);
        });
        this._wss = wss;
        this.port = port;
        this.listening = true;
        wss.on('connection', (ws, request) => this._onConnection(ws, request));
        wss.on('error', (error) => this.emit('error', error));
        this.emit('listening', { port });
        return this.status();
      } catch (error) {
        lastError = error;
        if (error?.code !== 'EADDRINUSE') break;
      }
    }

    throw new BridgeError(
      ERROR_CODES.INTERNAL,
      `Bridge 无法监听 ${this.options.host}:${ports.join('/')}：${lastError?.message ?? '未知错误'}`,
      '检查端口是否被占用，或修改插件配置 port',
    );
  }

  async stop() {
    this._stopped = true;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new BridgeError(ERROR_CODES.INTERNAL, 'Bridge 已停止'));
      this.pending.delete(id);
    }
    if (this.eye?.ws) {
      try {
        this.eye.ws.close(1001, 'bridge stopping');
      } catch {
        /* ignore */
      }
    }
    this.eye = null;
    this.listening = false;
    const wss = this._wss;
    this._wss = null;
    if (wss) {
      await new Promise((resolve) => wss.close(() => resolve()));
    }
    this.port = null;
  }

  status() {
    const pairingActive = Boolean(this.pairing && Date.now() <= this.pairing.expiresAt);
    return {
      instanceId: this.instanceId,
      listening: this.listening,
      port: this.port,
      protocol: this.options.protocol,
      connected: Boolean(this.eye?.authenticated),
      paired: this.paired,
      repair: Boolean(this.pairing?.repair),
      pairingCode: pairingActive ? this.pairing.code : null,
      pairingExpiresAt: pairingActive ? this.pairing.expiresAt : null,
      extensionId: this.eye?.extensionId ?? this.options.extensionId ?? null,
      origin: this.eye?.origin ?? null,
      workspace: this.workspace,
      tabs: this.tabs,
      cdpAuth: this.options.cdpAuth,
      stateFile: this.stateFile,
    };
  }

  async request(method, params = {}, options = {}) {
    const eye = this.eye;
    if (!eye?.authenticated || eye.ws.readyState !== 1) {
      throw new BridgeError(
        ERROR_CODES.PAIRING_REQUIRED,
        '浏览器扩展尚未连接或尚未配对',
        '打开 SightHand Eye 侧边栏，先完成配对',
      );
    }

    const id = String(++this.seq);
    const timeoutMs = options.timeoutMs ?? this.options.requestTimeoutMs;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new BridgeError(
            ERROR_CODES.TIMEOUT,
            `等待扩展响应超时（${method}）`,
            '确认标签页还在、页面没有卡死，然后重试',
            { retryable: true },
          ),
        );
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        eye.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(
          new BridgeError(ERROR_CODES.INTERNAL, `发送给扩展失败：${error?.message ?? error}`),
        );
      }
    });
  }

  async _loadState() {
    await mkdir(this.options.stateDir, { recursive: true });
    try {
      const raw = await readFile(this.stateFile, 'utf8');
      const saved = JSON.parse(raw);
      if (saved?.version === STATE_VERSION && typeof saved.token === 'string') {
        this.token = saved.token;
        this.paired = Boolean(saved.paired);
        if (!this.options.extensionId && saved.extensionId) {
          this.options.extensionId = saved.extensionId;
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.emit('error', new Error(`读取 ${this.stateFile} 失败：${error.message}`));
      }
    }

    if (!this.token) {
      this.token = randomBytes(32).toString('hex');
      this.paired = false;
    }
    if (!this.paired) this._newPairingCode();
    await this._persistState();
  }

  _newPairingCode({ repair = false } = {}) {
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    this.pairing = { code, expiresAt: Date.now() + PAIRING_TTL_MS, repair };
    this.pairAttempts = 0;
    return code;
  }

  async _persistState() {
    await mkdir(dirname(this.stateFile), { recursive: true });
    const payload = {
      version: STATE_VERSION,
      token: this.token,
      paired: this.paired,
      extensionId: this.options.extensionId || this.eye?.extensionId || '',
      updatedAt: new Date().toISOString(),
    };
    await writeFile(this.stateFile, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  }

  _onConnection(ws, request) {
    const origin = request?.headers?.origin ?? null;
    if (this.options.extensionId && origin && origin !== `chrome-extension://${this.options.extensionId}`) {
      ws.close(4003, 'origin rejected');
      return;
    }

    const previous = this.eye;
    if (previous?.ws && previous.ws.readyState === 1) {
      try {
        previous.ws.send(
          JSON.stringify({ method: 'event.replaced', params: { instanceId: this.instanceId } }),
        );
      } catch {
        /* ignore */
      }
      previous.ws.close(4001, 'replaced by a newer Eye connection');
    }

    const eye = {
      ws,
      origin,
      connectedAt: Date.now(),
      authenticated: false,
      extensionId: '',
      hello: null,
    };
    this.eye = eye;
    this.emit('eye-connected', { origin });

    ws.on('message', (data) => {
      this._onMessage(eye, data).catch((error) => {
        this.emit('error', error);
        this._send(ws, fail(null, ERROR_CODES.INTERNAL, String(error?.message ?? error)));
      });
    });
    ws.on('close', () => {
      if (this.eye === eye) {
        this.eye = null;
        this.emit('eye-disconnected');
      }
    });
    ws.on('error', (error) => this.emit('error', error));
  }

  async _onMessage(eye, data) {
    let message;
    try {
      message = JSON.parse(String(data));
    } catch {
      return this._send(eye.ws, fail(null, ERROR_CODES.BAD_PARAMS, '消息不是合法 JSON'));
    }
    if (!message || typeof message !== 'object') return;
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      return this._onResponse(message);
    }
    if (typeof message.method !== 'string') {
      return this._send(eye.ws, fail(message.id, ERROR_CODES.BAD_PARAMS, '缺少 method'));
    }

    try {
      const response = await this._dispatch(eye, message.id, message.method, message.params ?? {});
      if (response !== undefined) this._send(eye.ws, response);
    } catch (error) {
      const code = error instanceof BridgeError ? error.code : ERROR_CODES.INTERNAL;
      this._send(
        eye.ws,
        fail(
          message.id,
          code,
          String(error?.message ?? error),
          error?.hint ?? '',
          Boolean(error?.retryable),
          error?.detail,
        ),
      );
    }
  }

  async _dispatch(eye, id, method, params) {
    if (method === 'pair.request') {
      // 已配对但当前连接没有通过 hello：例如扩展丢了 token、Bridge 的
      // state 被替换。此时允许用户用一次性的 repair code 重新授权，
      // 而不是永久卡在 paired=true / token 无效。用户仍需在侧栏手输码，
      // 所以这不是“自动放行”。
      if (this.paired && !eye.authenticated) {
        const active = this.pairing && Date.now() <= this.pairing.expiresAt;
        if (!active) this._newPairingCode({ repair: true });
      }
      const pairingActive = Boolean(this.pairing && Date.now() <= this.pairing.expiresAt);
      return ok(id, {
        paired: this.paired,
        repair: Boolean(pairingActive && this.pairing.repair),
        pairingRequired: !this.paired || Boolean(pairingActive && this.pairing.repair),
        expiresIn: pairingActive
          ? Math.max(0, Math.floor((this.pairing.expiresAt - Date.now()) / 1000))
          : 0,
        instanceId: this.instanceId,
      });
    }

    if (method === 'pair.confirm') {
      return this._confirmPair(eye, id, params);
    }

    if (method === 'hello') {
      return this._acceptHello(eye, id, params);
    }

    if (!eye.authenticated) {
      throw new BridgeError(
        ERROR_CODES.PAIRING_REQUIRED,
        '尚未完成配对/hello',
        '先发送 pair.confirm 或带 token 的 hello',
      );
    }

    if (method.startsWith('event.')) {
      this._onEvent(method, params);
      return ok(id, { accepted: true });
    }

    if (method.startsWith('cmd.')) {
      throw new BridgeError(
        ERROR_CODES.UNKNOWN_METHOD,
        `Bridge 不接受扩展发来的 ${method}`,
      );
    }

    throw new BridgeError(ERROR_CODES.UNKNOWN_METHOD, `未知方法 ${method}`);
  }

  _confirmPair(eye, id, params) {
    const code = String(params?.code ?? '').trim();
    const pairing = this.pairing;
    if (!pairing || Date.now() > pairing.expiresAt) {
      throw new BridgeError(
        ERROR_CODES.AUTH_FAILED,
        '配对码已过期',
        '从 browser_status 读取当前码，或重启 Bridge 生成新码',
      );
    }
    if (this.pairAttempts >= MAX_PAIR_ATTEMPTS) {
      throw new BridgeError(ERROR_CODES.AUTH_FAILED, '配对尝试过多，请重启 Bridge');
    }
    if (code.length !== 6 || code !== pairing.code) {
      this.pairAttempts += 1;
      throw new BridgeError(
        ERROR_CODES.AUTH_FAILED,
        '配对码不正确',
        `剩余尝试 ${Math.max(0, MAX_PAIR_ATTEMPTS - this.pairAttempts)} 次`,
      );
    }
    // 已配对时只接受 repair code；普通首次配对码不允许覆盖现有 token。
    if (this.paired && !pairing.repair) {
      throw new BridgeError(ERROR_CODES.AUTH_FAILED, '该 Bridge 已经配对过了');
    }

    if (this.paired) {
      // 轮换 token：旧 token 立即失效，其他残留连接无法继续使用。
      this.token = randomBytes(32).toString('hex');
    }
    this.paired = true;
    this.pairing = null;
    this.pairAttempts = 0;
    this._persistState().catch((error) => this.emit('error', error));
    this.emit('paired');
    return ok(id, { token: this.token, paired: true });
  }

  _acceptHello(eye, id, params) {
    const token = String(params?.token ?? '');
    if (!token || !this._tokenMatches(token)) {
      throw new BridgeError(ERROR_CODES.AUTH_FAILED, 'token 不匹配', '重新配对，或从状态文件恢复 token');
    }

    const extensionId = String(params?.extensionId ?? '').trim();
    if (this.options.extensionId && extensionId !== this.options.extensionId) {
      throw new BridgeError(
        ERROR_CODES.AUTH_FAILED,
        '扩展 ID 与配置不一致',
        '检查插件配置 extensionId 与 chrome://extensions 中的 ID',
      );
    }
    if (eye.origin && extensionId && eye.origin !== `chrome-extension://${extensionId}`) {
      throw new BridgeError(ERROR_CODES.AUTH_FAILED, 'Origin 与扩展 ID 不一致');
    }

    eye.authenticated = true;
    eye.extensionId = extensionId;
    eye.hello = params;
    if (extensionId && !this.options.extensionId) this.options.extensionId = extensionId;

    // 有效 token 已经证明身份，repair code 立即作废；如果 state 曾丢失
    // paired 标记，也顺手恢复，避免无意义地要求重新配对。
    let stateChanged = false;
    if (this.pairing?.repair) {
      this.pairing = null;
      this.pairAttempts = 0;
      stateChanged = true;
    }
    if (!this.paired) {
      this.paired = true;
      stateChanged = true;
    }
    if (stateChanged) this._persistState().catch((error) => this.emit('error', error));

    this.emit('eye-authenticated', { extensionId, version: params?.version ?? null });
    return ok(id, {
      serverVersion: this.options.version,
      protocol: this.options.protocol,
      port: this.port,
      instanceId: this.instanceId,
      workspace: this.workspace,
      cdpAuth: this.options.cdpAuth,
    });
  }

  _tokenMatches(candidate) {
    const a = Buffer.from(String(candidate));
    const b = Buffer.from(String(this.token));
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  _onResponse(message) {
    const id = String(message.id);
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (message.error) {
      const error = message.error;
      pending.reject(
        new BridgeError(
          error.code ?? ERROR_CODES.INTERNAL,
          error.message ?? '扩展返回错误',
          error.hint ?? '',
          { retryable: error.retryable, detail: error.detail },
        ),
      );
      return;
    }
    const result = message.result ?? {};
    pending.resolve(result?.data ?? result);
  }

  _onEvent(method, params) {
    if (method === 'event.tab') {
      if (params?.workspace !== undefined) this.workspace = params.workspace;
      if (Array.isArray(params?.tabs)) this.tabs = params.tabs;
      if (params?.workspaceWindowId !== undefined && this.workspace) {
        this.workspace = { ...this.workspace, windowId: params.workspaceWindowId };
      }
    }
    this.emit(method, params);
  }

  _send(ws, payload) {
    if (!ws || ws.readyState !== 1) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch (error) {
      this.emit('error', error);
    }
  }
}
