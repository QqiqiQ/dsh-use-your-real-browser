/**
 * SightHand Eye — MV3 service worker.
 *
 * M0 scope: loopback WS to the DSH Bridge, pairing, one workspace window,
 * controlled tabs, viewport screenshots, DOM snapshot, percentage clicks,
 * text input, presses, scrolling, navigation and a small side-panel API.
 * Full/nested capture and CDP mode deliberately return explicit errors here;
 * they are M2/M3 work and must not silently degrade.
 */

import {
  PROTOCOL_VERSION,
  PORT_RANGE,
  ERROR_CODES,
  ok,
  fail,
  isRestrictedUrl,
} from '../shared/protocol.js';

const SETTINGS_KEY = 'sighthand.settings';
const VERSION = '0.1.0';
const MAX_TABS = 8;
const FULL_MAX_HEIGHT = 100000;
// DOM 分块每屏要等 captureVisibleTab 配额，不能按 CDP 的 100000px 上限跑，否则会超时。
const DOM_FULL_MAX_HEIGHT = 20000;
// DSH 单边上限 8192px 是图片像素，不是 CSS 像素；按当前 dpr 换算成 CSS 高度。
const FULL_TILE_IMAGE_PX = 8000;
const HEARTBEAT_MS = 25_000;
const RECONNECT_MS = 3_000;
const lastCoordinateSpace = new Map();

const DEFAULT_SETTINGS = Object.freeze({
  bridgePort: 17321,
  token: '',
  extensionId: '',
  workspaceWindowId: null,
  cdpAuth: 'manual',
  webNavigation: false,
  defaultCapture: 'viewport',
  defaultExpand: 'none',
  annotate: 'auto',
  focusWorkspace: 'auto',
  composerSelectors: {},
  subtitleSelectors: {},
});

class EyeError extends Error {
  constructor(code, message, hint = '', retryable = false) {
    super(message);
    this.code = code;
    this.hint = hint;
    this.retryable = retryable;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let settings = { ...DEFAULT_SETTINGS };
let controlled = new Set();
let lastShot = null;
let ws = null;
let connecting = false;
let connectEpoch = 0;
const inflightSockets = new Set();
let reconnectTimer = null;
let heartbeatTimer = null;
let sequence = 0;
let lastActionAt = 0;
let lastClick = null;
let recentNewTabs = [];
let recentNewWindows = [];
const pending = new Map();
let serverInfo = {
  instanceId: '',
  pairingRequired: false,
  repair: false,
  protocol: PROTOCOL_VERSION,
  port: null,
  connected: false,
  paired: false,
};
let lastError = '';

const ready = loadSettings();

async function loadSettings() {
  try {
    const stored = await chrome.storage.local.get(SETTINGS_KEY);
    settings = { ...DEFAULT_SETTINGS, ...(stored?.[SETTINGS_KEY] ?? {}) };
    settings.workspaceWindowId = Number.isInteger(settings.workspaceWindowId)
      ? settings.workspaceWindowId
      : null;
  } catch {
    settings = { ...DEFAULT_SETTINGS };
  }
}

async function saveSettings() {
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
}

function status() {
  return {
    connection: serverInfo.connected
      ? 'connected'
      : serverInfo.pairingRequired
        ? 'pairing'
        : connecting
          ? 'connecting'
          : 'disconnected',
    port: serverInfo.port,
    paired: serverInfo.paired,
    repair: Boolean(serverInfo.repair),
    protocol: serverInfo.protocol,
    version: VERSION,
    serverInstanceId: serverInfo.instanceId,
    extensionId: chrome.runtime.id,
    workspaceWindowId: settings.workspaceWindowId,
    controlledTabIds: [...controlled],
    cdpAuth: settings.cdpAuth,
    webNavigation: settings.webNavigation,
    defaultCapture: settings.defaultCapture,
    defaultExpand: settings.defaultExpand,
    lastError,
    lastShot: lastShot
      ? {
          tabId: lastShot.tabId,
          meta: lastShot.meta,
          at: lastShot.at,
        }
      : null,
  };
}

function notifyUi() {
  chrome.runtime.sendMessage({ type: 'sighthand-ui-event', status: status() }).catch(() => {});
}

function composerSelectorFor(url) {
  try {
    const origin = new URL(url).origin;
    const selector = settings.composerSelectors?.[origin];
    return typeof selector === 'string' ? selector : '';
  } catch {
    return '';
  }
}

function subtitleSelectorFor(url) {
  try {
    const origin = new URL(url).origin;
    const selector = settings.subtitleSelectors?.[origin];
    return typeof selector === 'string' ? selector : '';
  } catch {
    return '';
  }
}

function setError(error) {
  lastError = error?.message ? `${error.code ?? 'ERROR'}: ${error.message}` : String(error ?? '');
  notifyUi();
}

// ---------------------------------------------------------------------------
// WS transport

function wsUrl(port) {
  return `ws://127.0.0.1:${port}`;
}

function sendFrame(frame) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(frame));
  return true;
}

function request(method, params = {}, timeoutMs = 30_000) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return Promise.reject(new EyeError(ERROR_CODES.INTERNAL, 'Bridge 未连接', '先让侧边栏连接 Bridge'));
  }
  const id = String(++sequence);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new EyeError(ERROR_CODES.TIMEOUT, `${method} 超时`, '检查 Bridge 和页面是否响应'));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

function clearPending(error) {
  for (const [id, item] of pending) {
    clearTimeout(item.timer);
    item.reject(error);
    pending.delete(id);
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect().catch(() => {});
  }, RECONNECT_MS);
}

async function connect({ force = false, retryMs = 0 } = {}) {
  await ready;
  if (force) {
    // Invalidate any in-flight scan before touching the current socket; otherwise
    // a stale openSocket() can win the race and overwrite the new connection.
    connectEpoch += 1;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (ws) {
      const previous = ws;
      ws = null;
      try {
        previous.close();
      } catch {
        /* ignore */
      }
    }
    for (const socket of inflightSockets) {
      try {
        socket.close();
      } catch {
        /* ignore */
      }
    }
    inflightSockets.clear();
    connecting = false;
    clearPending(new EyeError(ERROR_CODES.INTERNAL, 'Bridge 连接已手动重置'));
    serverInfo = { ...serverInfo, connected: false, paired: false, repair: false, pairingRequired: false };
    // Give Chrome a moment to finish the old socket close before dialing a new
    // port; without this a manual reconnect often races the old close.
    await sleep(150);
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  if (connecting) return;
  connecting = true;
  const epoch = ++connectEpoch;
  lastError = '';
  const preferred = Number(settings.bridgePort) || PORT_RANGE[0];
  const ports = [preferred, ...PORT_RANGE.filter((port) => port !== preferred)];
  const deadline = Date.now() + Math.max(0, retryMs);
  do {
    for (const port of ports) {
      if (epoch !== connectEpoch) return;
      try {
        await openSocket(port, epoch);
        if (epoch !== connectEpoch) return;
        lastError = '';
        connecting = false;
        notifyUi();
        return;
      } catch (error) {
        if (epoch === connectEpoch) lastError = `${port}: ${error?.message ?? error}`;
      }
    }
    if (Date.now() >= deadline) break;
    await sleep(500);
  } while (epoch === connectEpoch);
  if (epoch !== connectEpoch) return;
  connecting = false;
  serverInfo = { ...serverInfo, connected: false, repair: false, pairingRequired: false };
  scheduleReconnect();
  notifyUi();
}

function openSocket(port, epoch = connectEpoch) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let socket;
    try {
      socket = new WebSocket(wsUrl(port));
    } catch (error) {
      reject(error);
      return;
    }
    inflightSockets.add(socket);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      inflightSockets.delete(socket);
      try {
        socket.close();
      } catch {
        /* ignore */
      }
      reject(new Error(`connect timeout: ${port}`));
    }, 1500);

    socket.onopen = () => {
      if (settled) return;
      inflightSockets.delete(socket);
      if (epoch !== connectEpoch) {
        settled = true;
        clearTimeout(timer);
        try {
          socket.close();
        } catch {
          /* ignore */
        }
        reject(new Error('stale connection'));
        return;
      }
      settled = true;
      clearTimeout(timer);
      ws = socket;
      serverInfo.port = port;
      settings.bridgePort = port;
      saveSettings().catch(() => {});
      clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        sendFrame({ id: `hb-${Date.now()}`, method: 'event.heartbeat', params: { at: Date.now() } });
      }, HEARTBEAT_MS);
      handshake().catch((error) => setError(error));
      resolve();
    };

    socket.onerror = () => {
      if (settled) return;
      settled = true;
      inflightSockets.delete(socket);
      clearTimeout(timer);
      reject(new Error(`connect failed: ${port}`));
    };

    socket.onclose = () => {
      inflightSockets.delete(socket);
      if (ws === socket && epoch === connectEpoch) {
        ws = null;
        serverInfo = { ...serverInfo, connected: false, paired: false, repair: false };
        clearPending(new EyeError(ERROR_CODES.INTERNAL, 'Bridge 连接已断开'));
        notifyUi();
        scheduleReconnect();
      }
    };

    socket.onmessage = (event) => {
      let frame;
      try {
        frame = JSON.parse(String(event.data));
      } catch {
        return;
      }
      handleFrame(frame).catch((error) => setError(error));
    };
  });
}

async function handshake() {
  if (settings.token) {
    try {
      await sendHello();
      return;
    } catch (error) {
      if (error.code !== ERROR_CODES.PAIRING_REQUIRED && error.code !== ERROR_CODES.AUTH_FAILED) {
        throw error;
      }
      settings.token = '';
      await saveSettings();
    }
  }
  const data = await request('pair.request', {
    extensionId: chrome.runtime.id,
    version: VERSION,
    protocol: PROTOCOL_VERSION,
  });
  serverInfo = {
    ...serverInfo,
    connected: false,
    paired: Boolean(data?.paired),
    repair: Boolean(data?.repair),
    pairingRequired: Boolean(data?.pairingRequired),
    instanceId: String(data?.instanceId ?? ''),
    protocol: Number(data?.protocol ?? PROTOCOL_VERSION),
  };
  notifyUi();
}

async function sendHello() {
  const data = await request('hello', {
    token: settings.token,
    extensionId: chrome.runtime.id,
    version: VERSION,
    protocol: PROTOCOL_VERSION,
    instanceId: serverInfo.instanceId,
    capabilities: ['screenshot', 'dom', 'workspace', 'media'],
  });
  serverInfo = {
    ...serverInfo,
    connected: true,
    paired: true,
    pairingRequired: false,
    protocol: Number(data?.protocol ?? PROTOCOL_VERSION),
    instanceId: String(data?.instanceId ?? serverInfo.instanceId),
    port: Number(data?.port ?? serverInfo.port),
  };
  lastError = '';
  if (Number.isInteger(data?.workspace?.windowId)) {
    settings.workspaceWindowId = data.workspace.windowId;
    await saveSettings();
  }
  notifyUi();
}

async function pairWithCode(code) {
  const clean = String(code ?? '').replace(/\D/g, '').slice(0, 6);
  if (clean.length !== 6) {
    throw new EyeError(ERROR_CODES.BAD_PARAMS, '配对码是 6 位数字');
  }
  const data = await request('pair.confirm', { code: clean });
  if (!data?.token) throw new EyeError(ERROR_CODES.AUTH_FAILED, '配对失败：没有拿到 token');
  settings.token = String(data.token);
  await saveSettings();
  await sendHello();
  return status();
}

async function handleFrame(frame) {
  if (!frame || typeof frame !== 'object') return;

  if (frame.id && pending.has(String(frame.id))) {
    const item = pending.get(String(frame.id));
    pending.delete(String(frame.id));
    clearTimeout(item.timer);
    if (frame.error) {
      item.reject(
        new EyeError(
          String(frame.error.code ?? ERROR_CODES.INTERNAL),
          String(frame.error.message ?? 'Bridge 返回错误'),
          String(frame.error.hint ?? ''),
          Boolean(frame.error.retryable),
        ),
      );
    } else {
      item.resolve(frame.result?.data ?? frame.result ?? {});
    }
    return;
  }

  if (frame.method === 'event.replaced') {
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
    serverInfo = { ...serverInfo, connected: false, paired: false, repair: false };
    notifyUi();
    return;
  }

  if (typeof frame.method === 'string' && frame.method.startsWith('cmd.')) {
    try {
      const data = await handleCommand(frame.method, frame.params ?? {});
      sendFrame(ok(frame.id, data));
    } catch (error) {
      const code = error.code ?? ERROR_CODES.INTERNAL;
      sendFrame(fail(frame.id, code, error.message ?? String(error), error.hint ?? '', Boolean(error.retryable)));
    }
  }
}

// ---------------------------------------------------------------------------
// Workspace and tabs

async function getWorkspaceWindowId() {
  if (!Number.isInteger(settings.workspaceWindowId)) {
    throw new EyeError(ERROR_CODES.NO_WORKSPACE, '还没有工作窗口', '先调用 browser_open createWorkspace');
  }
  try {
    const win = await chrome.windows.get(settings.workspaceWindowId);
    if (!win?.id || win.type !== 'normal') throw new Error('window is not a normal browser window');
    return win.id;
  } catch {
    settings.workspaceWindowId = null;
    controlled.clear();
    await saveSettings();
    throw new EyeError(ERROR_CODES.WORKSPACE_LOST, '工作窗口不可用（已关闭或不是普通浏览器窗口）', '重新 createWorkspace 或绑定普通窗口');
  }
}

async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    throw new EyeError(ERROR_CODES.TAB_NOT_CONTROLLED, `标签 ${tabId} 不存在`);
  }
}

async function resolveTab(params) {
  const windowId = await getWorkspaceWindowId();
  if (params?.tabId !== undefined && params?.tabId !== null) {
    const id = Number(params.tabId);
    const tab = await getTab(id);
    // 显式接管过的标签可以来自其他窗口；未显式接管时仍只允许工作窗口。
    if (!controlled.has(id)) {
      throw new EyeError(ERROR_CODES.TAB_NOT_CONTROLLED, `标签 ${id} 不在受控集合`);
    }
    return tab;
  }
  const active = await chrome.tabs.query({ windowId, active: true });
  if (!active[0]) {
    throw new EyeError(ERROR_CODES.NO_CONTROLLED_TAB, '工作窗口里没有活动标签');
  }
  if (!controlled.has(active[0].id)) {
    throw new EyeError(ERROR_CODES.TAB_NOT_CONTROLLED, '工作窗口的活动标签未接管');
  }
  return active[0];
}

function addControlled(tabId) {
  if (!Number.isInteger(tabId)) return;
  if (controlled.size >= MAX_TABS && !controlled.has(tabId)) {
    throw new EyeError(ERROR_CODES.BAD_PARAMS, `受控标签已达上限 ${MAX_TABS}`, '先释放一个标签');
  }
  controlled.add(tabId);
}

async function createWorkspace(params = {}) {
  const url = safeHttpUrl(params.url) ?? 'about:blank';
  let win;
  try {
    win = await chrome.windows.create({ url, focused: true, type: 'normal' });
  } catch (error) {
    throw new EyeError(ERROR_CODES.INTERNAL, `新建工作窗口失败：${error.message}`);
  }
  if (!win?.id) throw new EyeError(ERROR_CODES.INTERNAL, '新建工作窗口失败：没有 windowId');
  settings.workspaceWindowId = win.id;
  controlled.clear();
  for (const tab of win.tabs ?? []) {
    if (tab.id !== undefined) controlled.add(tab.id);
  }
  await saveSettings();
  notifyUi();
  return {
    workspace: {
      windowId: win.id,
      tabId: win.tabs?.[0]?.id ?? null,
      url: win.tabs?.[0]?.url ?? url,
      controlled: [...controlled],
    },
  };
}

async function bindWorkspace(win) {
  if (!win?.id) throw new EyeError(ERROR_CODES.BAD_PARAMS, '没有可绑定的窗口');
  if (win.type && win.type !== 'normal') {
    throw new EyeError(ERROR_CODES.BAD_PARAMS, '只能绑定普通浏览器窗口，不能绑定扩展弹窗');
  }
  settings.workspaceWindowId = win.id;
  controlled.clear();
  const active = await chrome.tabs.query({ windowId: win.id, active: true });
  for (const tab of active) {
    if (Number.isInteger(tab.id) && !isRestrictedUrl(tab.url)) controlled.add(tab.id);
  }
  await saveSettings();
  notifyUi();
  return {
    workspace: {
      windowId: win.id,
      tabId: active[0]?.id ?? null,
      url: active[0]?.url ?? '',
      controlled: [...controlled],
    },
  };
}

async function listTabs() {
  const windowId = await getWorkspaceWindowId();
  const tabs = await chrome.tabs.query({ windowId });
  const known = new Set(tabs.map((tab) => tab.id));
  const extras = [];
  for (const id of controlled) {
    if (known.has(id)) continue;
    try {
      const tab = await chrome.tabs.get(id);
      extras.push(tab);
    } catch {
      controlled.delete(id);
    }
  }
  return {
    workspace: { windowId, controlled: [...controlled] },
    tabs: [...tabs, ...extras].map((tab) => ({
      tabId: tab.id,
      windowId: tab.windowId,
      active: Boolean(tab.active),
      controlled: controlled.has(tab.id),
      outsideWorkspace: tab.windowId !== windowId,
      title: tab.title ?? '',
      url: tab.url ?? '',
    })),
  };
}

async function focusTab(tab) {
  await chrome.windows.update(tab.windowId, { focused: true });
  await chrome.tabs.update(tab.id, { active: true });
  await sleep(120);
}

async function activateForCapture(tab) {
  const url = tab.url ?? '';
  if (isRestrictedUrl(url)) {
    throw new EyeError(ERROR_CODES.RESTRICTED_PAGE, '这个页面不能截图/操作', '换一个普通 http/https 页面');
  }
  await focusTab(tab);
}

function safeHttpUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(String(value));
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Content script bridge

async function ensureContentScript(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['src/content/content-script.js'],
    });
  } catch (error) {
    const message = String(error?.message ?? error);
    if (isRestrictedUrl(message) || /cannot access|chrome:\/\//i.test(message)) {
      throw new EyeError(ERROR_CODES.RESTRICTED_PAGE, '这个页面不允许注入脚本');
    }
    throw new EyeError(ERROR_CODES.INTERNAL, `注入脚本失败：${message}`);
  }
}

async function sendToTab(tabId, payload, options = {}) {
  const message = { type: 'sighthand', ...payload };
  // all_frames:true 时，不指定 frameId 会把消息发给所有 frame；默认必须钉在顶层。
  const sendOptions = { frameId: Number.isInteger(options.frameId) ? options.frameId : 0 };
  try {
    const response = await chrome.tabs.sendMessage(tabId, message, sendOptions);
    if (!response) throw new Error('empty response');
    if (response.ok === false) {
      const error = response.error ?? {};
      throw new EyeError(
        String(error.code ?? ERROR_CODES.INTERNAL),
        String(error.message ?? '页面脚本返回错误'),
        String(error.hint ?? ''),
      );
    }
    return response.data ?? response;
  } catch (error) {
    if (error instanceof EyeError) throw error;
    await ensureContentScript(tabId);
    await sleep(80);
    try {
      const response = await chrome.tabs.sendMessage(tabId, message, sendOptions);
      if (!response) throw new Error('empty response');
      if (response.ok === false) {
        const info = response.error ?? {};
        throw new EyeError(
          String(info.code ?? ERROR_CODES.INTERNAL),
          String(info.message ?? '页面脚本返回错误'),
          String(info.hint ?? ''),
        );
      }
      return response.data ?? response;
    } catch (second) {
      throw second instanceof EyeError
        ? second
        : new EyeError(ERROR_CODES.INTERNAL, `页面脚本不可用：${second.message ?? second}`);
    }
  }
}

async function takeViewportShot(tab, { annotate = 'auto' } = {}) {
  await activateForCapture(tab);
  const snapshot = await sendToTab(tab.id, { command: 'snapshot' });
  let annotation = null;
  try {
    if (annotate !== 'none') {
      annotation = await sendToTab(tab.id, {
        command: 'annotate',
        annotate,
        coordinateSpace: 'viewport',
        refs: snapshot.refs ?? [],
        scroll: snapshot.scroll,
        viewport: snapshot.viewport,
      }).catch(() => null);
      // 等浏览器把 overlay 真正绘到当前帧，否则 captureVisibleTab 可能拿到旧帧。
      if (annotation?.annotated) await sleep(80);
    }
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    const image = await imageSize(dataUrl);
    const meta = {
      tabId: tab.id,
      url: tab.url ?? '',
      title: tab.title ?? '',
      capture: 'viewport',
      expand: 'none',
      coordinateSpace: 'viewport',
      cssViewport: snapshot.viewport,
      document: snapshot.document,
      image,
      dpr: snapshot.dpr,
      scroll: snapshot.scroll,
      marks: snapshot.refs?.length ?? 0,
      refs: snapshot.refs ?? [],
      scrollables: snapshot.scrollables ?? [],
      media: snapshot.media ?? [],
      layout: snapshot.layout,
      annotated: annotation ?? undefined,
      capturedAt: new Date().toISOString(),
    };
    lastShot = { tabId: tab.id, dataUrl, meta, at: Date.now() };
    notifyUi();
    return { tabId: tab.id, dataUrl, meta };
  } finally {
    if (annotation?.annotated) {
      await sendToTab(tab.id, { command: 'clearAnnotations' }).catch(() => {});
    }
  }
}

async function imageSize(dataUrl) {
  try {
    // Do not fetch(dataUrl): extension CSP connect-src blocks data: URLs.
    // Decode the base64 payload locally and let createImageBitmap parse the blob.
    const [header, payload = ''] = String(dataUrl).split(',', 2);
    const mime = /^data:([^;]+)/.exec(header)?.[1] || 'image/png';
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const bitmap = await createImageBitmap(new Blob([bytes], { type: mime }));
    const size = { width: bitmap.width, height: bitmap.height };
    bitmap.close?.();
    return size;
  } catch {
    return { width: 0, height: 0 };
  }
}

async function waitForLoad(tabId, timeoutMs = 20_000) {
  const existing = await chrome.tabs.get(tabId);
  if (existing.status === 'complete') return;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new EyeError(ERROR_CODES.TIMEOUT, '页面加载超时'));
    }, timeoutMs);
    const listener = (changedTabId, info) => {
      if (changedTabId !== tabId || info.status !== 'complete') return;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function observe(tab) {
  await sleep(220);
  return takeViewportShot(tab);
}

// ---------------------------------------------------------------------------
// Commands

async function handleCommand(method, params) {
  switch (method) {
    case 'cmd.workspace':
      return handleWorkspace(params);
    case 'cmd.tab':
      return handleTab(params);
    case 'cmd.attach':
      return handleAttach(params);
    case 'cmd.detach':
      return handleDetach(params);
    case 'cmd.screenshot':
      return handleScreenshot(params);
    case 'cmd.snapshot':
      return handleSnapshot(params);
    case 'cmd.click':
      return handleClick(params);
    case 'cmd.frame':
      return handleFrameCommand(params);
    case 'cmd.steps':
      return handleSteps(params);
    case 'cmd.hover':
      return handleHover(params);
    case 'cmd.contextmenu':
      return handleContextMenu(params);
    case 'cmd.drag':
      return handleDrag(params);
    case 'cmd.type':
      return handleType(params);
    case 'cmd.press':
      return handlePress(params);
    case 'cmd.scroll':
      return handleScroll(params);
    case 'cmd.navigate':
      return handleNavigate(params);
    case 'cmd.media':
      return handleMedia(params);
    case 'cmd.dialog':
      throw new EyeError(ERROR_CODES.NEED_PRECISE_PERMISSION, 'JS 对话框处理需要精确模式（M3）');
    case 'cmd.wait':
      return { waited: true };
    case 'cmd.stop':
      controlled.clear();
      await saveSettings();
      notifyUi();
      return { stopped: true, controlledTabIds: [] };
    default:
      throw new EyeError(ERROR_CODES.UNKNOWN_METHOD, `未知命令：${method}`);
  }
}

async function handleWorkspace(params) {
  const action = String(params.action ?? 'list');
  if (action === 'create' || action === 'createWorkspace') return createWorkspace(params);
  if (action === 'list') {
    const windowId = await getWorkspaceWindowId();
    return { workspace: { windowId, controlled: [...controlled] } };
  }
  if (action === 'bind' || action === 'adopt') {
    throw new EyeError(ERROR_CODES.BAD_PARAMS, '绑定窗口必须由用户在侧边栏操作', 'AI 只能 createWorkspace');
  }
  throw new EyeError(ERROR_CODES.BAD_PARAMS, `未知 workspace action：${action}`);
}

async function handleTab(params) {
  const action = String(params.action ?? 'list');
  if (action === 'createWorkspace') return createWorkspace(params);
  if (action === 'list') return listTabs();
  if (action === 'open') {
    const windowId = await getWorkspaceWindowId();
    const url = safeHttpUrl(params.url) ?? 'about:blank';
    const tab = await chrome.tabs.create({ windowId, url, active: true });
    addControlled(tab.id);
    await waitForLoad(tab.id).catch(() => {});
    await saveSettings();
    notifyUi();
    return { tab: { tabId: tab.id, windowId, url: tab.url ?? url }, tabs: (await listTabs()).tabs };
  }
  if (action === 'attach') {
    const tab = await resolveTabForAttach(params.tabId);
    addControlled(tab.id);
    await saveSettings();
    notifyUi();
    return { tab: { tabId: tab.id, windowId: tab.windowId, url: tab.url ?? '' } };
  }
  if (action === 'focus') {
    const tab = await resolveTab(params);
    await focusTab(tab);
    return { tabId: tab.id, focused: true };
  }
  if (action === 'release') {
    const id = Number(params.tabId);
    controlled.delete(id);
    await saveSettings();
    notifyUi();
    return { released: id, controlled: [...controlled] };
  }
  if (action === 'releaseAll') {
    controlled.clear();
    await saveSettings();
    notifyUi();
    return { releasedAll: true, controlled: [] };
  }
  if (action === 'close') {
    const id = Number(params.tabId);
    if (!controlled.has(id)) {
      throw new EyeError(ERROR_CODES.TAB_NOT_CONTROLLED, `标签 ${id} 不在受控集合`);
    }
    await chrome.tabs.remove(id);
    controlled.delete(id);
    await saveSettings();
    notifyUi();
    return { closed: id, controlled: [...controlled] };
  }
  throw new EyeError(ERROR_CODES.BAD_PARAMS, `未知 tab action：${action}`);
}

async function resolveTabForAttach(tabId) {
  const id = Number(tabId);
  if (!Number.isInteger(id)) throw new EyeError(ERROR_CODES.BAD_PARAMS, 'tabId 不合法');
  const tab = await getTab(id);
  if (isRestrictedUrl(tab.url)) {
    throw new EyeError(ERROR_CODES.RESTRICTED_PAGE, '这个页面不能接管');
  }
  const windowId = await getWorkspaceWindowId();
  if (tab.windowId !== windowId) {
    const isRecordedPopup = recentNewWindows.some((entry) => entry.windowId === tab.windowId);
    if (!isRecordedPopup) {
      throw new EyeError(
        ERROR_CODES.TAB_OUTSIDE_WORKSPACE,
        '这个标签不在工作窗口，也不是本次由受控标签打开的新窗口',
        '只允许接管控件打开的弹窗；其他窗口请让用户先绑定或手动接管',
      );
    }
  }
  return tab;
}

async function handleAttach(params) {
  const tab = await resolveTabForAttach(params.tabId);
  addControlled(tab.id);
  await saveSettings();
  notifyUi();
  return { tab: { tabId: tab.id, windowId: tab.windowId, url: tab.url ?? '' } };
}

async function handleDetach(params) {
  const id = Number(params.tabId);
  controlled.delete(id);
  await saveSettings();
  notifyUi();
  return { released: id, controlled: [...controlled] };
}

async function handleScreenshot(params) {
  const tab = await resolveTab(params);
  const capture = params.capture === 'full' ? 'full' : 'viewport';
  const expand =
    params.expand === 'nested' || params.expand === 'all' || params.expand === 'page'
      ? params.expand
      : 'none';
  const chromeMode = params.chrome === 'frame' ? 'frame' : 'content';
  if (capture === 'viewport' && expand !== 'none') {
    throw new EyeError(ERROR_CODES.BAD_PARAMS, 'expand=nested/all/page 只能配合 capture=full');
  }
  if (capture === 'full') {
    let result;
    try {
      if (params.mode === 'dom' || (params.mode !== 'cdp' && !(await hasDebuggerPermission()))) {
        result = await takeDomFullShot(tab, {
          expand,
          chrome: chromeMode,
          annotate: params.annotate ?? 'auto',
        });
      } else {
        result = await takeFullShot(tab, {
          expand,
          chrome: chromeMode,
          composerSelector: composerSelectorFor(tab.url),
          annotate: params.annotate ?? 'auto',
        });
      }
    } catch (error) {
      // auto 下 CDP 被 DevTools 占用等情况降级到 DOM 分块；显式 cdp 和 PAGE_TOO_TALL 不降级。
      if (params.mode === 'cdp' || error?.code !== ERROR_CODES.NEED_PRECISE_PERMISSION) throw error;
      result = await takeDomFullShot(tab, {
        expand,
        chrome: chromeMode,
        annotate: params.annotate ?? 'auto',
      });
    }
    lastCoordinateSpace.set(tab.id, result.meta?.coordinateSpace ?? 'document');
    lastShot = {
      tabId: tab.id,
      dataUrl: result.dataUrl,
      dataUrls: result.dataUrls,
      meta: result.meta,
      at: Date.now(),
    };
    return result;
  }
  const result = await takeViewportShot(tab, { annotate: params.annotate ?? 'auto' });
  lastCoordinateSpace.set(tab.id, 'viewport');
  return result;
}

async function hasDebuggerPermission() {
  try {
    return await chrome.permissions.contains({ permissions: ['debugger'] });
  } catch {
    return false;
  }
}

async function withDebugger(tabId, fn) {
  if (!(await hasDebuggerPermission())) {
    throw new EyeError(
      ERROR_CODES.NEED_PRECISE_PERMISSION,
      '这个操作需要精确模式，但 debugger 未授权',
      '让用户在侧边栏点「授权精确模式」，或改用 capture:"viewport"/mode:"dom"',
    );
  }
  const target = { tabId };
  let attached = false;
  try {
    await chrome.debugger.attach(target, '1.3');
    attached = true;
    return await fn(target);
  } catch (error) {
    const message = String(error?.message ?? error);
    if (/another debugger|already attached/i.test(message)) {
      throw new EyeError(ERROR_CODES.NEED_PRECISE_PERMISSION, '该标签已被 DevTools 或其他调试器占用', '关闭 DevTools 后重试');
    }
    throw error;
  } finally {
    if (attached) await chrome.debugger.detach(target).catch(() => {});
  }
}

async function markComposerByAX(target) {
  try {
    await chrome.debugger.sendCommand(target, 'Accessibility.enable').catch(() => {});
    await chrome.debugger.sendCommand(target, 'DOM.enable').catch(() => {});
    const tree = await chrome.debugger.sendCommand(target, 'Accessibility.getFullAXTree');
    const nodes = Array.isArray(tree?.nodes) ? tree.nodes : [];
    const candidates = [];
    for (const node of nodes) {
      if (!node || node.ignored) continue;
      const role = node.role?.value;
      if (role !== 'textbox' && role !== 'searchbox') continue;
      const properties = new Map((node.properties ?? []).map((item) => [item.name, item.value?.value]));
      if (properties.get('editable') === false || properties.get('disabled') === true) continue;
      if (!node.backendDOMNodeId) continue;
      try {
        const model = await chrome.debugger.sendCommand(target, 'DOM.getBoxModel', {
          backendNodeId: node.backendDOMNodeId,
        });
        const quad = model?.model?.border;
        if (!Array.isArray(quad) || quad.length < 8) continue;
        const width = Math.max(quad[2] - quad[0], quad[4] - quad[6]);
        const height = Math.max(quad[5] - quad[1], quad[7] - quad[3]);
        if (width < 8 || height < 8) continue;
        candidates.push(node);
      } catch {
        /* 节点不可测框，跳过 */
      }
    }
    if (candidates.length !== 1) return { count: candidates.length, marked: false };
    const chosen = candidates[0];
    const resolved = await chrome.debugger.sendCommand(target, 'DOM.resolveNode', {
      backendNodeId: chosen.backendDOMNodeId,
    });
    const objectId = resolved?.object?.objectId;
    if (!objectId) return { count: 1, marked: false };
    await chrome.debugger.sendCommand(target, 'Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: 'function(){ this.setAttribute("data-sighthand-ax-composer", "1"); return true; }',
      returnByValue: true,
    });
    return { count: 1, marked: true };
  } catch (error) {
    return { count: null, marked: false, error: String(error?.message ?? error) };
  }
}

function imageSizeFromDataUrl(dataUrl) {
  try {
    const raw = atob(String(dataUrl).split(',')[1] ?? '');
    if (raw.slice(1, 4) !== 'PNG') return null;
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
    const view = new DataView(bytes.buffer);
    return { width: view.getUint32(16), height: view.getUint32(20) };
  } catch {
    return null;
  }
}

function detectBodyScrollClip(snapshot, meta) {
  if (meta.expand !== 'none') return null;
  const viewport = meta.cssViewport ?? {};
  const viewportWidth = Number(viewport.width) || 0;
  const viewportHeight = Number(viewport.height) || 0;
  const documentHeight = Number(snapshot?.document?.height) || 0;
  const captureHeight =
    (meta.tiles ?? []).reduce((sum, tile) => sum + (Number(tile.cssHeight) || 0), 0) ||
    (Number(meta.image?.height) || 0) / (Number(meta.dpr) || 1);
  if (!viewportWidth || !viewportHeight || !captureHeight) return null;
  // 用实际截图高度判断，而不是 detached 后的 document 高度：
  // debugger 信息条可能让视口比正常页面矮 56px，文档高度会大于截图高度。
  if (captureHeight > viewportHeight + 4) return null;

  const layout = snapshot?.layout ?? {};
  const bodyOverflow = String(layout.body?.overflow ?? '');
  const htmlOverflow = String(layout.html?.overflow ?? '');
  if (!/hidden|clip/i.test(bodyOverflow) && !/hidden|clip/i.test(htmlOverflow)) return null;

  const candidates = (snapshot?.scrollables ?? []).filter((item) => {
    const rect = item?.rect ?? {};
    const overflow = Number(item?.scrollHeight) - Number(item?.clientHeight);
    return (
      overflow >= Math.max(32, viewportHeight * 0.08) &&
      Number(rect.width) >= viewportWidth * 0.3 &&
      Number(rect.height) >= viewportHeight * 0.3
    );
  });
  if (!candidates.length) return null;
  const primary = candidates.sort(
    (left, right) =>
      Number(right.scrollHeight) - Number(right.clientHeight) -
      (Number(left.scrollHeight) - Number(left.clientHeight)),
  )[0];

  return {
    code: 'FULL_CAPTURE_MAY_CLIP_BODY_SCROLL',
    message: `整页只截到 ${Math.round(captureHeight)}px（文档 ${Math.round(documentHeight)}px），但 ${
      primary.ref ?? '内部容器'
    } 还有 ${Math.round(
      Number(primary.scrollHeight) - Number(primary.clientHeight),
    )}px 未显示，当前图片只包含文档层。`,
    hint: '要截内部内容，请改用 capture:"full", expand:"nested" 或 expand:"page"；不自动切换模式。',
    scroller: {
      ref: primary.ref ?? null,
      tag: primary.tag ?? null,
      scrollTop: Number(primary.scrollTop) || 0,
      scrollHeight: Number(primary.scrollHeight) || 0,
      clientHeight: Number(primary.clientHeight) || 0,
      nested: Boolean(primary.nested),
    },
    bodyOverflow,
    htmlOverflow,
    documentHeight,
    viewportHeight,
  };
}

function decodeDataUrl(dataUrl) {
  const [header, payload = ''] = String(dataUrl).split(',', 2);
  const mime = /^data:([^;]+)/.exec(header)?.[1] || 'image/png';
  const binary = atob(payload);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('blob 读取失败'));
    reader.readAsDataURL(blob);
  });
}

async function bitmapFromDataUrl(dataUrl) {
  return createImageBitmap(decodeDataUrl(dataUrl));
}

// DOM 分块整页：CDP 不可用时的降级路径。
// 先隐藏/固定页面 UI，再逐屏 captureVisibleTab，最后按 8000 图片像素切片。
async function hideFixedForStitch(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      // 用样式表而不是行内样式：页面的滚动脚本可能重写 style.display，
      // 行内 !important 也会被它覆盖；样式表里的 !important 更稳。
      const STYLE_ID = 'sighthand-stitch-style';
      let styleElement = document.getElementById(STYLE_ID);
      if (!styleElement) {
        styleElement = document.createElement('style');
        styleElement.id = STYLE_ID;
        styleElement.textContent =
          '[data-sighthand-stitch-hidden]{display:none!important;visibility:hidden!important}';
        (document.head || document.documentElement).appendChild(styleElement);
      }
      const hidden = [];
      for (const element of document.querySelectorAll('*')) {
        if (!(element instanceof HTMLElement)) continue;
        if (element === document.documentElement || element === document.body) continue;
        if (element.id === 'sighthand-annotation-root' || element.id === STYLE_ID) continue;
        const style = getComputedStyle(element);
        if (style.position !== 'fixed' && style.position !== 'sticky') continue;
        if (element.hasAttribute('data-sighthand-stitch-hidden')) continue;
        element.setAttribute('data-sighthand-stitch-hidden', '1');
        hidden.push(element.tagName.toLowerCase());
        if (hidden.length >= 200) break;
      }
      return hidden.length;
    },
  });
  return Number(results?.[0]?.result) || 0;
}

async function restoreFixedForStitch(tabId) {
  await chrome.scripting
    .executeScript({
      target: { tabId },
      func: () => {
        document.getElementById('sighthand-stitch-style')?.remove();
        for (const element of document.querySelectorAll('[data-sighthand-stitch-hidden]')) {
          element.removeAttribute('data-sighthand-stitch-hidden');
        }
      },
    })
    .catch(() => {});
}

async function takeDomFullShot(tab, { expand, chrome: chromeMode = 'content', annotate = 'auto' }) {
  await activateForCapture(tab);
  let expansion = null;
  let fixed = null;
  let stitchHidden = 0;
  let stitchError = '';
  let annotation = null;
  let annotationSnapshot = null;
  let originalScroll = { x: 0, y: 0 };
  try {
    originalScroll = await sendToTab(tab.id, { command: 'pageMetrics' })
      .then(() => sendToTab(tab.id, { command: 'snapshot' }))
      .then((snap) => ({
        x: Number(snap.scroll?.x) || 0,
        y: Number(snap.scroll?.y) || 0,
      }))
      .catch(() => ({ x: 0, y: 0 }));
    if (expand === 'nested' || expand === 'all' || expand === 'page') {
      expansion = await sendToTab(tab.id, { command: 'expandNested', scope: expand });
    }
    fixed = await sendToTab(tab.id, {
      command: 'prepareFullCapture',
      chrome: chromeMode,
      composerSelector: '',
      stitch: true,
    }).catch(() => null);
    if (fixed?.count) await sleep(80);

    annotationSnapshot = await sendToTab(tab.id, { command: 'snapshot' });
    const viewport = annotationSnapshot.viewport ?? {
      width: Number(annotationSnapshot.document?.width) || 1,
      height: 1,
    };
    const documentSize = annotationSnapshot.document ?? {};
    const docHeight = Math.max(Number(documentSize.height) || 0, viewport.height || 0);
    if (docHeight > DOM_FULL_MAX_HEIGHT) {
      throw new EyeError(
        ERROR_CODES.PAGE_TOO_TALL,
        `DOM 整页高度 ${Math.round(docHeight)}px 超过降级上限 ${DOM_FULL_MAX_HEIGHT}px`,
        '改用 capture:"viewport" 分段滚动，或先授权精确模式走 CDP 整页',
      );
    }
    if (annotate !== 'none') {
      annotation = await sendToTab(tab.id, {
        command: 'annotate',
        annotate,
        coordinateSpace: 'document',
        refs: annotationSnapshot.refs ?? [],
        scroll: annotationSnapshot.scroll,
        viewport,
      }).catch(() => null);
      if (annotation?.annotated) await sleep(80);
    }

    const tiles = [];
    const tileCanvases = [];
    let width = 1;
    const dpr = Math.max(1, Number(annotationSnapshot.dpr) || 1);
    const totalImageHeight = Math.max(1, Math.round(docHeight * dpr));
    const tileCount = Math.ceil(totalImageHeight / FULL_TILE_IMAGE_PX);
    for (let index = 0; index < tileCount; index += 1) {
      const start = index * FULL_TILE_IMAGE_PX;
      const height = Math.min(FULL_TILE_IMAGE_PX, totalImageHeight - start);
      tileCanvases.push(new OffscreenCanvas(1, height));
    }

    let y = 0;
    let lastScrollY = -1;
    while (y < docHeight) {
      const position = await sendToTab(tab.id, { command: 'scrollTo', x: 0, y });
      const actualY = Math.max(0, Number(position.scroll?.y) || 0);
      // 先让 scroll 事件跑完：顶栏可能是在滚动后才变成 fixed/sticky 的。
      await sleep(120);
      // 用 scripting.executeScript 而不是内容脚本命令：扩展重载后旧标签里的
      // content script 可能还是旧版本，直接执行页面函数不依赖它。
      const hidden = await hideFixedForStitch(tab.id).catch((error) => {
        stitchError = String(error?.message ?? error);
        return 0;
      });
      stitchHidden = Math.max(stitchHidden, hidden);
      await sleep(60);
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
      const bitmap = await bitmapFromDataUrl(dataUrl);
      width = Math.max(width, bitmap.width);
      const destTop = Math.round(actualY * dpr);
      let consumed = 0;
      while (consumed < bitmap.height && destTop + consumed < totalImageHeight) {
        const absolute = destTop + consumed;
        const tileIndex = Math.floor(absolute / FULL_TILE_IMAGE_PX);
        const tileTop = tileIndex * FULL_TILE_IMAGE_PX;
        const within = absolute - tileTop;
        const canvas = tileCanvases[tileIndex];
        const height = Math.min(bitmap.height - consumed, canvas.height - within);
        if (height <= 0) break;
        if (canvas.width !== width) {
          const replacement = new OffscreenCanvas(width, canvas.height);
          replacement.getContext('2d').drawImage(canvas, 0, 0);
          tileCanvases[tileIndex] = replacement;
        }
        tileCanvases[tileIndex]
          .getContext('2d')
          .drawImage(bitmap, 0, consumed, bitmap.width, height, 0, within, bitmap.width, height);
        consumed += height;
      }
      bitmap.close?.();
      if (actualY === lastScrollY) break;
      lastScrollY = actualY;
      const next = actualY + Math.max(1, viewport.height);
      if (next >= docHeight - 1) break;
      y = next;
      // captureVisibleTab 有约 2 次/秒的配额，必须限速，否则会 quota exceeded。
      await sleep(550);
    }

    for (let index = 0; index < tileCanvases.length; index += 1) {
      const canvas = tileCanvases[index];
      const blob = await canvas.convertToBlob({ type: 'image/png' });
      const dataUrl = await blobToDataUrl(blob);
      const tileTop = index * FULL_TILE_IMAGE_PX;
      tiles.push({
        dataUrl,
        y: Math.round(tileTop / dpr),
        cssHeight: Math.round(canvas.height / dpr),
        image: { width: canvas.width, height: canvas.height },
      });
    }
    if (!tiles.length) throw new EyeError(ERROR_CODES.INTERNAL, 'DOM 整页截图没有生成图片');
    const meta = {
      tabId: tab.id,
      url: tab.url ?? '',
      title: tab.title ?? '',
      capture: 'full',
      expand: expansion ? (expand === 'all' || expand === 'page' ? expand : 'nested') : 'none',
      chrome: chromeMode,
      coordinateSpace: expansion ? 'expanded' : 'document',
      mode: 'dom-stitch',
      cssViewport: viewport,
      document: { width: annotationSnapshot.document?.width ?? width, height: docHeight },
      image: tiles[0].image,
      tiles: tiles.map((tile, index) => ({
        index,
        y: tile.y,
        cssHeight: tile.cssHeight,
        image: tile.image,
      })),
      dpr,
      scroll: { x: originalScroll.x, y: originalScroll.y },
      marks: annotationSnapshot.refs?.length ?? 0,
      refs: annotationSnapshot.refs ?? [],
      scrollables: annotationSnapshot.scrollables ?? [],
      media: annotationSnapshot.media ?? [],
      annotated: annotation ?? undefined,
      stitchHidden: stitchHidden || undefined,
      stitchError: stitchError || undefined,
      overlays: fixed?.overlays ?? [],
      capturedAt: new Date().toISOString(),
    };
    return { tabId: tab.id, dataUrl: tiles[0].dataUrl, dataUrls: tiles.map((tile) => tile.dataUrl), meta };
  } finally {
    await restoreFixedForStitch(tab.id);
    if (annotation?.annotated) {
      await sendToTab(tab.id, { command: 'clearAnnotations' }).catch(() => {});
    }
    if (fixed?.token) {
      await sendToTab(tab.id, { command: 'restoreFullCapture', token: fixed.token }).catch(() => {});
    }
    if (expansion?.token) {
      await sendToTab(tab.id, { command: 'restoreNested', token: expansion.token }).catch(() => {});
    }
    await sendToTab(tab.id, {
      command: 'scrollTo',
      x: originalScroll.x,
      y: originalScroll.y,
    }).catch(() => {});
  }
}

async function takeFullShot(tab, { expand, chrome: chromeMode = 'content', composerSelector = '', annotate = 'auto' }) {
  const result = await withDebugger(tab.id, async (target) => {
    let expansion = null;
    let fixed = null;
    let primed = null;
    let axMarked = false;
    let annotation = null;
    let annotationSnapshot = null;
    let effectiveComposerSelector = composerSelector;
    try {
      let width = 0;
      let height = 0;
      if (chromeMode === 'frame' && !effectiveComposerSelector) {
        const inspected = await sendToTab(tab.id, { command: 'inspectComposers' }).catch(() => null);
        if (inspected?.count !== 1) {
          const ax = await markComposerByAX(target);
          if (ax.marked) {
            effectiveComposerSelector = '[data-sighthand-ax-composer="1"]';
            axMarked = true;
          }
        }
      }
      if (expand === 'nested' || expand === 'all' || expand === 'page') {
        expansion = await sendToTab(tab.id, { command: 'expandNested', scope: expand });
        width = Math.max(Number(expansion.documentWidth) || 0, 1);
        height = Math.max(Number(expansion.documentHeight) || 0, 1);
      }
      // 整页截图不会触发首屏以下的懒加载/入场动画；先逐步滚到底再回到原位。
      primed = await sendToTab(tab.id, { command: 'primePage' }).catch(() => null);
      // 截整页前把视口级 UI 分类：content 隐藏，frame 钉到文档边缘。
      fixed = await sendToTab(tab.id, {
        command: 'prepareFullCapture',
        chrome: chromeMode,
        composerSelector: effectiveComposerSelector,
      }).catch(() => null);
      if (fixed?.count) await sleep(80);
      if (annotate !== 'none') {
        annotationSnapshot = await sendToTab(tab.id, { command: 'snapshot' }).catch(() => null);
        if (annotationSnapshot) {
          annotation = await sendToTab(tab.id, {
            command: 'annotate',
            annotate,
            coordinateSpace: 'document',
            refs: annotationSnapshot.refs ?? [],
            scroll: annotationSnapshot.scroll,
            viewport: annotationSnapshot.viewport,
          }).catch(() => null);
          if (annotation?.annotated) await sleep(80);
        }
      }
      const pageMetrics = await sendToTab(tab.id, { command: 'pageMetrics' }).catch(() => null);
      const dpr = Math.max(1, Number(pageMetrics?.dpr) || 1);
      const tileCssHeight = Math.max(1, Math.floor(FULL_TILE_IMAGE_PX / dpr));
      const metrics = await chrome.debugger.sendCommand(target, 'Page.getLayoutMetrics');
      const content = metrics?.cssContentSize ?? metrics?.contentSize ?? {};
      width = Math.max(width, Number(content.width) || 0, 1);
      height = Math.max(height, Number(content.height) || 0, 1);
      if (height > FULL_MAX_HEIGHT) {
        throw new EyeError(
          ERROR_CODES.PAGE_TOO_TALL,
          `整页高度 ${Math.round(height)}px 超过上限 ${FULL_MAX_HEIGHT}px`,
          '改用 capture:"viewport" 并分屏滚动，或先缩小页面',
        );
      }
      const totalWidth = Math.max(1, Math.round(width));
      const totalHeight = Math.max(1, Math.round(height));
      const tiles = [];
      for (let offset = 0; offset < totalHeight; offset += tileCssHeight) {
        const cssHeight = Math.min(tileCssHeight, totalHeight - offset);
        const shot = await chrome.debugger.sendCommand(target, 'Page.captureScreenshot', {
          format: 'png',
          fromSurface: true,
          captureBeyondViewport: true,
          clip: { x: 0, y: offset, width: totalWidth, height: cssHeight, scale: 1 },
        });
        const dataUrl = `data:image/png;base64,${shot.data}`;
        tiles.push({
          dataUrl,
          offset,
          cssHeight,
          image: imageSizeFromDataUrl(dataUrl),
        });
      }
      const primary = tiles[0];
      const shotDpr = primary?.image && totalWidth ? primary.image.width / totalWidth : 1;
      const layout = metrics?.cssLayoutViewport ?? metrics?.layoutViewport ?? {};
      const viewport = {
        width: Math.round(Number(layout.clientWidth) || totalWidth),
        height: Math.round(Number(layout.clientHeight) || 1),
      };
      return {
        tabId: tab.id,
        dataUrl: primary?.dataUrl,
        dataUrls: tiles.map((tile) => tile.dataUrl),
        meta: {
          url: tab.url ?? '',
          title: tab.title ?? '',
          capture: 'full',
          expand,
          chrome: chromeMode,
          coordinateSpace: expand === 'none' ? 'document' : 'expanded',
          overlays: fixed?.overlays ?? [],
          composer: fixed?.composer ?? null,
          primed: primed ?? undefined,
          expansion: expansion
            ? {
                scope: expand,
                expanded: expansion.expanded,
                documentWidth: expansion.documentWidth,
                documentHeight: expansion.documentHeight,
                warnings: expansion.warnings,
              }
            : undefined,
          cssViewport: viewport,
          image: primary?.image ?? undefined,
          tiles: tiles.map((tile, index) => ({
            index,
            y: tile.offset,
            cssHeight: tile.cssHeight,
            image: tile.image ?? undefined,
          })),
          dpr: shotDpr,
          scroll: { x: 0, y: 0 },
          marks: annotationSnapshot?.refs?.length ?? 0,
          refs: [],
          scrollables: [],
          media: [],
          annotated: annotation ?? undefined,
          maxFullHeight: FULL_MAX_HEIGHT,
        },
      };
    } finally {
      if (annotation?.annotated) {
        await sendToTab(tab.id, { command: 'clearAnnotations' }).catch(() => {});
      }
      if (fixed?.token) {
        await sendToTab(tab.id, { command: 'restoreFullCapture', token: fixed.token }).catch(() => {});
      }
      if (axMarked) {
        await sendToTab(tab.id, { command: 'clearComposerMarker' }).catch(() => {});
      }
      if (expansion?.token) {
        await sendToTab(tab.id, { command: 'restoreNested', token: expansion.token }).catch(() => {});
      }
    }
  });

  // 整页图由 CDP 截，但页面结构仍应由内容脚本返回，否则侧栏会出现「0 refs / 0 容器」。
  try {
    const snapshot = await sendToTab(tab.id, { command: 'snapshot' });
    const warning = detectBodyScrollClip(snapshot, result.meta);
    result.meta = {
      ...result.meta,
      refs: snapshot.refs ?? [],
      scrollables: snapshot.scrollables ?? [],
      media: snapshot.media ?? [],
      document: snapshot.document,
      warnings: warning ? [warning] : [],
    };
  } catch {
    /* 结构快照失败不影响图片 */
  }
  return result;
}

async function handleSnapshot(params) {
  const tab = await resolveTab(params);
  const snapshot = await sendToTab(tab.id, { command: 'snapshot' });
  return {
    tabId: tab.id,
    url: tab.url ?? '',
    title: tab.title ?? '',
    ...snapshot,
  };
}

async function handleClick(params) {
  const tab = await resolveTab(params);
  await activateForCapture(tab);
  const space = params.space ?? 'auto';
  const usesPoint = params.x !== undefined || params.y !== undefined;
  if (usesPoint && (space === 'expanded' || (space === 'auto' && lastCoordinateSpace.get(tab.id) === 'expanded'))) {
    throw new EyeError(
      ERROR_CODES.EXPANDED_COORDINATE_UNSUPPORTED,
      '当前最近一张截图是展开图，x/y 百分比不能直接点击',
      '改用 ref/text，或先 browser_scroll 到目标再截 viewport 图点击',
    );
  }
  lastActionAt = Date.now();
  lastClick = { tabId: tab.id, at: lastActionAt };
  recentNewTabs = [];
  recentNewWindows = [];
  let action;
  if (params.mode === 'cdp') {
    // 先用页面内脚本定位并校验遮挡，再让 CDP 产生 isTrusted 的鼠标事件。
    // CDP 的坐标是 viewport CSS px，正好对应 locate 返回的 point。
    const located = await sendToTab(tab.id, {
      command: 'locate',
      ref: params.ref,
      text: params.text,
      x: params.x,
      y: params.y,
      space: params.space ?? 'auto',
    });
    action = await withDebugger(tab.id, async (target) => {
      const { x, y } = located.point;
      await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x,
        y,
        button: 'none',
        buttons: 0,
      });
      await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      });
      await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      });
      return {
        clicked: {
          via: located.via,
          ref: located.ref,
          text: located.text,
          tag: located.tag,
          role: located.role,
          name: located.name,
          rect: located.rect,
          channel: 'cdp',
        },
        url: located.url,
        viewport: located.viewport,
        scroll: located.scroll,
      };
    });
  } else {
    try {
      action = await sendToTab(tab.id, {
        command: 'click',
        ref: params.ref,
        text: params.text,
        x: params.x,
        y: params.y,
        space: params.space ?? 'auto',
      });
    } catch (error) {
      if (!(error instanceof EyeError) || error.code !== 'OCCLUDED') throw error;
      // 默认 DOM 模式下的遮挡回退：目标本身仍可接收 DOM 事件，不能因为
      // 上方浮层而完全拒绝点击；CDP 模式不这样回退，避免可信事件点到浮层。
      action = await sendToTab(tab.id, {
        command: 'click',
        ref: params.ref,
        text: params.text,
        x: params.x,
        y: params.y,
        space: params.space ?? 'auto',
        allowOccluded: true,
      });
    }
  }
  await sleep(350);
  const newWindowId = recentNewWindows[0]?.windowId ?? null;
  if (params.observe === false) {
    return {
      ...action,
      tabId: tab.id,
      newTabs: recentNewTabs,
      newWindows: recentNewWindows,
      newWindowId,
    };
  }
  const shot = await observe(tab);
  return {
    ...action,
    tabId: tab.id,
    newTabs: recentNewTabs,
    newWindows: recentNewWindows,
    newWindowId,
    dataUrl: shot.dataUrl,
    meta: shot.meta,
  };
}

async function handleFrameCommand(params) {
  const tab = await resolveTab(params);
  const action = String(params.action ?? 'list');
  if (action === 'list') {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: () => ({ url: location.href, title: document.title, width: innerWidth, height: innerHeight }),
    });
    return {
      tabId: tab.id,
      frames: results
        .map((item) => ({
          frameId: item.frameId,
          ...(item.result ?? {}),
        }))
        .sort((a, b) => a.frameId - b.frameId),
    };
  }
  const frameId = Number(params.frameId);
  if (!Number.isInteger(frameId) || frameId === 0) {
    throw new EyeError(ERROR_CODES.BAD_PARAMS, 'frameId 必须是子 frame 的 id', '先用 browser_frame action:"list" 查看');
  }
  let payload;
  if (action === 'snapshot') payload = { command: 'snapshot' };
  else if (action === 'click') payload = { command: 'click', ref: params.ref, text: params.text, x: params.x, y: params.y };
  else if (action === 'hover') payload = { command: 'pointer', action: 'hover', ref: params.ref, text: params.text, x: params.x, y: params.y };
  else if (action === 'rightClick') payload = { command: 'pointer', action: 'contextmenu', ref: params.ref, text: params.text, x: params.x, y: params.y };
  else if (action === 'drag') payload = {
    command: 'pointer',
    action: 'drag',
    ref: params.ref,
    text: params.text,
    x: params.x,
    y: params.y,
    to: { ref: params.toRef, text: params.toText, x: params.toX, y: params.toY },
  };
  else if (action === 'scroll') payload = {
    command: 'scroll',
    direction: params.direction,
    to: params.to,
    containerRef: params.containerRef,
    ref: params.ref,
    amount: params.amount,
  };
  else if (action === 'type') payload = {
    command: 'type',
    ref: params.ref,
    text: params.text,
    value: String(params.value ?? ''),
    inputMode: params.inputMode ?? 'insertText',
    clear: Boolean(params.clear),
    submit: Boolean(params.submit),
  };
  else throw new EyeError(ERROR_CODES.BAD_PARAMS, `未知 frame action：${action}`);
  const result = await sendToTab(tab.id, payload, { frameId });
  if (params.observe === false) return { ...result, tabId: tab.id, frameId };
  const shot = await observe(tab);
  return { ...result, tabId: tab.id, frameId, dataUrl: shot.dataUrl, meta: shot.meta };
}

async function handleSteps(params) {
  const tab = await resolveTab(params);
  const steps = Array.isArray(params.steps) ? params.steps.slice(0, 40) : [];
  if (!steps.length) throw new EyeError(ERROR_CODES.BAD_PARAMS, 'steps 不能为空');
  const results = [];
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i] ?? {};
    const action = String(step.action ?? '');
    // runner 的 frame 步骤：外层 action 固定为 frame，内层操作用 frameAction，
    // 不能把外层 action 直接当作 frame 内动作。
    const frameAction = action === 'frame' ? String(step.frameAction ?? 'snapshot') : null;
    const method =
      action === 'right_click' || action === 'rightClick'
        ? 'cmd.contextmenu'
        : action === 'frame'
          ? 'cmd.frame'
          : `cmd.${action}`;
    if (!['cmd.click', 'cmd.hover', 'cmd.contextmenu', 'cmd.drag', 'cmd.type', 'cmd.press', 'cmd.scroll', 'cmd.navigate', 'cmd.frame'].includes(method)) {
      // 未知动作直接报错，避免 runner 静默跳过。
      return { tabId: tab.id, completed: i, failedAt: i, error: `不支持的步骤 ${action}`, steps: results };
    }
    try {
      const payload = frameAction
        ? { ...step, action: frameAction, tabId: tab.id, observe: false }
        : { ...step, tabId: tab.id, observe: false };
      const result = await handleCommand(method, payload);
      results.push({ index: i, action, frameAction: frameAction ?? undefined, ok: true, result });
    } catch (error) {
      return {
        tabId: tab.id,
        completed: i,
        failedAt: i,
        error: error?.message ?? String(error),
        code: error?.code,
        steps: results,
      };
    }
  }
  const shot = await observe(tab);
  return { tabId: tab.id, completed: steps.length, steps: results, dataUrl: shot.dataUrl, meta: shot.meta };
}

async function handleHover(params) {
  const tab = await resolveTab(params);
  await activateForCapture(tab);
  let action;
  if (params.mode === 'cdp') {
    const located = await sendToTab(tab.id, {
      command: 'locate',
      ref: params.ref,
      text: params.text,
      x: params.x,
      y: params.y,
      space: params.space ?? 'auto',
    });
    action = await withDebugger(tab.id, async (target) => {
      const { x, y } = located.point;
      await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x,
        y,
        button: 'none',
        buttons: 0,
      });
      await sleep(120);
      return {
        hovered: {
          via: located.via,
          ref: located.ref,
          text: located.text,
          tag: located.tag,
          role: located.role,
          name: located.name,
          rect: located.rect,
          channel: 'cdp',
        },
        url: located.url,
        viewport: located.viewport,
        scroll: located.scroll,
      };
    });
  } else {
    action = await sendToTab(tab.id, {
      command: 'pointer',
      action: 'hover',
      ref: params.ref,
      text: params.text,
      x: params.x,
      y: params.y,
    });
  }
  if (params.observe === false) return { ...action, tabId: tab.id };
  const shot = await observe(tab);
  return { ...action, tabId: tab.id, dataUrl: shot.dataUrl, meta: shot.meta };
}

async function handleContextMenu(params) {
  const tab = await resolveTab(params);
  await activateForCapture(tab);
  let action;
  if (params.mode === 'cdp') {
    const located = await sendToTab(tab.id, {
      command: 'locate',
      ref: params.ref,
      text: params.text,
      x: params.x,
      y: params.y,
      space: params.space ?? 'auto',
    });
    action = await withDebugger(tab.id, async (target) => {
      const { x, y } = located.point;
      await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x,
        y,
        button: 'none',
        buttons: 0,
      });
      await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button: 'right',
        buttons: 2,
        clickCount: 1,
      });
      await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: 'right',
        buttons: 0,
        clickCount: 1,
      });
      await sleep(120);
      return {
        rightClicked: {
          via: located.via,
          ref: located.ref,
          text: located.text,
          tag: located.tag,
          role: located.role,
          name: located.name,
          rect: located.rect,
          channel: 'cdp',
          nativeMenu: true,
        },
        url: located.url,
        viewport: located.viewport,
        scroll: located.scroll,
      };
    });
  } else {
    action = await sendToTab(tab.id, {
      command: 'pointer',
      action: 'contextmenu',
      ref: params.ref,
      text: params.text,
      x: params.x,
      y: params.y,
    });
  }
  if (params.observe === false) return { ...action, tabId: tab.id };
  const shot = await observe(tab);
  return { ...action, tabId: tab.id, dataUrl: shot.dataUrl, meta: shot.meta };
}

async function handleDrag(params) {
  const tab = await resolveTab(params);
  await activateForCapture(tab);
  const targetParams = {
    ref: params.toRef,
    text: params.toText,
    x: params.toX,
    y: params.toY,
  };
  let action;
  if (params.mode !== 'dom') {
    try {
      const from = await sendToTab(tab.id, {
        command: 'locate',
        ref: params.ref,
        text: params.text,
        x: params.x,
        y: params.y,
        space: params.space ?? 'auto',
      });
      const to = await sendToTab(tab.id, {
        command: 'locate',
        ...targetParams,
        space: params.space ?? 'auto',
      });
      action = await withDebugger(tab.id, async (target) => {
        const start = from.point;
        const end = to.point;
        const steps = Math.max(4, Math.min(20, Number(params.steps) || 10));
        await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: start.x,
          y: start.y,
          button: 'none',
          buttons: 0,
        });
        await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: start.x,
          y: start.y,
          button: 'left',
          buttons: 1,
          clickCount: 1,
        });
        for (let i = 1; i <= steps; i += 1) {
          const ratio = i / steps;
          await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: start.x + (end.x - start.x) * ratio,
            y: start.y + (end.y - start.y) * ratio,
            button: 'left',
            buttons: 1,
          });
          await sleep(12);
        }
        await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: end.x,
          y: end.y,
          button: 'left',
          buttons: 0,
          clickCount: 1,
        });
        await sleep(120);
        return {
          dragged: {
            from: {
              via: from.via,
              ref: from.ref,
              text: from.text,
              tag: from.tag,
              name: from.name,
              rect: from.rect,
              channel: 'cdp',
            },
            to: {
              via: to.via,
              ref: to.ref,
              text: to.text,
              tag: to.tag,
              name: to.name,
              rect: to.rect,
              channel: 'cdp',
            },
          },
          url: from.url,
          viewport: from.viewport,
          scroll: from.scroll,
        };
      });
    } catch (error) {
      if (params.mode === 'cdp' || !(error instanceof EyeError) || error.code !== 'NEED_PRECISE_PERMISSION') {
        throw error;
      }
      action = await sendToTab(tab.id, {
        command: 'pointer',
        action: 'drag',
        ref: params.ref,
        text: params.text,
        x: params.x,
        y: params.y,
        to: targetParams,
      });
    }
  } else {
    action = await sendToTab(tab.id, {
      command: 'pointer',
      action: 'drag',
      ref: params.ref,
      text: params.text,
      x: params.x,
      y: params.y,
      to: targetParams,
    });
  }
  if (params.observe === false) return { ...action, tabId: tab.id };
  const shot = await observe(tab);
  return { ...action, tabId: tab.id, dataUrl: shot.dataUrl, meta: shot.meta };
}

async function typeInFrame(tab, params, located) {
  const scan = await chrome.scripting.executeScript({
    target: { tabId: tab.id, allFrames: true },
    func: () => {
      const visible = (element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return (
          rect.width >= 24 &&
          rect.height >= 8 &&
          style.display !== 'none' &&
          style.visibility !== 'hidden' &&
          style.opacity !== '0'
        );
      };
      const rich = [...document.querySelectorAll('[contenteditable="true"], [contenteditable=""]')].filter(visible);
      if (rich.length) return { kind: 'rich', count: rich.length };
      const fields = [...document.querySelectorAll('textarea, input:not([type="hidden"])')].filter(visible);
      return { kind: 'field', count: fields.length };
    },
  });
  const frames = scan.filter((item) => item.frameId !== 0 && Number(item.result?.count) > 0);
  if (frames.length === 0) {
    throw new EyeError(
      'FRAME_TARGET_NOT_FOUND',
      '这个 iframe 里没有找到可编辑控件',
      '先在 iframe 内点一下，或改用源码模式/主文档编辑框',
    );
  }
  const kind = frames[0].result.kind;
  const total = frames.reduce((sum, item) => sum + Number(item.result.count || 0), 0);
  if (frames.length > 1 || total !== 1) {
    throw new EyeError(
      'FRAME_TARGET_AMBIGUOUS',
      `iframe 内有 ${total} 个可编辑控件，无法确定输入目标`,
      '先点进具体编辑区再输入，或改用源码模式',
    );
  }
  const frameId = frames[0].frameId;
  const value = String(params.value ?? '');
  const execution = await chrome.scripting.executeScript({
    target: { tabId: tab.id, frameIds: [frameId] },
    func: (text, clear, kindName) => {
      const visible = (element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return (
          rect.width >= 24 &&
          rect.height >= 8 &&
          style.display !== 'none' &&
          style.visibility !== 'hidden' &&
          style.opacity !== '0'
        );
      };
      const pick = kindName === 'rich'
        ? [...document.querySelectorAll('[contenteditable="true"], [contenteditable=""]')].filter(visible)[0]
        : [...document.querySelectorAll('textarea, input:not([type="hidden"])')].filter(visible)[0];
      if (!pick) return { ok: false, reason: 'missing' };
      pick.focus();
      if (pick.isContentEditable) {
        const selection = getSelection();
        const range = document.createRange();
        range.selectNodeContents(pick);
        if (!clear) range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
        if (clear) document.execCommand('delete');
        const inserted = document.execCommand('insertText', false, text);
        if (!inserted) pick.textContent = (clear ? '' : pick.textContent) + text;
        pick.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      } else {
        const proto = pick instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        setter?.call(pick, clear ? text : pick.value + text);
        pick.dispatchEvent(new Event('input', { bubbles: true }));
        pick.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return {
        ok: true,
        tag: pick.tagName.toLowerCase(),
        valueLength: pick.isContentEditable ? (pick.textContent ?? '').length : String(pick.value ?? '').length,
      };
    },
    args: [value, Boolean(params.clear), kind],
  }).catch((error) => {
    throw new EyeError(
      'FRAME_TYPE_FAILED',
      `iframe 输入失败：${error?.message ?? error}`,
      '先点进 iframe 再输入，或改用源码模式',
    );
  });
  const result = execution[0]?.result;
  if (!result?.ok) {
    throw new EyeError('FRAME_TYPE_FAILED', 'iframe 内没有可写入的编辑控件', '先点进 iframe 再输入');
  }
  const metrics = await sendToTab(tab.id, { command: 'pageMetrics' }).catch(() => null);
  return {
    typed: {
      via: 'iframe',
      ref: located.ref,
      text: located.text,
      tag: 'iframe',
      valueLength: value.length,
      sensitive: false,
      submit: Boolean(params.submit),
      channel: 'frame-dom',
      inputMode: 'insertText',
      frameId,
      occluded: Boolean(located.occluded),
    },
    url: located.url,
    viewport: metrics?.viewport ?? located.viewport,
    scroll: metrics?.scroll ?? located.scroll,
  };
}

async function typeWithCdp(tab, params, located) {
  return withDebugger(tab.id, async (target) => {
    const { x, y } = located.point;
    // focus 回退：目标被浮层盖住时，content script 已用 DOM focus 拿到焦点，
    // 这里不能再点一次（会点到浮层），直接往当前焦点插入文本。
    if (!located.occluded) {
      await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x,
        y,
        button: 'none',
        buttons: 0,
      });
      await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      });
      await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      });
    }
    if (params.clear) {
      await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
        type: 'keyDown',
        modifiers: 2,
        key: 'a',
        code: 'KeyA',
        windowsVirtualKeyCode: 65,
        nativeVirtualKeyCode: 65,
      });
      await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
        type: 'keyUp',
        modifiers: 2,
        key: 'a',
        code: 'KeyA',
        windowsVirtualKeyCode: 65,
        nativeVirtualKeyCode: 65,
      });
      await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
        nativeVirtualKeyCode: 8,
      });
      await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
        nativeVirtualKeyCode: 8,
      });
    }
    const value = String(params.value ?? '');
    let channel = params.inputMode === 'keystroke' ? 'keystroke' : 'insertText';
    if (channel === 'keystroke' && !/^[\x20-\x7e]*$/.test(value)) channel = 'insertText';
    if (channel === 'keystroke') {
      for (const ch of value) {
        const code = ch.charCodeAt(0);
        await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
          type: 'keyDown',
          text: ch,
          unmodifiedText: ch,
          key: ch,
          windowsVirtualKeyCode: code,
          nativeVirtualKeyCode: code,
        });
        await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: ch,
          windowsVirtualKeyCode: code,
          nativeVirtualKeyCode: code,
        });
      }
    } else if (value) {
      await chrome.debugger.sendCommand(target, 'Input.insertText', { text: value });
    }
    await sleep(80);
    const check = await sendToTab(tab.id, {
      command: 'readValue',
      ref: params.ref,
      text: params.text,
    });
    const actual = String(check.value ?? '');
    const actualLength = Number(check.length ?? actual.length);
    const applied = check.sensitive
      ? actualLength >= value.length
      : actual === value || actual.includes(value);
    if (!params.clear && !applied) {
      throw new EyeError(
        'TYPE_FAILED',
        'CDP 输入没有生效，目标可能是只读控件或富文本编辑器',
        '改用 mode:"dom"，或先 browser_click 聚焦再 browser_press 逐键输入',
      );
    }
    if (params.submit) {
      await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      });
      await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      });
    }
    return {
      typed: {
        via: located.via,
        ref: located.ref,
        text: located.text,
        valueLength: value.length,
        sensitive: Boolean(check.sensitive),
        submit: Boolean(params.submit),
        channel: 'cdp',
        inputMode: channel,
        occluded: Boolean(located.occluded),
      },
      url: located.url,
      viewport: located.viewport,
      scroll: located.scroll,
    };
  });
}

async function handleType(params) {
  const tab = await resolveTab(params);
  await activateForCapture(tab);
  let action;
  if (params.mode === 'cdp') {
    const located = await sendToTab(tab.id, {
      command: 'locate',
      ref: params.ref,
      text: params.text,
      x: params.x,
      y: params.y,
      space: params.space ?? 'auto',
      allowOccludedFocus: true,
    });
    if (located.tag === 'iframe') {
      action = await typeInFrame(tab, params, located);
    } else {
      action = await typeWithCdp(tab, params, located);
    }
  } else {
    action = await sendToTab(tab.id, {
      command: 'type',
      ref: params.ref,
      text: params.text,
      value: String(params.value ?? ''),
      inputMode: params.inputMode ?? 'insertText',
      clear: Boolean(params.clear),
      submit: Boolean(params.submit),
    });
  }
  if (params.observe === false) return { ...action, tabId: tab.id };
  const shot = await observe(tab);
  return { ...action, tabId: tab.id, dataUrl: shot.dataUrl, meta: shot.meta };
}

const CDP_KEYS = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
  Space: { code: 'Space', key: ' ', keyCode: 32, text: ' ' },
};

function keyDescriptor(raw) {
  const parts = String(raw).split('+').map((part) => part.trim()).filter(Boolean);
  let modifiers = 0;
  for (const part of parts.slice(0, -1)) {
    const lower = part.toLowerCase();
    if (lower === 'ctrl' || lower === 'control') modifiers |= 2;
    else if (lower === 'alt') modifiers |= 1;
    else if (lower === 'shift') modifiers |= 8;
    else if (lower === 'meta' || lower === 'win' || lower === 'command' || lower === 'cmd') modifiers |= 4;
  }
  const main = parts.at(-1) ?? '';
  const named = CDP_KEYS[main] ?? CDP_KEYS[main.charAt(0).toUpperCase() + main.slice(1)];
  if (named) return { ...named, key: named.key ?? main, modifiers };
  if (/^[a-zA-Z]$/.test(main)) {
    const upper = main.toUpperCase();
    return {
      key: modifiers & 8 ? upper : main.toLowerCase(),
      code: `Key${upper}`,
      keyCode: upper.charCodeAt(0),
      text: modifiers & (2 | 1 | 4) ? undefined : modifiers & 8 ? upper : main.toLowerCase(),
      modifiers,
    };
  }
  if (/^[0-9]$/.test(main)) {
    return { key: main, code: `Digit${main}`, keyCode: main.charCodeAt(0), text: main, modifiers };
  }
  return { key: main, code: main, keyCode: 0, modifiers };
}

async function pressWithCdp(tab, key) {
  return withDebugger(tab.id, async (target) => {
    const desc = keyDescriptor(key);
    await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: desc.key,
      code: desc.code,
      text: desc.text,
      unmodifiedText: desc.text,
      windowsVirtualKeyCode: desc.keyCode,
      nativeVirtualKeyCode: desc.keyCode,
      modifiers: desc.modifiers,
    });
    await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: desc.key,
      code: desc.code,
      windowsVirtualKeyCode: desc.keyCode,
      nativeVirtualKeyCode: desc.keyCode,
      modifiers: desc.modifiers,
    });
    const current = await chrome.tabs.get(tab.id);
    return { pressed: { key, channel: 'cdp' }, url: current.url ?? '' };
  });
}

async function handlePress(params) {
  const tab = await resolveTab(params);
  await activateForCapture(tab);
  let action;
  if (params.mode === 'cdp') {
    action = await pressWithCdp(tab, params.key);
  } else {
    action = await sendToTab(tab.id, { command: 'press', key: params.key });
  }
  if (params.observe === false) return { ...action, tabId: tab.id };
  const shot = await observe(tab);
  return { ...action, tabId: tab.id, dataUrl: shot.dataUrl, meta: shot.meta };
}

async function handleScroll(params) {
  const tab = await resolveTab(params);
  await activateForCapture(tab);
  const action = await sendToTab(tab.id, {
    command: 'scroll',
    direction: params.direction,
    to: params.to,
    containerRef: params.containerRef,
    ref: params.ref,
    amount: params.amount,
  });
  if (params.observe === false) return { ...action, tabId: tab.id };
  const shot = await observe(tab);
  return { ...action, tabId: tab.id, dataUrl: shot.dataUrl, meta: shot.meta };
}

async function handleNavigate(params) {
  const tab = await resolveTab(params);
  if (params.url !== undefined) {
    const url = safeHttpUrl(params.url);
    if (!url) throw new EyeError(ERROR_CODES.BAD_PARAMS, '只允许 http/https 地址');
    await chrome.tabs.update(tab.id, { url });
    await waitForLoad(tab.id).catch(() => {});
  } else if (params.back) {
    await chrome.tabs.goBack(tab.id).catch(() => {});
    await waitForLoad(tab.id).catch(() => {});
  } else if (params.forward) {
    await chrome.tabs.goForward(tab.id).catch(() => {});
    await waitForLoad(tab.id).catch(() => {});
  } else if (params.reload) {
    await chrome.tabs.reload(tab.id);
    await waitForLoad(tab.id).catch(() => {});
  } else {
    throw new EyeError(ERROR_CODES.BAD_PARAMS, 'navigate 需要 url/back/forward/reload 之一');
  }
  const fresh = await chrome.tabs.get(tab.id);
  const shot = await observe(fresh);
  return { tabId: fresh.id, url: fresh.url ?? '', dataUrl: shot.dataUrl, meta: shot.meta };
}

async function handleMedia(params) {
  const tab = await resolveTab(params);
  const snapshot = await sendToTab(tab.id, { command: 'snapshot' });
  const media = snapshot.media ?? [];
  if (params.action === 'info') return { tabId: tab.id, media };
  if (params.action === 'url') {
    const item = media.find((entry) => entry.id === params.mediaId) ?? media[0];
    if (!item) throw new EyeError(ERROR_CODES.MEDIA_NO_SOURCE, '页面里没有找到媒体');
    return { tabId: tab.id, media: item };
  }
  if (params.action === 'controls') {
    const box = await sendToTab(tab.id, { command: 'mediaBox', mediaId: params.mediaId });
    const scan = async () =>
      sendToTab(tab.id, { command: 'mediaControls', mediaId: params.mediaId });
    try {
      return await withDebugger(tab.id, async (target) => {
        const { x, y, width, height } = box.rect;
        const centerX = x + width / 2;
        const bottomY = y + Math.max(8, height - 24);
        // B 站等自定义播放器靠 hover 显示控制条；先移到画面中心，再移到底部。
        await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: centerX,
          y: y + height / 2,
          button: 'none',
          buttons: 0,
        });
        await sleep(120);
        await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: centerX,
          y: bottomY,
          button: 'none',
          buttons: 0,
        });
        await sleep(350);
        const result = await scan();
        return { tabId: tab.id, action: 'controls', hovered: true, ...result };
      });
    } catch (error) {
      if (error?.code !== ERROR_CODES.NEED_PRECISE_PERMISSION) throw error;
      const result = await scan();
      return { tabId: tab.id, action: 'controls', hovered: false, ...result };
    }
  }
  if (params.action === 'captions') {
    const item = media.find((entry) => entry.id === params.mediaId) ?? media[0];
    if (!item) throw new EyeError(ERROR_CODES.MEDIA_NO_SOURCE, '页面里没有找到媒体');
    if (item.protected) {
      throw new EyeError(
        ERROR_CODES.MEDIA_PROTECTED,
        '这个媒体受 DRM 保护，无法读取字幕',
        'DRM 媒体只支持查看 info，不支持取帧/字幕',
      );
    }
    const selector =
      typeof params.subtitleSelector === 'string' && params.subtitleSelector.trim()
        ? params.subtitleSelector.trim()
        : subtitleSelectorFor(tab.url);
    const captions = await sendToTab(tab.id, {
      command: 'mediaCaptions',
      mediaId: params.mediaId,
      selector,
    });
    if (!captions.tracks?.length && !captions.text && !selector) {
      throw new EyeError(
        ERROR_CODES.MEDIA_NO_SOURCE,
        '这个媒体没有原生字幕轨，也没有指定字幕层',
        '用 browser_media captions 的 subtitleSelector 指定页面里的字幕容器',
      );
    }
    return { tabId: tab.id, media: item, ...captions };
  }
  if (params.action === 'frame') {
    const item = media.find((entry) => entry.id === params.mediaId) ?? media[0];
    if (item?.protected) {
      throw new EyeError(
        ERROR_CODES.MEDIA_PROTECTED,
        '这个媒体受 DRM 保护，无法取帧',
        'DRM 媒体只支持查看 info，不支持取帧/字幕',
      );
    }
    const frame = await sendToTab(tab.id, {
      command: 'mediaFrame',
      mediaId: params.mediaId,
      at: params.at,
    });
    if (!frame?.pageRect) {
      throw new EyeError(ERROR_CODES.MEDIA_FRAME_FAILED, '页面没有返回视频区域');
    }
    return withDebugger(tab.id, async (target) => {
      const rect = frame.pageRect;
      const shot = await chrome.debugger.sendCommand(target, 'Page.captureScreenshot', {
        format: 'png',
        fromSurface: true,
        captureBeyondViewport: true,
        clip: {
          x: Math.max(0, Math.round(rect.x)),
          y: Math.max(0, Math.round(rect.y)),
          width: Math.max(1, Math.round(rect.width)),
          height: Math.max(1, Math.round(rect.height)),
          scale: 1,
        },
      });
      const dataUrl = `data:image/png;base64,${shot.data}`;
      return {
        tabId: tab.id,
        dataUrl,
        media: frame.media,
        meta: {
          capture: 'media-frame',
          frameAt: frame.media?.currentTime,
          rect: frame.rect,
          pageRect: frame.pageRect,
          scroll: frame.scroll,
          dpr: frame.dpr,
          image: imageSizeFromDataUrl(dataUrl),
        },
      };
    });
  }
  throw new EyeError(ERROR_CODES.MEDIA_FRAME_FAILED, `不支持的媒体动作：${params.action}`);
}

// ---------------------------------------------------------------------------
// Side panel API

async function uiAction(message) {
  switch (message.action) {
    case 'status':
      return status();
    case 'connect':
      await connect();
      return status();
    case 'reconnect': {
      // Keep trying for a few seconds: after a DSH restart the bridge may still
      // be binding its port when the user clicks. The side panel shows the
      // connecting state while this runs.
      await connect({ force: true, retryMs: 6000 });
      // connect() resolves when the socket opens; hello/pair.request is async.
      // Wait briefly so the returned status and the toast reflect the handshake.
      const deadline = Date.now() + 2500;
      while (!serverInfo.connected && !serverInfo.pairingRequired && Date.now() < deadline) {
        await sleep(100);
      }
      return status();
    }
    case 'pair':
      return pairWithCode(message.code);
    case 'disconnect':
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
      return status();
    case 'createWorkspace':
      return createWorkspace({ url: message.url });
    case 'bindCurrentWindow': {
      let win;
      if (message.windowId) {
        win = await chrome.windows.get(message.windowId);
      } else {
        win = await chrome.windows.getLastFocused({ populate: false, windowTypes: ['normal'] });
      }
      if (!win?.id || win.type !== 'normal') {
        throw new EyeError(ERROR_CODES.BAD_PARAMS, '没有可绑定的普通浏览器窗口');
      }
      return bindWorkspace(win);
    }
    case 'attachActive': {
      const windowId = await getWorkspaceWindowId();
      const [tab] = await chrome.tabs.query({ windowId, active: true });
      if (!tab?.id) throw new EyeError(ERROR_CODES.NO_CONTROLLED_TAB, '工作窗口没有活动标签');
      return handleAttach({ tabId: tab.id });
    }
    case 'list':
      return listTabs();
    case 'focusTab': {
      const tab = await resolveTab({ tabId: message.tabId });
      await focusTab(tab);
      return status();
    }
    case 'releaseTab': {
      const id = Number(message.tabId);
      controlled.delete(id);
      await saveSettings();
      notifyUi();
      return status();
    }
    case 'releaseAll':
      controlled.clear();
      await saveSettings();
      notifyUi();
      return status();
    case 'screenshot': {
      const tab = await resolveTab({ tabId: message.tabId });
      return handleScreenshot({
        tabId: tab.id,
        capture: message.capture,
        expand: message.expand,
        chrome: message.chrome,
      });
    }
    case 'lastShot':
      return lastShot;
    case 'pickComposer': {
      const tab = await resolveTab({ tabId: message.tabId });
      const picked = await sendToTab(tab.id, { command: 'pickComposer' });
      if (!picked?.selector || picked.cancelled) return picked;
      let origin = '';
      try {
        origin = new URL(tab.url).origin;
      } catch {
        throw new EyeError(ERROR_CODES.BAD_PARAMS, '当前标签没有可用于保存选择器的 origin');
      }
      settings.composerSelectors = { ...(settings.composerSelectors ?? {}), [origin]: picked.selector };
      await saveSettings();
      notifyUi();
      return { ...picked, origin };
    }
    case 'clearComposer': {
      const tab = await resolveTab({ tabId: message.tabId });
      let origin = '';
      try {
        origin = new URL(tab.url).origin;
      } catch {
        return { cleared: false };
      }
      const next = { ...(settings.composerSelectors ?? {}) };
      delete next[origin];
      settings.composerSelectors = next;
      await saveSettings();
      notifyUi();
      return { cleared: true, origin };
    }
    case 'subtitlePickerCycle': {
      const tab = await resolveTab({ tabId: message.tabId });
      return sendToTab(tab.id, { command: 'subtitlePickerCycle', delta: Number(message.delta) || 0 });
    }
    case 'subtitlePickerConfirm': {
      const tab = await resolveTab({ tabId: message.tabId });
      return sendToTab(tab.id, { command: 'subtitlePickerConfirm' });
    }
    case 'subtitlePickerCancel': {
      const tab = await resolveTab({ tabId: message.tabId });
      return sendToTab(tab.id, { command: 'subtitlePickerCancel' });
    }
    case 'pickSubtitle': {
      const tab = await resolveTab({ tabId: message.tabId });
      const picked = await sendToTab(tab.id, { command: 'pickSubtitle' });
      if (!picked?.selector || picked.cancelled) return picked;
      let origin = '';
      try {
        origin = new URL(tab.url).origin;
      } catch {
        throw new EyeError(ERROR_CODES.BAD_PARAMS, '当前标签没有可用于保存选择器的 origin');
      }
      settings.subtitleSelectors = {
        ...(settings.subtitleSelectors ?? {}),
        [origin]: picked.selector,
      };
      await saveSettings();
      notifyUi();
      return { ...picked, origin };
    }
    case 'clearSubtitle': {
      const tab = await resolveTab({ tabId: message.tabId });
      let origin = '';
      try {
        origin = new URL(tab.url).origin;
      } catch {
        return { cleared: false };
      }
      const next = { ...(settings.subtitleSelectors ?? {}) };
      delete next[origin];
      settings.subtitleSelectors = next;
      await saveSettings();
      notifyUi();
      return { cleared: true, origin };
    }
    case 'download': {
      if (!message.dataUrl || !/^data:image\//.test(message.dataUrl)) {
        throw new EyeError(ERROR_CODES.BAD_PARAMS, '没有可下载的图片');
      }
      const id = await chrome.downloads.download({
        url: message.dataUrl,
        filename: message.filename || `sighthand-${Date.now()}.png`,
        saveAs: true,
      });
      return { downloadId: id };
    }
    case 'setSettings': {
      if (message.cdpAuth === 'manual' || message.cdpAuth === 'auto') settings.cdpAuth = message.cdpAuth;
      if (message.defaultCapture === 'viewport' || message.defaultCapture === 'full') {
        settings.defaultCapture = message.defaultCapture;
      }
      if (message.defaultExpand === 'none' || message.defaultExpand === 'nested') {
        settings.defaultExpand = message.defaultExpand;
      }
      if (typeof message.webNavigation === 'boolean') settings.webNavigation = message.webNavigation;
      await saveSettings();
      notifyUi();
      return status();
    }
    default:
      throw new EyeError(ERROR_CODES.BAD_PARAMS, `未知 UI action：${message.action}`);
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== 'sighthand-ui') return false;
  uiAction(message)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((error) => {
      setError(error);
      sendResponse({
        ok: false,
        error: {
          code: error.code ?? ERROR_CODES.INTERNAL,
          message: error.message ?? String(error),
          hint: error.hint ?? '',
        },
      });
    });
  return true;
});

// ---------------------------------------------------------------------------
// Lifecycle

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  connect().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  connect().catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== 'sighthand-reconnect') return;
  connect().catch(() => {});
});

chrome.alarms.create('sighthand-reconnect', { periodInMinutes: 0.5 });

chrome.windows.onRemoved.addListener((windowId) => {
  if (windowId !== settings.workspaceWindowId) return;
  settings.workspaceWindowId = null;
  controlled.clear();
  saveSettings().catch(() => {});
  notifyUi();
});

async function recordNewWindow({ tabId, openerTabId, source, attributed = true, fromClick = false }) {
  if (!tabId || !openerTabId) return;
  if (!fromClick && !controlled.has(openerTabId)) return;
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return;
  }
  if (!tab?.windowId || tab.windowId === settings.workspaceWindowId) return;
  if (recentNewWindows.some((entry) => entry.windowId === tab.windowId)) return;
  recentNewWindows.push({
    windowId: tab.windowId,
    tabId,
    openerTabId: attributed ? openerTabId : null,
    source,
    attached: false,
    attributed,
    fromClick,
  });
}

async function recordNewTab({ tabId, openerTabId, source, url }) {
  if (!tabId || controlled.has(tabId)) return;
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return;
  }
  if (tab.windowId !== settings.workspaceWindowId) return;
  // tabs.onCreated 触发时新标签常常还没有 committed URL（url/pendingUrl 为空），
  // 此时不能因为“不是 http(s)”就丢弃；等它真正导航后再由 webNavigation 或后续快照过滤。
  const initialUrl = url || tab.pendingUrl || tab.url || '';
  if (initialUrl && !/^https?:/i.test(initialUrl)) return;
  try {
    addControlled(tabId);
  } catch {
    return;
  }
  recentNewTabs = recentNewTabs.filter((entry) => entry.tabId !== tabId);
  recentNewTabs.push({
    tabId,
    openerTabId: openerTabId ?? tab.openerTabId ?? null,
    windowId: tab.windowId,
    url: url || tab.pendingUrl || tab.url || '',
    attached: true,
    source,
  });
  await saveSettings().catch(() => {});
  notifyUi();
}

chrome.tabs.onCreated.addListener(async (tab) => {
  if (!tab?.id) return;
  const opener = tab.openerTabId ?? null;
  const openerControlled = Boolean(opener && controlled.has(opener));
  // 有些页面在异步请求后 window.open，或带 noopener 打开独立窗口，
  // Chrome 不提供 openerTabId；用刚刚发生的受控点击做兜底归属。
  const clickRecent =
    Boolean(lastClick?.tabId) && Date.now() - Number(lastClick.at) < 3000;
  if (!openerControlled && !clickRecent) return;
  await recordNewWindow({
    tabId: tab.id,
    openerTabId: opener || lastClick.tabId,
    source: 'tabs.onCreated',
    attributed: openerControlled,
    fromClick: !openerControlled && clickRecent,
  });
  if (!openerControlled) return;
  if (tab.windowId !== settings.workspaceWindowId) return;
  // 不依赖 lastActionAt：MV3 service worker 可能在新标签创建前被回收，内存时间戳会丢。
  // opener 属于受控标签 + 同一工作窗口，已足够判定这是工作窗口内产生的新标签。
  await recordNewTab({
    tabId: tab.id,
    openerTabId: opener,
    source: 'tabs.onCreated',
    url: tab.pendingUrl || tab.url || '',
  });
});

// 可选精确追踪：能拿到 sourceTabId，覆盖没有 openerTabId 的 target=_blank。
// 权限未授予时事件不会触发；设置关闭时直接忽略，避免用户以为已经关闭。
async function onWebNavigationTarget(details) {
  if (!settings.webNavigation) return;
  if (!details?.tabId || !details?.sourceTabId) return;
  // Chrome 的 onCreatedNavigationTarget 没有 sourceWindowId；
  // 目标窗口由 recordNewTab 校验，源标签用 sourceTabId 校验。
  if (!controlled.has(details.sourceTabId)) return;
  await recordNewWindow({
    tabId: details.tabId,
    openerTabId: details.sourceTabId,
    source: 'webNavigation',
  });
  await recordNewTab({
    tabId: details.tabId,
    openerTabId: details.sourceTabId,
    source: 'webNavigation',
    url: details.url || '',
  });
}

let webNavigationListening = false;
function ensureWebNavigationListener() {
  if (webNavigationListening) return;
  if (!chrome.webNavigation?.onCreatedNavigationTarget) return;
  chrome.webNavigation.onCreatedNavigationTarget.addListener(onWebNavigationTarget);
  webNavigationListening = true;
}
ensureWebNavigationListener();

// 可选权限可能在扩展运行期间才授予；授予后立即挂上监听，不必重载。
if (chrome.permissions?.onAdded) {
  chrome.permissions.onAdded.addListener((permissions) => {
    if (permissions.permissions?.includes('webNavigation')) ensureWebNavigationListener();
  });
}

chrome.tabs.onRemoved.addListener((tabId) => {
  if (controlled.delete(tabId)) saveSettings().catch(() => {});
});

connect().catch(() => {});
