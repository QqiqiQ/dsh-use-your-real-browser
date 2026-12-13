/**
 * SightHand Bridge — DSH tools.
 *
 * The tool surface is intentionally small and stable: status/open/look plus
 * one tool per action. Every tool returns text, and tools that can produce a
 * visual result also save an attachment and render it as an image block.
 */

import { ERROR_CODES } from './protocol.js';

const MAX_TAB_ID = 2_147_483_647;

const obj = (properties = {}, required = []) => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
});

const textBlock = (text) => ({ type: 'text', text: typeof text === 'string' ? text : JSON.stringify(text, null, 2) });

const richRender = (_args, value) => {
  const blocks = [];
  const attachments = Array.isArray(value?.attachments)
    ? value.attachments
    : value?.attachment
      ? [value.attachment]
      : [];
  for (const attachment of attachments) blocks.push({ type: 'image', attachment });
  if (value?.text) blocks.push(textBlock(value.text));
  return blocks.length ? blocks : [textBlock(value ?? '（无输出）')];
};

const textOnly = (_args, value) => [
  textBlock(typeof value === 'string' ? value : JSON.stringify(value, null, 2)),
];

function toolError(error) {
  const code = error?.code ?? ERROR_CODES.INTERNAL;
  const hint = error?.hint ? `；${error.hint}` : '';
  const err = new Error(`[${code}] ${error?.message ?? String(error)}${hint}`);
  err.code = code;
  err.hint = error?.hint ?? '';
  return err;
}

async function request(bridge, method, params, timeoutMs) {
  try {
    return await bridge.request(method, params, timeoutMs ? { timeoutMs } : undefined);
  } catch (error) {
    throw toolError(error);
  }
}

function requireOneOf(args, fields) {
  const present = fields.filter((field) => args?.[field] !== undefined && args?.[field] !== null);
  if (present.length === 0) {
    throw toolError({
      code: ERROR_CODES.BAD_PARAMS,
      message: `需要 ${fields.join(' / ')} 之一`,
    });
  }
  if (present.length > 1 && !(present.length === 2 && present.includes('x') && present.includes('y'))) {
    throw toolError({
      code: ERROR_CODES.BAD_PARAMS,
      message: `${fields.join(' / ')} 只能给一个`,
    });
  }
}

function normalizeTabId(value) {
  if (value === undefined || value === null) return undefined;
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0 || id > MAX_TAB_ID) {
    throw toolError({ code: ERROR_CODES.BAD_PARAMS, message: `tabId 不合法：${value}` });
  }
  return id;
}

export function registerTools(ctx, deps) {
  const { bridge, logger = console } = deps;
  const disposers = [];

  const getService = (name) => {
    try {
      return typeof ctx.get === 'function' ? ctx.get(name) : undefined;
    } catch {
      return undefined;
    }
  };

  const saveShot = async (dataUrl, meta, extraDataUrls = []) => {
    const urls = [dataUrl, ...(Array.isArray(extraDataUrls) ? extraDataUrls : [])].filter(Boolean);
    if (!urls.length) return { attachments: [], attachment: null, text: JSON.stringify(meta ?? {}, null, 2) };
    const attachments = getService('attachments');
    if (!attachments?.saveImage) {
      throw toolError({
        code: ERROR_CODES.INTERNAL,
        message: '当前没有 attachments 服务，无法把截图放进会话',
        hint: '确认 DSH 版本支持 attachments.saveImage',
      });
    }
    const saved = [];
    for (const [index, url] of urls.entries()) {
      const parsed = deps.parseDataUrl?.(url);
      if (!parsed) {
        throw toolError({
          code: ERROR_CODES.IMAGE_TOO_LARGE,
          message: '截图数据不是合法 PNG/JPEG/WebP，或超过 8 MB',
        });
      }
      const suffix = parsed.mediaType === 'image/jpeg' ? 'jpg' : parsed.mediaType.split('/')[1];
      const attachment = await attachments.saveImage({
        data: parsed.data,
        mediaType: parsed.mediaType,
        name: `sighthand-${Date.now()}-${index}.${suffix}`,
      });
      saved.push(attachment);
    }
    return { attachments: saved, attachment: saved[0], text: JSON.stringify(meta ?? {}, null, 2) };
  };

  const saveResult = (result) => saveShot(result?.dataUrl, result?.meta ?? result, result?.dataUrls);

  const register = (tool) => {
    try {
      const disposer = ctx.tools.register(tool);
      if (typeof disposer === 'function') disposers.push(disposer);
    } catch (error) {
      if (!/duplicate/i.test(String(error?.message ?? error))) throw error;
      logger.warn?.(`[sighthand] tool already registered: ${tool.name}`);
    }
  };

  register({
    name: 'browser_status',
    description:
      '查看 SightHand Bridge 和浏览器扩展的连接状态、工作窗口、受控标签、CDP 策略；未配对或已配对但 token 失效时返回 6 位配对码。' +
      '开始操作浏览器前先调用它确认连接。',
    parameters: obj(),
    output: { schema: { type: 'object' }, render: textOnly },
    timeoutMs: 10_000,
    isConcurrencySafe: () => true,
    async execute() {
      const status = bridge.status();
      let live = null;
      if (status.connected) {
        try {
          live = await bridge.request('cmd.tab', { action: 'list' }, { timeoutMs: 3000 });
        } catch (error) {
          live = { error: { code: error.code, message: error.message, hint: error.hint } };
        }
      }
      const data = {
        ...status,
        workspace: live?.workspace ?? status.workspace,
        tabs: live?.tabs ?? status.tabs,
        live,
        hint: status.connected
          ? '已连接；用 browser_open 选择工作窗口/标签，然后 browser_look。'
          : status.repair && status.pairingCode
            ? 'Bridge 已配对，但扩展 token 失效：打开侧边栏输入新的 pairingCode 重新授权。'
            : status.pairingCode
              ? '扩展未连接或未配对：打开扩展侧边栏，输入 pairingCode 完成配对。'
              : '扩展未连接：确认 Chrome 已加载扩展，且 Bridge 端口一致。',
      };
      return data;
    },
  });

  register({
    name: 'browser_open',
    description:
      '管理工作窗口和受控标签。action=createWorkspace 新建一个普通 Chrome 窗口（AI 可自主新建，不碰用户其他窗口）；' +
      'open 在工作窗口内开新标签；attach 可按 tabId 显式接管其他窗口里的标签（用于 window.open 弹窗）；' +
      'close 只关闭受控标签；focus/release/releaseAll/list 管理标签。' +
      'bindWorkspace/adoptWindow 只能由用户在侧边栏操作，调用会被拒绝。',
    parameters: obj(
      {
        action: {
          type: 'string',
          enum: ['createWorkspace', 'bindWorkspace', 'adoptWindow', 'attach', 'open', 'list', 'focus', 'release', 'releaseAll', 'close'],
          description: '动作；默认 list',
        },
        url: { type: 'string', description: 'createWorkspace/open 的初始地址；http/https' },
        tabId: { type: 'integer', description: 'attach/focus/release/close 的标签 ID' },
        windowId: { type: 'integer', description: 'bindWorkspace 的窗口 ID（只允许用户从侧边栏发起）' },
      },
      ['action'],
    ),
    output: { schema: { type: 'object' }, render: textOnly },
    timeoutMs: 30_000,
    isConcurrencySafe: () => false,
    async execute(args) {
      const action = String(args.action ?? 'list');
      if (action === 'bindWorkspace' || action === 'adoptWindow') {
        throw toolError({
          code: 'USER_GESTURE_REQUIRED',
          message: '绑定已有窗口必须由用户在扩展侧边栏点击，AI 不能自行绑定',
          hint: '请用户在 Side Panel 点「绑定当前窗口」',
        });
      }
      const params = {
        action,
        url: args.url,
        tabId: normalizeTabId(args.tabId),
        windowId: args.windowId,
      };
      const method = ['createWorkspace', 'bindWorkspace', 'adoptWindow'].includes(action)
        ? 'cmd.workspace'
        : 'cmd.tab';
      const result = await request(bridge, method, params, 30_000);
      return result;
    },
  });

  register({
    name: 'browser_look',
    description:
      '看当前网页：返回截图 + 紧凑 DOM 快照（可点击元素 ref、可滚动子容器、媒体列表、视口/文档尺寸）。' +
      '默认 capture=viewport（只截真实窗口视口）；capture=full 截整页：精确模式用 CDP，未授权或 mode=dom 时用 DOM 逐屏分块拼接（上限 20000 CSS px）；' +
      'expand=nested 先临时展开卡片式内嵌滚动容器再截整页；expand=all 连侧栏这类布局滚动区也展开，适合看完整历史列表；expand=page 只展开页面主滚动区（如聊天主内容），不展开侧栏。' +
      'chrome=content（默认）隐藏输入框/顶栏等视口级 UI；chrome=frame 把它们钉到整页顶部/底部，保留页面框架。' +
      '展开模式返回的是一张或多张纵向分片（每片不超过 8000px），meta.tiles 给出分片位置。' +
      '后续点击优先用 ref，其次 text，最后用截图上的百分比坐标。',
    parameters: obj({
      tabId: { type: 'integer', description: '受控标签 ID；不传用工作窗口当前标签' },
      capture: { type: 'string', enum: ['viewport', 'full'], description: 'viewport（默认）/ full' },
      expand: { type: 'string', enum: ['none', 'nested', 'all', 'page'], description: 'none（默认）/ nested（内嵌列表）/ all（含侧栏等全部滚动区）/ page（只展开页面主滚动区，推荐聊天页）' },
      chrome: { type: 'string', enum: ['content', 'frame'], description: 'content（默认）隐藏输入框/顶栏等视口 UI；frame 把它们钉在整页边缘，保留页面框架。frame 的输入框按语义唯一/AX 消歧/侧栏指定，不唯一时 meta.composer.uncertain 为 true，不硬钉' },
      annotate: { type: 'string', enum: ['auto', 'none', 'marks', 'grid', 'both'], description: '标注方式，默认 auto' },
      maxWidth: { type: 'integer', description: '截图最大宽度，默认 1400' },
      mode: { type: 'string', enum: ['auto', 'dom', 'cdp'], description: '执行通道，默认 auto' },
    }),
    output: { schema: { type: 'object' }, render: richRender },
    timeoutMs: 60_000,
    isConcurrencySafe: () => true,
    async execute(args) {
      const result = await request(
        bridge,
        'cmd.screenshot',
        {
          tabId: normalizeTabId(args.tabId),
          capture: args.capture ?? 'viewport',
          expand: args.expand ?? 'none',
          chrome: args.chrome ?? 'content',
          annotate: args.annotate ?? 'auto',
          maxWidth: args.maxWidth ?? 1400,
          mode: args.mode ?? 'auto',
        },
        55_000,
      );
      return saveResult(result);
    },
  });

  register({
    name: 'browser_click',
    description:
      '点击网页元素。优先 ref（browser_look 返回的 e1/e2…），其次 text（可访问名/可见文本），最后用截图内的百分比坐标 x,y（0–100）。' +
      'ref/text 会先 scrollIntoView 再点；x,y 默认按当前截图坐标空间点击，space=document 会先滚动到文档位置再点。' +
      '默认 DOM 路径若中心点被浮层遮挡，会对目标本身重试并返回 clicked.occluded:true，不会点穿浮层；mode=cdp 走精确模式（需 debugger 授权），产生可信鼠标事件，适合 DOM 事件无效的页面，但被遮挡时仍返回 OCCLUDED。' +
      '点击打开新窗口时不自动接管，返回 newWindowId/newWindows；工作窗口内新标签仍返回 newTabs。',
    parameters: obj({
      tabId: { type: 'integer', description: '受控标签 ID' },
      ref: { type: 'string', description: '快照 ref，如 e12' },
      text: { type: 'string', description: '可访问名/可见文本' },
      x: { type: 'number', description: '截图内横向百分比 0–100' },
      y: { type: 'number', description: '截图内纵向百分比 0–100' },
      space: { type: 'string', enum: ['auto', 'viewport', 'document'], description: '坐标空间，默认 auto' },
      mode: { type: 'string', enum: ['auto', 'dom', 'cdp'], description: '执行通道，默认 auto' },
      observe: { type: 'boolean', description: '动作后是否回新截图，默认 true' },
    }),
    output: { schema: { type: 'object' }, render: richRender },
    timeoutMs: 60_000,
    isConcurrencySafe: () => false,
    async execute(args) {
      requireOneOf(args, ['ref', 'text', 'x']);
      if (args.x !== undefined && args.y === undefined) {
        throw toolError({ code: ERROR_CODES.BAD_PARAMS, message: '给了 x 就必须给 y' });
      }
      if (args.y !== undefined && args.x === undefined) {
        throw toolError({ code: ERROR_CODES.BAD_PARAMS, message: '给了 y 就必须给 x' });
      }
      const result = await request(
        bridge,
        'cmd.click',
        {
          tabId: normalizeTabId(args.tabId),
          ref: args.ref,
          text: args.text,
          x: args.x,
          y: args.y,
          space: args.space ?? 'auto',
          mode: args.mode ?? 'auto',
          observe: args.observe !== false,
        },
        55_000,
      );
      return saveResult(result);
    },
  });

  register({
    name: 'browser_run_steps',
    description:
      '顺序执行一组浏览器动作，用于 20 步验收/回归脚本。steps 最多 40 条；每条 action 为 click/hover/right_click/drag/type/press/scroll/navigate/frame，其余字段与对应工具一致。' +
      'frame 步骤额外用 frameAction 指定 frame 内的动作（list/snapshot/click/hover/rightClick/drag/scroll/type）。' +
      '任一步失败会立即返回 failedAt/code/error，不继续执行；全部成功后返回最终截图。',
    parameters: obj(
      {
        tabId: { type: 'integer', description: '受控标签 ID' },
        steps: {
          type: 'array',
          description: '动作数组，例如 [{action:"click",ref:"e1"},{action:"hover",ref:"e2"}]',
          items: {
            type: 'object',
            properties: {
              action: { type: 'string' },
              frameAction: { type: 'string', description: 'action:"frame" 时，frame 内的动作' },
              frameId: { type: 'integer', description: 'action:"frame" 时的子 frame id' },
            },
            additionalProperties: true,
          },
        },
      },
      ['steps'],
    ),
    output: { schema: { type: 'object' }, render: richRender },
    timeoutMs: 120_000,
    isConcurrencySafe: () => false,
    async execute(args) {
      if (!Array.isArray(args.steps) || !args.steps.length) {
        throw toolError({ code: ERROR_CODES.BAD_PARAMS, message: 'steps 不能为空' });
      }
      const result = await request(
        bridge,
        'cmd.steps',
        { tabId: normalizeTabId(args.tabId), steps: args.steps },
        115_000,
      );
      return saveResult(result);
    },
  });

  register({
    name: 'browser_frame',
    description:
      'iframe 内部操作。action:"list" 列出页面所有子 frame（frameId/url/title）；' +
      '选一个 frameId 后，action 可为 snapshot/click/hover/rightClick/drag/scroll/type，ref 是该 frame 内的 snapshot ref（e1/e2…）。' +
      '全部走 frame 自己的 content script（DOM 事件），不依赖 CDP；跨域 iframe 同样可用。',
    parameters: obj(
      {
        tabId: { type: 'integer', description: '受控标签 ID' },
        action: { type: 'string', enum: ['list', 'snapshot', 'click', 'hover', 'rightClick', 'drag', 'scroll', 'type'], description: '操作' },
        frameId: { type: 'integer', description: '子 frame id（list 返回）' },
        ref: { type: 'string', description: 'frame 内 ref' },
        text: { type: 'string', description: 'frame 内可访问名/文本' },
        x: { type: 'number', description: 'frame 内横向百分比 0–100' },
        y: { type: 'number', description: 'frame 内纵向百分比 0–100' },
        toRef: { type: 'string', description: '拖拽终点 ref' },
        toText: { type: 'string', description: '拖拽终点文本' },
        toX: { type: 'number', description: '拖拽终点横向百分比' },
        toY: { type: 'number', description: '拖拽终点纵向百分比' },
        value: { type: 'string', description: 'type 的文本' },
        inputMode: { type: 'string', enum: ['insertText', 'keystroke'], description: '输入方式' },
        clear: { type: 'boolean', description: 'type 前清空' },
        submit: { type: 'boolean', description: 'type 后按 Enter' },
        direction: { type: 'string', enum: ['down', 'up', 'left', 'right'], description: 'scroll 方向' },
        to: { type: 'string', enum: ['top', 'bottom'], description: 'scroll 到边界' },
        containerRef: { type: 'string', description: 'frame 内滚动容器 ref' },
        amount: { type: 'number', description: '滚动量' },
        observe: { type: 'boolean', description: '动作后是否回截图，默认 true' },
      },
      ['action'],
    ),
    output: { schema: { type: 'object' }, render: richRender },
    timeoutMs: 60_000,
    isConcurrencySafe: () => false,
    async execute(args) {
      const action = String(args.action ?? 'list');
      if (action !== 'list' && !Number.isInteger(args.frameId)) {
        throw toolError({ code: ERROR_CODES.BAD_PARAMS, message: '先 list，再传 frameId' });
      }
      const result = await request(
        bridge,
        'cmd.frame',
        {
          tabId: normalizeTabId(args.tabId),
          action,
          frameId: args.frameId,
          ref: args.ref,
          text: args.text,
          x: args.x,
          y: args.y,
          toRef: args.toRef,
          toText: args.toText,
          toX: args.toX,
          toY: args.toY,
          value: args.value,
          inputMode: args.inputMode,
          clear: args.clear,
          submit: args.submit,
          direction: args.direction,
          to: args.to,
          containerRef: args.containerRef,
          amount: args.amount,
          observe: args.observe !== false,
        },
        55_000,
      );
      return saveResult(result);
    },
  });

  register({
    name: 'browser_hover',
    description:
      '把鼠标移到元素上并触发 hover，不点击。ref/text 会先 scrollIntoView；也可用截图百分比 x,y。' +
      'mode:"cdp" 用可信鼠标移动（需 debugger 授权）；默认 DOM 派发 mouseover/mouseenter/mousemove，页面监听器可用，但不产生浏览器原生悬停 UI。',
    parameters: obj({
      tabId: { type: 'integer', description: '受控标签 ID' },
      ref: { type: 'string', description: '快照 ref，如 e12' },
      text: { type: 'string', description: '可访问名/可见文本' },
      x: { type: 'number', description: '截图内横向百分比 0–100' },
      y: { type: 'number', description: '截图内纵向百分比 0–100' },
      space: { type: 'string', enum: ['auto', 'viewport', 'document'], description: '坐标空间，默认 auto' },
      mode: { type: 'string', enum: ['auto', 'dom', 'cdp'], description: '执行通道，默认 auto（DOM）' },
      observe: { type: 'boolean', description: '动作后是否回新截图，默认 true' },
    }),
    output: { schema: { type: 'object' }, render: richRender },
    timeoutMs: 45_000,
    isConcurrencySafe: () => false,
    async execute(args) {
      requireOneOf(args, ['ref', 'text', 'x']);
      if (args.x !== undefined && args.y === undefined) {
        throw toolError({ code: ERROR_CODES.BAD_PARAMS, message: '给了 x 就必须给 y' });
      }
      if (args.y !== undefined && args.x === undefined) {
        throw toolError({ code: ERROR_CODES.BAD_PARAMS, message: '给了 y 就必须给 x' });
      }
      const result = await request(
        bridge,
        'cmd.hover',
        {
          tabId: normalizeTabId(args.tabId),
          ref: args.ref,
          text: args.text,
          x: args.x,
          y: args.y,
          space: args.space ?? 'auto',
          mode: args.mode ?? 'auto',
          observe: args.observe !== false,
        },
        40_000,
      );
      return saveResult(result);
    },
  });

  register({
    name: 'browser_right_click',
    description:
      '在元素上触发右键。ref/text 会先 scrollIntoView；也可用截图百分比 x,y。' +
      'mode:"cdp" 产生可信右键并打开浏览器原生菜单（菜单项无法由插件读取/选择）；默认 DOM 派发 contextmenu，页面自己的右键处理会执行，但不会打开原生菜单。',
    parameters: obj({
      tabId: { type: 'integer', description: '受控标签 ID' },
      ref: { type: 'string', description: '快照 ref，如 e12' },
      text: { type: 'string', description: '可访问名/可见文本' },
      x: { type: 'number', description: '截图内横向百分比 0–100' },
      y: { type: 'number', description: '截图内纵向百分比 0–100' },
      space: { type: 'string', enum: ['auto', 'viewport', 'document'], description: '坐标空间，默认 auto' },
      mode: { type: 'string', enum: ['auto', 'dom', 'cdp'], description: '执行通道，默认 auto（DOM）' },
      observe: { type: 'boolean', description: '动作后是否回新截图，默认 true' },
    }),
    output: { schema: { type: 'object' }, render: richRender },
    timeoutMs: 45_000,
    isConcurrencySafe: () => false,
    async execute(args) {
      requireOneOf(args, ['ref', 'text', 'x']);
      if (args.x !== undefined && args.y === undefined) {
        throw toolError({ code: ERROR_CODES.BAD_PARAMS, message: '给了 x 就必须给 y' });
      }
      if (args.y !== undefined && args.x === undefined) {
        throw toolError({ code: ERROR_CODES.BAD_PARAMS, message: '给了 y 就必须给 x' });
      }
      const result = await request(
        bridge,
        'cmd.contextmenu',
        {
          tabId: normalizeTabId(args.tabId),
          ref: args.ref,
          text: args.text,
          x: args.x,
          y: args.y,
          space: args.space ?? 'auto',
          mode: args.mode ?? 'auto',
          observe: args.observe !== false,
        },
        40_000,
      );
      return saveResult(result);
    },
  });

  register({
    name: 'browser_drag',
    description:
      '从起点拖到终点。起点用 ref/text 或 x,y，终点用 toRef/toText 或 toX,toY。' +
      '默认 auto 优先 CDP 可信鼠标按下-分步移动-释放（适合画布/自定义拖拽），debugger 未授权时降级 DOM；' +
      'HTML5 原生 drag/drop 请显式 mode:"dom"，它派发 dragstart/dragenter/dragover/drop/dragend。起点和终点必须同时在视口内。',
    parameters: obj(
      {
        tabId: { type: 'integer', description: '受控标签 ID' },
        ref: { type: 'string', description: '起点 ref' },
        text: { type: 'string', description: '起点可访问名/可见文本' },
        x: { type: 'number', description: '起点横向百分比 0–100' },
        y: { type: 'number', description: '起点纵向百分比 0–100' },
        toRef: { type: 'string', description: '终点 ref' },
        toText: { type: 'string', description: '终点可访问名/可见文本' },
        toX: { type: 'number', description: '终点横向百分比 0–100' },
        toY: { type: 'number', description: '终点纵向百分比 0–100' },
        space: { type: 'string', enum: ['auto', 'viewport', 'document'], description: '坐标空间，默认 auto' },
        mode: { type: 'string', enum: ['auto', 'dom', 'cdp'], description: '执行通道，默认 auto' },
        steps: { type: 'integer', description: 'CDP 分步移动次数 4–20，默认 10' },
        observe: { type: 'boolean', description: '动作后是否回新截图，默认 true' },
      },
      ['toRef', 'toText', 'toX'],
    ),
    output: { schema: { type: 'object' }, render: richRender },
    timeoutMs: 60_000,
    isConcurrencySafe: () => false,
    async execute(args) {
      if (!args.ref && !args.text && args.x === undefined) {
        throw toolError({ code: ERROR_CODES.BAD_PARAMS, message: '需要 ref/text/x 定位拖拽起点' });
      }
      if (!args.toRef && !args.toText && args.toX === undefined) {
        throw toolError({ code: ERROR_CODES.BAD_PARAMS, message: '需要 toRef/toText/toX 定位拖拽终点' });
      }
      const result = await request(
        bridge,
        'cmd.drag',
        {
          tabId: normalizeTabId(args.tabId),
          ref: args.ref,
          text: args.text,
          x: args.x,
          y: args.y,
          toRef: args.toRef,
          toText: args.toText,
          toX: args.toX,
          toY: args.toY,
          space: args.space ?? 'auto',
          mode: args.mode ?? 'auto',
          steps: args.steps,
          observe: args.observe !== false,
        },
        55_000,
      );
      return saveResult(result);
    },
  });

  register({
    name: 'browser_type',
    description:
      '在文本框/可编辑区域输入文本。默认 DOM 通道：先 focus，再用原生 setter + input 事件写入（对 React/Vue 友好）。' +
      'mode:"cdp" 走精确模式：点击聚焦后用 Input.insertText/逐键事件输入，产生可信事件；输入框被建议/提示浮层遮挡时自动改为 DOM focus 后插入。' +
      'ref 指向 iframe 时，会在该 iframe 内寻找唯一的可编辑控件并写入。密码框绝不回显值；submit=true 时输入后按 Enter。',
    parameters: obj(
      {
        tabId: { type: 'integer', description: '受控标签 ID' },
        ref: { type: 'string', description: '输入框 ref' },
        text: { type: 'string', description: '按可访问名/占位符定位输入框' },
        value: { type: 'string', description: '要输入的文本' },
        inputMode: { type: 'string', enum: ['insertText', 'keystroke'], description: '插入方式，默认 insertText；keystroke 仅 ASCII，非 ASCII 自动回退 insertText' },
        mode: { type: 'string', enum: ['auto', 'dom', 'cdp'], description: '执行通道；cdp 需要 debugger 已授权，默认 auto（输入仍走 DOM）' },
        clear: { type: 'boolean', description: '先清空，默认 false' },
        submit: { type: 'boolean', description: '输入后按 Enter，默认 false' },
        observe: { type: 'boolean', description: '动作后是否回新截图，默认 true' },
      },
      ['value'],
    ),
    output: { schema: { type: 'object' }, render: richRender },
    timeoutMs: 60_000,
    isConcurrencySafe: () => false,
    async execute(args) {
      if (!args.ref && !args.text) {
        throw toolError({ code: ERROR_CODES.BAD_PARAMS, message: '需要 ref 或 text 定位输入框' });
      }
      const result = await request(
        bridge,
        'cmd.type',
        {
          tabId: normalizeTabId(args.tabId),
          ref: args.ref,
          text: args.text,
          value: String(args.value ?? ''),
          inputMode: args.inputMode ?? 'insertText',
          mode: args.mode ?? 'auto',
          clear: Boolean(args.clear),
          submit: Boolean(args.submit),
          observe: args.observe !== false,
        },
        55_000,
      );
      return saveResult(result);
    },
  });

  register({
    name: 'browser_press',
    description:
      '向当前焦点元素发送按键，如 Enter、Escape、Tab、ArrowDown、Control+A；默认动作后回截图。' +
      'mode:"cdp" 用精确模式产生可信键盘事件（需 debugger 已授权）。',
    parameters: obj(
      {
        tabId: { type: 'integer', description: '受控标签 ID' },
        key: { type: 'string', description: '按键名或组合键，如 Enter/Escape/Tab/Control+A' },
        mode: { type: 'string', enum: ['auto', 'dom', 'cdp'], description: '执行通道，默认 auto（按键仍走 DOM）' },
        observe: { type: 'boolean', description: '动作后是否回新截图，默认 true' },
      },
      ['key'],
    ),
    output: { schema: { type: 'object' }, render: richRender },
    timeoutMs: 45_000,
    isConcurrencySafe: () => false,
    async execute(args) {
      const result = await request(
        bridge,
        'cmd.press',
        {
          tabId: normalizeTabId(args.tabId),
          key: args.key,
          mode: args.mode ?? 'auto',
          observe: args.observe !== false,
        },
        40_000,
      );
      return saveResult(result);
    },
  });

  register({
    name: 'browser_scroll',
    description:
      '滚动页面或子容器。direction=down/up/left/right 滚动文档；containerRef 滚动指定可滚动容器；' +
      'to=top/bottom 滚到边界；ref 把某元素滚进视口。返回 scrollTop/scrollHeight 和可选新截图。',
    parameters: obj({
      tabId: { type: 'integer', description: '受控标签 ID' },
      direction: { type: 'string', enum: ['down', 'up', 'left', 'right'], description: '方向' },
      to: { type: 'string', enum: ['top', 'bottom'], description: '滚到边界' },
      containerRef: { type: 'string', description: '可滚动容器 ref' },
      ref: { type: 'string', description: '滚到某元素' },
      amount: { type: 'number', description: '滚动量（视口比例或像素），默认 0.8' },
      observe: { type: 'boolean', description: '动作后是否回新截图，默认 true' },
    }),
    output: { schema: { type: 'object' }, render: richRender },
    timeoutMs: 45_000,
    isConcurrencySafe: () => false,
    async execute(args) {
      const result = await request(
        bridge,
        'cmd.scroll',
        {
          tabId: normalizeTabId(args.tabId),
          direction: args.direction,
          to: args.to,
          containerRef: args.containerRef,
          ref: args.ref,
          amount: args.amount,
          observe: args.observe !== false,
        },
        40_000,
      );
      return saveResult(result);
    },
  });

  register({
    name: 'browser_navigate',
    description: '在受控标签中打开 http/https 地址，或 back/forward/reload；导航后等页面稳定并回新截图。',
    parameters: obj({
      tabId: { type: 'integer', description: '受控标签 ID' },
      url: { type: 'string', description: 'http/https 地址' },
      back: { type: 'boolean', description: '后退' },
      forward: { type: 'boolean', description: '前进' },
      reload: { type: 'boolean', description: '刷新' },
      observe: { type: 'boolean', description: '动作后是否回新截图，默认 true' },
    }),
    output: { schema: { type: 'object' }, render: richRender },
    timeoutMs: 60_000,
    isConcurrencySafe: () => false,
    async execute(args) {
      const result = await request(
        bridge,
        'cmd.navigate',
        {
          tabId: normalizeTabId(args.tabId),
          url: args.url,
          back: Boolean(args.back),
          forward: Boolean(args.forward),
          reload: Boolean(args.reload),
          observe: args.observe !== false,
        },
        55_000,
      );
      return saveResult(result);
    },
  });

  register({
    name: 'browser_dialog',
    description: '处理 JS alert/confirm/prompt；精确模式未实现时返回 NEED_PRECISE_PERMISSION。',
    parameters: obj({
      tabId: { type: 'integer', description: '受控标签 ID' },
      action: { type: 'string', enum: ['accept', 'dismiss'], description: '接受/取消' },
      promptText: { type: 'string', description: 'prompt 的输入文本' },
    }),
    output: { schema: { type: 'object' }, render: textOnly },
    timeoutMs: 15_000,
    isConcurrencySafe: () => false,
    async execute(args) {
      const result = await request(
        bridge,
        'cmd.dialog',
        {
          tabId: normalizeTabId(args.tabId),
          action: args.action ?? 'accept',
          promptText: args.promptText,
        },
        10_000,
      );
      return result;
    },
  });

  register({
    name: 'browser_media',
    description:
      '处理视频/音频：info 返回当前页媒体列表与 URL；url 返回直链/字幕地址；frame 取视频当前帧（可传 at 秒跳转后取帧，走精确模式）；controls 返回播放器控制条按钮 ref，可直接交给 browser_click 点击；captions 优先读原生 TextTrack，也可用 subtitleSelector 指定 DOM 字幕层。' +
      '音频不转写；DRM 页面返回 MEDIA_PROTECTED。',
    parameters: obj(
      {
        tabId: { type: 'integer', description: '受控标签 ID' },
        action: {
          type: 'string',
          enum: ['info', 'frame', 'url', 'captions', 'controls'],
          description: '动作；controls 会先悬停播放器让控制条出现，再返回 controls[].ref',
        },
        mediaId: { type: 'string', description: '媒体 id，如 m1' },
        at: { type: 'number', description: 'frame 取第几秒' },
        subtitleSelector: {
          type: 'string',
          description: 'captions 可选的 DOM 字幕层 CSS 选择器；站点已指定时优先用站点的',
        },
      },
      ['action'],
    ),
    output: { schema: { type: 'object' }, render: richRender },
    timeoutMs: 45_000,
    isConcurrencySafe: () => false,
    async execute(args) {
      const result = await request(
        bridge,
        'cmd.media',
        {
          tabId: normalizeTabId(args.tabId),
          action: args.action,
          mediaId: args.mediaId,
          at: args.at,
          subtitleSelector: args.subtitleSelector,
        },
        40_000,
      );
      if (result?.dataUrl) return saveResult(result);
      return result;
    },
  });

  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose();
      } catch {
        /* ignore */
      }
    }
  };
}
