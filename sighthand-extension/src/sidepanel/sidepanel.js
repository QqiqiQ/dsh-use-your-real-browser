/**
 * SightHand Eye — side panel.
 * The card is the human control surface: pair, choose the workspace window,
 * see controlled tabs, take a viewport shot, download it, and stop everything.
 */

const $ = (id) => document.getElementById(id);
const isPopup = new URLSearchParams(location.search).get('popup') === '1';

let lastDataUrl = '';
let lastDataUrls = [];
let toastTimer = null;
let subtitlePicking = false;

function send(action, extra = {}) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'sighthand-ui', action, ...extra }, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: { code: 'RUNTIME', message: chrome.runtime.lastError.message } });
        return;
      }
      resolve(response ?? { ok: false, error: { code: 'EMPTY', message: '无响应' } });
    });
  });
}

function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 2800);
}

function setPill(state) {
  const pill = $('status-pill');
  const reconnect = $('reconnect-btn');
  if (reconnect) {
    reconnect.hidden = state === 'connected';
    reconnect.disabled = state === 'connecting';
    reconnect.textContent = state === 'connecting' ? '连接中…' : '重新连接 Bridge';
  }
  pill.className = 'pill';
  if (state === 'connected') {
    pill.classList.add('pill--on');
    pill.textContent = '已连接';
  } else if (state === 'pairing') {
    pill.textContent = '待配对';
  } else if (state === 'connecting') {
    pill.classList.add('pill--busy');
    pill.textContent = '连接中…';
  } else {
    pill.classList.add('pill--off');
    pill.textContent = '未连接';
  }
}

function renderBridgeInfo(data) {
  $('bridge-info').textContent =
    data.connection === 'connecting'
      ? '正在连接 Bridge…'
      : data.connection === 'pairing' && data.repair
        ? 'Bridge 已配对，但扩展 token 失效；请输入新配对码重新授权'
        : data.port
          ? `Bridge :${data.port} · 协议 v${data.protocol}`
          : data.connection === 'connected'
            ? 'Bridge 已连接'
            : 'Bridge 未连接';
}

function renderMeta(meta) {
  const warningBox = $('capture-warning');
  if (warningBox) {
    warningBox.hidden = true;
    warningBox.textContent = '';
  }
  if (!meta) {
    $('capture-meta').textContent = '还没有截图';
    return;
  }
  const view = meta.cssViewport ? `${meta.cssViewport.width}×${meta.cssViewport.height}` : '?';
  const image = meta.image ? `${meta.image.width}×${meta.image.height}px` : '?';
  const refCount = meta.refs?.length ?? meta.marks ?? 0;
  const tiles = Array.isArray(meta.tiles) && meta.tiles.length > 1 ? ` · ${meta.tiles.length} 片` : '';
  $('capture-meta').textContent = `${view} CSS · ${image}${tiles} · ${refCount} refs`;
  const warning = (meta.warnings ?? []).find(
    (item) => item?.code === 'FULL_CAPTURE_MAY_CLIP_BODY_SCROLL',
  );
  if (warning && warningBox) {
    warningBox.hidden = false;
    warningBox.textContent = `提示：${warning.message} ${warning.hint}`;
  }
}

function renderPreview(source, meta) {
  const urls = Array.isArray(source) ? source.filter(Boolean) : source ? [source] : [];
  lastDataUrls = urls;
  lastDataUrl = urls[0] || '';
  const box = $('preview');
  box.replaceChildren();
  if (!urls.length) {
    const empty = document.createElement('div');
    empty.className = 'preview-empty';
    empty.innerHTML = '<p>预览会出现在这里</p><p class="tiny">按下「截图」按当前范围/展开设置截取</p>';
    box.append(empty);
    renderMeta(null);
    return;
  }
  for (const [index, url] of urls.entries()) {
    const img = document.createElement('img');
    img.src = url;
    img.alt = urls.length > 1 ? `SightHand 截图分片 ${index + 1}` : 'SightHand 截图预览';
    box.append(img);
  }
  renderMeta(meta);
}

function renderTabs(tabs) {
  const list = $('tab-list');
  list.replaceChildren();
  if (!Array.isArray(tabs) || tabs.length === 0) {
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = '暂无受控标签。创建/绑定工作窗口后，点「接管当前标签」。';
    list.append(p);
    return;
  }
  for (const tab of tabs) {
    const row = document.createElement('div');
    row.className = 'tab-row';
    const label = document.createElement('span');
    label.className = 'grow tab-label';
    label.textContent = `${tab.active ? '● ' : ''}${tab.title || tab.url || `tab ${tab.tabId}`}`;
    label.title = tab.url || '';
    row.append(label);
    if (tab.controlled) {
      const release = document.createElement('button');
      release.type = 'button';
      release.className = 'link-btn';
      release.textContent = '释放';
      release.addEventListener('click', async () => {
        const res = await send('releaseTab', { tabId: tab.tabId });
        if (res?.ok) {
          toast('已释放标签');
          await refresh();
        } else {
          toast(res?.error?.message ?? '释放失败');
        }
      });
      row.append(release);
    }
    if (!tab.active) {
      const focus = document.createElement('button');
      focus.type = 'button';
      focus.className = 'link-btn';
      focus.textContent = '切换';
      focus.addEventListener('click', async () => {
        const res = await send('focusTab', { tabId: tab.tabId });
        if (res?.ok) await refresh();
      });
      row.append(focus);
    }
    list.append(row);
  }
}

function renderSnapshot(meta) {
  const scrollables = $('scrollables');
  const media = $('media');
  scrollables.replaceChildren();
  media.replaceChildren();
  if (!meta) {
    scrollables.innerHTML = '<p class="empty">可滚动容器会出现在这里，AI 可用 <code>browser_scroll {containerRef}</code> 滚它。</p>';
    media.innerHTML = '<p class="empty">视频/音频会出现在这里，AI 可用 <code>browser_media</code> 取帧或直链。</p>';
    return;
  }
  if (!meta.scrollables?.length) {
    scrollables.innerHTML = '<p class="empty">这个视口没有可滚动子容器。</p>';
  } else {
    for (const item of meta.scrollables) {
      const row = document.createElement('div');
      row.className = 'mini-row';
      const kind = item.nested === false ? '布局' : '内嵌';
      row.textContent = `${item.ref} · ${item.tag} · ${kind} · ${item.scrollTop}/${item.scrollHeight}`;
      scrollables.append(row);
    }
  }
  if (!meta.media?.length) {
    media.innerHTML = '<p class="empty">这个视口没有视频/音频。</p>';
  } else {
    for (const item of meta.media) {
      const row = document.createElement('div');
      row.className = 'mini-row';
      row.textContent = `${item.id} · ${item.kind} · ${item.paused ? '暂停' : '播放'} · ${item.src ?? '无直链'}`;
      media.append(row);
    }
  }
  $('snapshot-meta').textContent = `${meta.refs?.length ?? 0} refs · ${meta.scrollables?.length ?? 0} 容器 · ${meta.media?.length ?? 0} 媒体`;
  if (meta.composer) {
    if (meta.composer.uncertain) {
      $('composer-note').textContent = `本页自动输入框不唯一（${meta.composer.candidates} 个候选），请点「指定输入框」后重截。`;
    } else if (meta.composer.selected) {
      $('composer-note').textContent = `本次输入框来源：${meta.composer.source === 'selector' ? '站点指定选择器' : '自动语义'}`;
    }
  }
}

async function refreshTabs() {
  const res = await send('list');
  if (!res?.ok) {
    renderTabs([]);
    $('workspace-info').textContent = '未创建';
    return;
  }
  const data = res.data ?? {};
  const windowId = data.workspace?.windowId;
  $('workspace-info').textContent = windowId
    ? `Win ${windowId} · ${data.tabs?.length ?? 0} 标签`
    : '未创建';
  renderTabs(data.tabs ?? []);
}

async function refresh() {
  const res = await send('status');
  if (!res?.ok) {
    setPill('error');
    $('bridge-info').textContent = res?.error?.message ?? '状态读取失败';
    return;
  }
  const data = res.data ?? {};
  setPill(data.connection);
  renderBridgeInfo(data);
  $('cdp-auth').value = data.cdpAuth ?? 'manual';
  const webnavGranted = await chrome.permissions.contains({ permissions: ['webNavigation'] }).catch(() => false);
  $('webnav-toggle').checked = Boolean(data.webNavigation) && webnavGranted;
  if (data.webNavigation && !webnavGranted) {
    $('webnav-toggle').checked = false;
  }
  $('version').textContent = `v0.1.0 · M0`;
  await refreshTabs();

  const shot = await send('lastShot');
  if (shot?.ok && shot.data?.dataUrl && shot.data.dataUrl !== lastDataUrl) {
    renderPreview(shot.data.dataUrls ?? shot.data.dataUrl, shot.data.meta);
    renderSnapshot(shot.data.meta);
  }
}

async function act(action, extra, label) {
  const res = await send(action, extra);
  if (!res?.ok) {
    toast(`${label}：${res?.error?.message ?? '失败'}`);
    return null;
  }
  return res.data;
}

function bind(id, handler) {
  const el = $(id);
  if (el) el.addEventListener('click', handler);
}

bind('pair-btn', async () => {
  const code = $('pair-code').value.trim();
  if (!/^\d{6}$/.test(code)) {
    toast('请输入 6 位数字配对码');
    return;
  }
  const data = await act('pair', { code }, '配对');
  if (data) {
    toast('配对成功');
    $('pair-code').value = '';
    await refresh();
  }
});

bind('reconnect-btn', async () => {
  const button = $('reconnect-btn');
  if (button?.disabled) return;
  if (button) button.disabled = true;
  setPill('connecting');
  const bridgeInfo = $('bridge-info');
  if (bridgeInfo) bridgeInfo.textContent = '正在扫描 17321–17330…';
  toast('正在连接 Bridge…');
  try {
    const data = await act('reconnect', {}, '重新连接');
    if (data) {
      if (data.connection === 'connected') toast('Bridge 已连接');
      else if (data.connection === 'pairing') {
        toast(
          data.repair
            ? 'Bridge 已配对，但扩展 token 无效；请从 browser_status 读取新配对码并重新授权'
            : 'Bridge 已连接，请输入配对码',
        );
      }
      else {
        const detail = data.lastError ? `（${data.lastError}）` : '';
        toast(`仍未连接，请检查 DSH / Bridge${detail}`);
      }
    }
  } finally {
    if (button) button.disabled = false;
    await refresh();
  }
});

bind('new-workspace-btn', async () => {
  const data = await act('createWorkspace', {}, '新建工作窗口');
  if (data) {
    toast('工作窗口已创建');
    await refresh();
  }
});

bind('bind-workspace-btn', async () => {
  let windowId;
  try {
    const win = await chrome.windows.getLastFocused({ populate: false, windowTypes: ['normal'] });
    windowId = win?.id;
  } catch {
    /* 让 SW 再试一次 */
  }
  const data = await act('bindCurrentWindow', windowId ? { windowId } : {}, '绑定当前窗口');
  if (data) {
    toast('已绑定当前窗口');
    await refresh();
  }
});

bind('attach-btn', async () => {
  const data = await act('attachActive', {}, '接管当前标签');
  if (data) {
    toast('已接管当前标签');
    await refresh();
  }
});

bind('release-btn', async () => {
  const data = await act('releaseAll', {}, '释放全部');
  if (data) {
    toast('已释放全部受控标签');
    await refresh();
  }
});

bind('popup-btn', async () => {
  try {
    await chrome.windows.create({
      url: chrome.runtime.getURL('src/sidepanel/index.html?popup=1'),
      type: 'popup',
      width: 440,
      height: 820,
      focused: true,
    });
  } catch (err) {
    toast(`悬浮窗：${err?.message ?? err}`);
  }
});

function captureOptions() {
  const capture = $('capture-select').value;
  const expand = $('expand-select').value;
  return {
    capture: expand !== 'none' ? 'full' : capture,
    expand,
    chrome: $('chrome-select').value,
  };
}

function syncCaptureControls() {
  if ($('expand-select').value !== 'none') {
    $('capture-select').value = 'full';
  }
}

$('capture-select').addEventListener('change', () => {
  if ($('capture-select').value === 'viewport' && $('expand-select').value !== 'none') {
    $('expand-select').value = 'none';
  }
});
$('expand-select').addEventListener('change', () => {
  if ($('expand-select').value !== 'none') $('capture-select').value = 'full';
});
syncCaptureControls();

bind('capture-btn', async () => {
  const opts = captureOptions();
  const label = opts.capture === 'full' ? '整页截图' : '截图';
  const data = await act('screenshot', opts, label);
  if (data?.dataUrl || data?.dataUrls?.length) {
    renderPreview(data.dataUrls ?? data.dataUrl, data.meta);
    renderSnapshot(data.meta);
    const tileText = data.meta?.tiles?.length > 1 ? `（${data.meta.tiles.length} 片）` : '';
    toast(
      opts.expand === 'all'
        ? `已展开全部滚动区并截整页${tileText}`
        : opts.expand === 'page'
          ? `已展开页面主区并截整页${tileText}`
          : opts.expand === 'nested'
            ? `已展开内嵌容器并截整页${tileText}`
            : opts.capture === 'full'
              ? '已截取整页（未展开子容器）'
              : '已截取当前视口',
    );
  }
});

bind('download-btn', async () => {
  if (!lastDataUrls.length) {
    toast('还没有截图');
    return;
  }
  let downloaded = 0;
  for (const dataUrl of lastDataUrls) {
    const data = await act('download', { dataUrl }, `下载 ${downloaded + 1}/${lastDataUrls.length}`);
    if (data) downloaded += 1;
  }
  if (downloaded) toast(downloaded > 1 ? `已开始下载 ${downloaded} 张分片` : '已开始下载');
});

bind('composer-btn', async () => {
  toast('请在页面里点击要钉住的输入框，Esc 取消');
  const data = await act('pickComposer', {}, '等待选择输入框');
  if (data?.cancelled) {
    toast('已取消指定输入框');
    return;
  }
  if (data?.selector) {
    $('composer-note').textContent = `已为 ${data.origin} 指定：${data.selector}`;
    toast('已记住该站点的输入框');
  } else if (!data?.cancelled) {
    toast('没有生成唯一选择器，请直接点在输入框上');
  }
});

bind('composer-clear', async () => {
  const data = await act('clearComposer', {}, '清除指定输入框');
  if (data?.cleared) {
    $('composer-note').textContent =
      '框架模式默认自动找视口输入框；自动不唯一时，用「指定输入框」点一次，之后按站点记住。';
    toast('已清除该站点的输入框指定');
  }
});

bind('subtitle-btn', async () => {
  if (subtitlePicking) {
    toast('正在等待页面选择字幕层，先按 Esc 取消上一次');
    return;
  }
  subtitlePicking = true;
  toast('把鼠标移到字幕上，用 ↑/↓ 或页面底部按钮切换候选，Enter 确认，Esc 取消');
  try {
    const data = await act('pickSubtitle', {}, '等待选择字幕层');
    if (data?.cancelled) {
      toast('已取消指定字幕层');
      return;
    }
    if (data?.selector) {
      $('subtitle-note').textContent = `已为 ${data.origin} 指定：${data.selector}`;
      toast('已记住该站点的字幕层');
    } else if (!data?.cancelled) {
      toast('没有生成唯一选择器，请直接点在字幕容器上');
    }
  } finally {
    subtitlePicking = false;
  }
});

document.addEventListener(
  'keydown',
  (event) => {
    if (!subtitlePicking) return;
    const key = event.key;
    if (!['ArrowUp', 'ArrowDown', 'Enter', 'Escape'].includes(key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (key === 'Escape') {
      send('subtitlePickerCancel');
    } else if (key === 'Enter') {
      send('subtitlePickerConfirm');
    } else {
      send('subtitlePickerCycle', { delta: key === 'ArrowDown' ? 1 : -1 });
    }
  },
  true,
);

bind('subtitle-clear', async () => {
  const data = await act('clearSubtitle', {}, '清除指定字幕层');
  if (data?.cleared) {
    $('subtitle-note').textContent =
      'B 站 AI 字幕这类 DOM 覆盖层，点一次字幕容器，之后按站点记住。';
    toast('已清除该站点的字幕层指定');
  }
});

bind('stop-btn', async () => {
  const data = await act('releaseAll', {}, '急停');
  if (data) {
    lastDataUrl = '';
    lastDataUrls = [];
    renderPreview('', null);
    renderSnapshot(null);
    toast('已释放所有受控标签');
    await refresh();
  }
});

bind('refresh-btn', refresh);

bind('precise-btn', async () => {
  const granted = await chrome.permissions.contains({ permissions: ['debugger'] });
  toast(granted
    ? '精确模式权限已随扩展安装授予；仍受 CDP 策略控制'
    : '未找到 debugger 权限，请在扩展详情里重新加载/授权');
});

$('cdp-auth').addEventListener('change', async (event) => {
  const res = await send('setSettings', { cdpAuth: event.target.value });
  toast(res?.ok ? 'CDP 授权策略已保存' : '保存失败');
});

$('webnav-toggle').addEventListener('change', async (event) => {
  const wants = event.target.checked;
  if (wants) {
    const granted = await chrome.permissions.request({ permissions: ['webNavigation'] });
    if (!granted) {
      event.target.checked = false;
      toast('未授予 webNavigation，保持关闭');
      return;
    }
  }
  const res = await send('setSettings', { webNavigation: wants });
  toast(res?.ok ? (wants ? '精确新标签追踪已开启' : '精确新标签追踪已关闭') : '保存失败');
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== 'sighthand-ui-event') return false;
  const data = message.status;
  if (!data) return false;
  setPill(data.connection);
  renderBridgeInfo(data);
  return false;
});

if (isPopup) {
  const popupBtn = $('popup-btn');
  if (popupBtn) popupBtn.hidden = true;
  document.body.classList.add('is-popup');
}

refresh().catch((error) => {
  console.warn('[sighthand] refresh failed', error);
  toast('状态读取失败');
});
