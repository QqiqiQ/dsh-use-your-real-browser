/**
 * SightHand Eye — page-side content script.
 *
 * Responsibilities: build a compact snapshot (refs, scrollables, media),
 * resolve ref/text/percentage targets, scroll before clicking, perform
 * DOM-level click and text input, and report the resulting page state.
 * It never talks to the network; the service worker is the only caller.
 */

(() => {
  if (window.__sighthandContentLoaded) return;
  window.__sighthandContentLoaded = true;

  const MAX_REFS = 250;
  const MAX_SCROLLABLES = 20;
  const MAX_MEDIA = 20;
  const INTERACTIVE = [
    'a[href]',
    'button',
    'input:not([type="hidden"])',
    'textarea',
    'select',
    'summary',
    '[role="button"]',
    '[role="link"]',
    '[role="textbox"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[contenteditable="true"]',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  const refMap = new Map();
  let refSeq = 0;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const raf = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

  class PageError extends Error {
    constructor(code, message, hint = '') {
      super(message);
      this.code = code;
      this.hint = hint;
    }
  }

  function visible(element) {
    if (!(element instanceof Element)) return false;
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = element.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    if (element.getAttribute('aria-hidden') === 'true') return false;
    return true;
  }

  /**
   * 整页/侧栏这类“布局级”滚动区：页面滚动根、贴边侧栏、导航区或固定在视口上的外壳。
   * 主内容滚动区即使接近满高，也归 nested（它正是「展开内嵌列表」要展开的内容），
   * 不能只凭高度/宽度把它排掉。
   */
  function isLayoutScroller(element) {
    if (element === document.documentElement || element === document.body || element === document.scrollingElement) {
      return true;
    }
    const rect = element.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    // 贴左右边缘、窄而高的侧栏/导航列。
    if (rect.left <= 24 && rect.width <= vw * 0.4 && rect.height >= vh * 0.45) return true;
    if (rect.right >= vw - 24 && rect.width <= vw * 0.4 && rect.height >= vh * 0.45) return true;
    const style = getComputedStyle(element);
    if (style.position === 'fixed' || style.position === 'sticky') return true;
    if (element.closest('nav, aside, [role="navigation"], [role="complementary"]')) return true;
    return false;
  }

  function textOf(element) {
    return (element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  }

  function accessibleName(element) {
    const aria = element.getAttribute('aria-label');
    if (aria) return aria.trim().slice(0, 120);
    const labelledBy = element.getAttribute('aria-labelledby');
    if (labelledBy) {
      const parts = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id))
        .filter(Boolean)
        .map((node) => textOf(node));
      if (parts.length) return parts.join(' ').slice(0, 120);
    }
    if (element instanceof HTMLInputElement) {
      if (element.labels?.length) return textOf(element.labels[0]) || element.placeholder || element.name;
      return element.placeholder || element.getAttribute('title') || element.name || element.type;
    }
    if (element instanceof HTMLTextAreaElement) {
      return element.labels?.length ? textOf(element.labels[0]) : element.placeholder || element.name;
    }
    if (element instanceof HTMLImageElement) return element.alt || element.title || '';
    const title = element.getAttribute('title');
    if (title) return title.trim().slice(0, 120);
    const placeholder = element.getAttribute('placeholder');
    if (placeholder) return placeholder.trim().slice(0, 120);
    return textOf(element);
  }

  function roleOf(element) {
    const role = element.getAttribute('role');
    if (role) return role;
    if (element instanceof HTMLAnchorElement) return 'link';
    if (element instanceof HTMLButtonElement) return 'button';
    if (element instanceof HTMLInputElement) {
      if (element.type === 'checkbox') return 'checkbox';
      if (element.type === 'radio') return 'radio';
      if (element.type === 'submit' || element.type === 'button') return 'button';
      return 'textbox';
    }
    if (element instanceof HTMLTextAreaElement) return 'textbox';
    if (element instanceof HTMLSelectElement) return 'combobox';
    if (element instanceof HTMLImageElement) return 'image';
    return 'generic';
  }

  function rectOf(element) {
    const rect = element.getBoundingClientRect();
    return {
      x: Math.round(rect.left * 10) / 10,
      y: Math.round(rect.top * 10) / 10,
      width: Math.round(rect.width * 10) / 10,
      height: Math.round(rect.height * 10) / 10,
    };
  }

  function registerRef(element, prefix = 'e', explicitRef = null) {
    for (const [, item] of refMap) {
      if (item.element === element) return item;
    }
    refSeq += 1;
    const ref = explicitRef || `${prefix}${refSeq}`;
    const item = {
      ref,
      element,
      role: roleOf(element),
      name: accessibleName(element),
      tag: element.tagName.toLowerCase(),
      rect: rectOf(element),
    };
    refMap.set(ref, item);
    return item;
  }

  function describe(item) {
    return {
      ref: item.ref,
      role: item.role,
      name: item.name,
      tag: item.tag,
      rect: rectOf(item.element),
    };
  }

  function snapshotRefs() {
    refMap.clear();
    refSeq = 0;
    const refs = [];
    const elements = document.querySelectorAll(INTERACTIVE);
    for (const element of elements) {
      if (refs.length >= MAX_REFS) break;
      if (!(element instanceof Element)) continue;
      if (!visible(element)) continue;
      if (element.matches('input[disabled],button[disabled],select[disabled],textarea[disabled]')) continue;
      const item = registerRef(element, 'e');
      refs.push(describe(item));
    }
    return refs;
  }

  function scrollableInfo(element, ref) {
    return {
      ref,
      tag: element.tagName.toLowerCase(),
      role: element.getAttribute('role') || undefined,
      name: accessibleName(element).slice(0, 60),
      nested: !isLayoutScroller(element),
      rect: rectOf(element),
      scrollTop: Math.round(element.scrollTop),
      scrollLeft: Math.round(element.scrollLeft),
      scrollWidth: Math.round(element.scrollWidth),
      scrollHeight: Math.round(element.scrollHeight),
      clientWidth: Math.round(element.clientWidth),
      clientHeight: Math.round(element.clientHeight),
      atTop: element.scrollTop <= 1,
      atBottom: element.scrollTop + element.clientHeight >= element.scrollHeight - 2,
    };
  }

  function findScrollables() {
    const list = [];
    const all = document.querySelectorAll('*');
    for (const element of all) {
      if (list.length >= MAX_SCROLLABLES) break;
      if (!(element instanceof HTMLElement)) continue;
      if (!visible(element)) continue;
      const style = getComputedStyle(element);
      const overflow = `${style.overflowY} ${style.overflowX}`;
      if (!/auto|scroll|overlay/.test(overflow)) continue;
      const vertical = element.scrollHeight > element.clientHeight + 16;
      const horizontal = element.scrollWidth > element.clientWidth + 16;
      if (!vertical && !horizontal) continue;
      const ref = `sc${list.length + 1}`;
      const item = registerRef(element, 'sc', ref);
      item.ref = ref;
      refMap.set(ref, item);
      list.push(scrollableInfo(element, ref));
    }
    return list;
  }

  function findMedia() {
    const list = [];
    for (const element of document.querySelectorAll('video,audio')) {
      if (list.length >= MAX_MEDIA) break;
      if (!visible(element)) continue;
      const id = `m${list.length + 1}`;
      registerRef(element, 'm', id);
      const src =
        element.currentSrc ||
        element.src ||
        element.querySelector('source')?.src ||
        element.getAttribute('data-src') ||
        '';
      const tracks = [...(element.querySelectorAll('track') || [])].map((track) => ({
        kind: track.kind,
        label: track.label,
        src: track.src,
        srclang: track.srclang,
      }));
      list.push({
        id,
        ref: id,
        kind: element.tagName.toLowerCase(),
        src: src || undefined,
        poster: element.poster || undefined,
        duration: Number.isFinite(element.duration) ? Math.round(element.duration * 10) / 10 : undefined,
        currentTime: Math.round(element.currentTime * 10) / 10,
        paused: Boolean(element.paused),
        width: element.videoWidth || element.clientWidth || undefined,
        height: element.videoHeight || element.clientHeight || undefined,
        title: accessibleName(element).slice(0, 80) || undefined,
        tracks,
        protected: Boolean(element.mediaKeys),
        stream: Boolean(src && src.startsWith('blob:')),
      });
    }
    return list;
  }

  function layoutDiagnostics() {
    const info = (element) => {
      if (!element) return null;
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return {
        tag: element.tagName,
        id: element.id || undefined,
        className: typeof element.className === 'string' ? element.className.slice(0, 120) : undefined,
        position: style.position,
        overflow: `${style.overflowX}/${style.overflowY}`,
        height: style.height,
        transform: style.transform === 'none' ? undefined : style.transform,
        rect: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
      };
    };
    const fixed = [];
    for (const element of document.querySelectorAll('*')) {
      if (!(element instanceof HTMLElement)) continue;
      const style = getComputedStyle(element);
      if (style.position !== 'fixed' && style.position !== 'sticky') continue;
      const rect = element.getBoundingClientRect();
      if (rect.width < 12 || rect.height < 12) continue;
      fixed.push(info(element));
      if (fixed.length >= 20) break;
    }
    return {
      html: info(document.documentElement),
      body: info(document.body),
      topChildren: Array.from(document.body?.children ?? []).slice(0, 12).map(info),
      fixed,
    };
  }

  function snapshot() {
    const refs = snapshotRefs();
    const scrollables = findScrollables();
    const media = findMedia();
    const doc = document.documentElement;
    const body = document.body;
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      document: {
        width: Math.max(doc?.scrollWidth ?? 0, body?.scrollWidth ?? 0, window.innerWidth),
        height: Math.max(doc?.scrollHeight ?? 0, body?.scrollHeight ?? 0, window.innerHeight),
      },
      scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
      dpr: window.devicePixelRatio || 1,
      refs,
      scrollables,
      media,
      layout: layoutDiagnostics(),
      url: location.href,
      title: document.title,
    };
  }

  function byRef(ref) {
    const item = refMap.get(String(ref));
    if (!item) throw new PageError('TARGET_NOT_FOUND', `找不到 ref ${ref}`, '重新 browser_look 获取最新 ref');
    return item.element;
  }

  function byText(text) {
    const needle = String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!needle) throw new PageError('BAD_PARAMS', 'text 不能为空');
    const candidates = [];
    for (const element of document.querySelectorAll(INTERACTIVE)) {
      if (!(element instanceof Element) || !visible(element)) continue;
      const name = accessibleName(element).toLowerCase();
      const bodyText = textOf(element).toLowerCase();
      if (name === needle || bodyText === needle) {
        candidates.unshift(element);
      } else if (name.includes(needle) || bodyText.includes(needle)) {
        candidates.push(element);
      }
      if (candidates.length > 20) break;
    }
    if (!candidates.length) throw new PageError('TARGET_NOT_FOUND', `找不到文本为「${text}」的元素`);
    if (candidates.length > 1) {
      const detail = candidates.slice(0, 8).map((element) => ({
        tag: element.tagName.toLowerCase(),
        role: roleOf(element),
        name: accessibleName(element).slice(0, 80),
      }));
      throw new PageError('AMBIGUOUS_TARGET', `文本「${text}」匹配到多个元素`, JSON.stringify(detail));
    }
    return candidates[0];
  }

  function resolveTarget({ ref, text }) {
    if (ref) return { element: byRef(ref), via: 'ref' };
    if (text) return { element: byText(text), via: 'text' };
    throw new PageError('BAD_PARAMS', '需要 ref 或 text');
  }

  function focusElement(element) {
    try {
      element.focus({ preventScroll: true });
    } catch {
      try {
        element.focus();
      } catch {
        /* ignore */
      }
    }
  }

  function hitTest(element, x, y) {
    const hit = document.elementFromPoint(x, y);
    if (!hit) return false;
    return hit === element || element.contains(hit) || hit.contains(element);
  }

  function fireMouse(element, x, y, button = 0) {
    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      button,
      buttons: button === 0 ? 1 : 0,
    };
    const pointer = (type) => {
      try {
        element.dispatchEvent(new PointerEvent(type, { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
      } catch {
        /* older engines */
      }
    };
    pointer('pointerdown');
    element.dispatchEvent(new MouseEvent('mousedown', base));
    pointer('pointerup');
    element.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0 }));
    element.dispatchEvent(new MouseEvent('click', { ...base, buttons: 0, detail: 1 }));
  }

  function performClick(element, x, y) {
    focusElement(element);
    if (element instanceof HTMLInputElement && (element.type === 'checkbox' || element.type === 'radio')) {
      element.click();
      return;
    }
    fireMouse(element, x, y);
  }

  async function clickByElement(element, via, extra = {}) {
    element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    await raf();
    const rect = element.getBoundingClientRect();
    const x = rect.left + Math.min(Math.max(rect.width / 2, 1), rect.width - 1);
    const y = rect.top + Math.min(Math.max(rect.height / 2, 1), rect.height - 1);
    if (!hitTest(element, x, y)) {
      if (extra.allowOccluded !== true) {
        throw new PageError('OCCLUDED', '目标被其他元素遮挡', '重新截图确认，或改用坐标点击');
      }
      // 被浮层遮挡时仍可对目标本身派发 DOM 事件；点击位置由元素中心决定，
      // 但不会点到上方的浮层。CDP 可信点击不能这样绕过（它会命中浮层）。
      performClick(element, x, y);
      await sleep(80);
      return {
        clicked: {
          via,
          ref: extra.ref,
          text: extra.text,
          tag: element.tagName.toLowerCase(),
          role: roleOf(element),
          name: accessibleName(element).slice(0, 80),
          rect: rectOf(element),
          occluded: true,
        },
        url: location.href,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
      };
    }
    performClick(element, x, y);
    await sleep(80);
    return {
      clicked: {
        via,
        ref: extra.ref,
        text: extra.text,
        tag: element.tagName.toLowerCase(),
        role: roleOf(element),
        name: accessibleName(element).slice(0, 80),
        rect: rectOf(element),
      },
      url: location.href,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
    };
  }

  async function clickAtPercent(x, y, space) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let cssX;
    let cssY;
    if (space === 'document') {
      const docW = Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0, vw);
      const docH = Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0, vh);
      const pageX = (x / 100) * docW;
      const pageY = (y / 100) * docH;
      window.scrollTo({
        left: Math.max(0, Math.min(pageX - vw / 2, docW - vw)),
        top: Math.max(0, Math.min(pageY - vh / 2, docH - vh)),
        behavior: 'instant',
      });
      await raf();
      cssX = pageX - window.scrollX;
      cssY = pageY - window.scrollY;
      if (cssX < 0 || cssY < 0 || cssX > vw || cssY > vh) {
        throw new PageError('SCROLL_FAILED', '滚动后目标仍在视口外', '改用 ref/text，或先滚到附近再截图');
      }
    } else {
      cssX = (x / 100) * vw;
      cssY = (y / 100) * vh;
    }
    const element = document.elementFromPoint(cssX, cssY);
    if (!(element instanceof Element)) {
      throw new PageError('TARGET_NOT_FOUND', '这个坐标上没有可点击元素');
    }
    focusElement(element);
    fireMouse(element, cssX, cssY);
    await sleep(80);
    return {
      clicked: {
        via: 'xy',
        x,
        y,
        space: space === 'document' ? 'document' : 'viewport',
        tag: element.tagName.toLowerCase(),
        role: roleOf(element),
        name: accessibleName(element).slice(0, 80),
        rect: rectOf(element),
      },
      url: location.href,
      viewport: { width: vw, height: vh },
      scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
    };
  }

  // 通用指针动作：hover / 右键 / 拖拽。
  // CDP 不可用时走这里：DOM 事件不是 isTrusted，但能触发页面自己的监听器；
  // 浏览器原生右键菜单不会由 untrusted contextmenu 打开，这是 DOM 通道的边界。
  async function pointerAction(params) {
    const spec = params.to ?? {};
    const pointOf = async (source) => {
      let element;
      let via;
      if (source.ref || source.text) {
        const target = resolveTarget(source);
        element = target.element;
        via = target.via;
        element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        await raf();
      } else {
        const percentX = Number(source.x);
        const percentY = Number(source.y);
        if (!Number.isFinite(percentX) || !Number.isFinite(percentY)) {
          throw new PageError('BAD_PARAMS', '坐标动作需要 x/y 或 ref/text');
        }
        via = 'xy';
        element = document.elementFromPoint(
          (percentX / 100) * innerWidth,
          (percentY / 100) * innerHeight,
        );
        if (!(element instanceof Element)) {
          throw new PageError('TARGET_NOT_FOUND', '这个坐标上没有元素');
        }
      }
      const rect = element.getBoundingClientRect();
      const x = rect.left + Math.min(Math.max(rect.width / 2, 1), rect.width - 1);
      const y = rect.top + Math.min(Math.max(rect.height / 2, 1), rect.height - 1);
      return {
        element,
        via,
        point: { x, y },
        rect: rectOf(element),
        tag: element.tagName.toLowerCase(),
        name: accessibleName(element).slice(0, 80),
      };
    };
    const fire = (element, type, options = {}) => {
      const rect = element.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const event = new MouseEvent(type, {
        bubbles: options.bubbles !== false,
        cancelable: true,
        view: window,
        clientX: x,
        clientY: y,
        button: options.button ?? 0,
        buttons: options.buttons ?? 0,
        detail: options.detail ?? 1,
      });
      element.dispatchEvent(event);
    };
    const source = await pointOf(params);
    const action = String(params.action ?? '');
    if (action === 'hover') {
      fire(source.element, 'mouseover');
      fire(source.element, 'mouseenter', { bubbles: false });
      fire(source.element, 'mousemove');
      await sleep(80);
      return { hovered: { ...source, channel: 'dom' }, url: location.href };
    }
    if (action === 'contextmenu') {
      fire(source.element, 'mouseover');
      fire(source.element, 'mousedown', { button: 2, buttons: 2 });
      fire(source.element, 'contextmenu', { button: 2, buttons: 2 });
      fire(source.element, 'mouseup', { button: 2, buttons: 0 });
      await sleep(80);
      return {
        rightClicked: { ...source, channel: 'dom', nativeMenu: false },
        url: location.href,
      };
    }
    if (action !== 'drag') {
      throw new PageError('BAD_PARAMS', `未知指针动作：${action}`);
    }
    const target = await pointOf(spec);
    const sourceRect = source.element.getBoundingClientRect();
    const targetRect = target.element.getBoundingClientRect();
    const bothVisible =
      sourceRect.bottom > 0 &&
      sourceRect.top < innerHeight &&
      targetRect.bottom > 0 &&
      targetRect.top < innerHeight;
    if (!bothVisible) {
      throw new PageError(
        'SCROLL_FAILED',
        '拖拽起点和终点不能同时留在视口内',
        '先滚动页面让两者相邻，再用 mode:"dom" 或坐标拖拽',
      );
    }
    const dataTransfer = new DataTransfer();
    const drag = (element, type) => {
      const rect = element.getBoundingClientRect();
      element.dispatchEvent(
        new DragEvent(type, {
          bubbles: true,
          cancelable: true,
          composed: true,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
          dataTransfer,
        }),
      );
    };
    drag(source.element, 'dragstart');
    drag(target.element, 'dragenter');
    drag(target.element, 'dragover');
    drag(target.element, 'drop');
    drag(source.element, 'dragend');
    await sleep(80);
    return {
      dragged: {
        from: { ...source, channel: 'dom' },
        to: { ...target, channel: 'dom' },
      },
      url: location.href,
    };
  }

  async function click(params) {
    if (params.ref || params.text) {
      const { element, via } = resolveTarget(params);
      return clickByElement(element, via, {
        ref: params.ref,
        text: params.text,
        allowOccluded: params.allowOccluded === true,
      });
    }
    const x = Number(params.x);
    const y = Number(params.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new PageError('BAD_PARAMS', 'x/y 必须是数字');
    }
    return clickAtPercent(x, y, params.space === 'document' ? 'document' : 'viewport');
  }

  // 只计算“该点在哪里、命中什么”，不触发点击。CDP 模式先调用它拿
  // viewport CSS 坐标，再交给 Input.dispatchMouseEvent 产生可信点击。
  async function locate(params) {
    let element;
    let via;
    let x;
    let y;
    let occluded = false;
    if (params.ref || params.text) {
      const target = resolveTarget(params);
      element = target.element;
      via = target.via;
      element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      await raf();
      const rect = element.getBoundingClientRect();
      x = rect.left + Math.min(Math.max(rect.width / 2, 1), rect.width - 1);
      y = rect.top + Math.min(Math.max(rect.height / 2, 1), rect.height - 1);
      if (!hitTest(element, x, y)) {
        // 输入控件即使被建议/提示浮层盖住，也可以先用 DOM focus 取得焦点，
        // 再由 CDP 的 Input.insertText 写入；点击类动作不这样做，避免点到浮层。
        if (params.allowOccludedFocus === true && isRenderedEditable(element)) {
          element.focus({ preventScroll: false });
          await raf();
          occluded = true;
        } else {
          throw new PageError('OCCLUDED', '目标被其他元素遮挡', '重新截图确认，或改用坐标点击');
        }
      }
    } else {
      const percentX = Number(params.x);
      const percentY = Number(params.y);
      if (!Number.isFinite(percentX) || !Number.isFinite(percentY)) {
        throw new PageError('BAD_PARAMS', 'x/y 必须是数字');
      }
      via = 'xy';
      if (params.space === 'document') {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const docW = Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0, vw);
        const docH = Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0, vh);
        const pageX = (percentX / 100) * docW;
        const pageY = (percentY / 100) * docH;
        window.scrollTo({
          left: Math.max(0, Math.min(pageX - vw / 2, docW - vw)),
          top: Math.max(0, Math.min(pageY - vh / 2, docH - vh)),
          behavior: 'instant',
        });
        await raf();
        x = pageX - window.scrollX;
        y = pageY - window.scrollY;
        if (x < 0 || y < 0 || x > vw || y > vh) {
          throw new PageError('SCROLL_FAILED', '滚动后目标仍在视口外', '改用 ref/text，或先滚到附近再截图');
        }
      } else {
        x = (percentX / 100) * window.innerWidth;
        y = (percentY / 100) * window.innerHeight;
      }
      element = document.elementFromPoint(x, y);
      if (!(element instanceof Element)) {
        throw new PageError('TARGET_NOT_FOUND', '这个坐标上没有可点击元素');
      }
    }
    return {
      via,
      ref: params.ref,
      text: params.text,
      point: { x, y },
      rect: rectOf(element),
      tag: element.tagName.toLowerCase(),
      role: roleOf(element),
      name: accessibleName(element).slice(0, 80),
      occluded,
      url: location.href,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
    };
  }

  function nativeSetValue(element, value) {
    if (element instanceof HTMLTextAreaElement) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(element, value);
      return;
    }
    if (element instanceof HTMLInputElement) {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(element, value);
      return;
    }
    if (element.isContentEditable) {
      element.textContent = value;
      return;
    }
    throw new PageError('TARGET_NOT_FOUND', '目标不是可输入控件');
  }

  function currentValue(element) {
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) return element.value;
    return element.textContent ?? '';
  }

  async function type(params) {
    const { element, via } = resolveTarget(params);
    if (
      !(element instanceof HTMLInputElement) &&
      !(element instanceof HTMLTextAreaElement) &&
      !element.isContentEditable
    ) {
      throw new PageError('TARGET_NOT_FOUND', '目标不是输入框/可编辑区域');
    }
    focusElement(element);
    if (params.clear) {
      nativeSetValue(element, '');
      element.dispatchEvent(new Event('input', { bubbles: true }));
    }
    const value = String(params.value ?? '');
    if (params.inputMode === 'keystroke') {
      const ok = document.execCommand?.('insertText', false, value);
      if (!ok) nativeSetValue(element, currentValue(element) + value);
    } else {
      nativeSetValue(element, params.clear ? value : currentValue(element) + value);
    }
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(60);
    const actual = currentValue(element);
    const sensitive = element instanceof HTMLInputElement && element.type === 'password';
    if (!params.clear && !actual.includes(value) && actual !== value) {
      throw new PageError('TYPE_FAILED', '输入没有生效，目标可能是只读控件或富文本编辑器');
    }
    if (params.submit) {
      const keyboard = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true };
      element.dispatchEvent(new KeyboardEvent('keydown', keyboard));
      element.dispatchEvent(new KeyboardEvent('keyup', keyboard));
      if (element.form?.requestSubmit && element instanceof HTMLInputElement) {
        try {
          element.form.requestSubmit();
        } catch {
          /* ignore */
        }
      }
    }
    return {
      typed: {
        via,
        ref: params.ref,
        text: params.text,
        valueLength: value.length,
        sensitive,
        submit: Boolean(params.submit),
      },
      url: location.href,
    };
  }

  function readValue(params) {
    const { element, via } = resolveTarget(params);
    const sensitive = element instanceof HTMLInputElement && element.type === 'password';
    return {
      value: sensitive ? '' : currentValue(element),
      length: currentValue(element).length,
      sensitive,
      tag: element.tagName.toLowerCase(),
      via,
      url: location.href,
    };
  }

  async function press(params) {
    const key = String(params.key ?? '');
    if (!key) throw new PageError('BAD_PARAMS', 'key 不能为空');
    const target = document.activeElement ?? document.body;
    const init = { key, code: key, bubbles: true, cancelable: true };
    target.dispatchEvent(new KeyboardEvent('keydown', init));
    target.dispatchEvent(new KeyboardEvent('keyup', init));
    if (key === 'Enter' && target instanceof HTMLInputElement && target.form) {
      try {
        target.form.requestSubmit();
      } catch {
        /* ignore */
      }
    }
    return { pressed: key, active: target.tagName?.toLowerCase() ?? '', url: location.href };
  }

  function scrollTarget(params) {
    if (params.containerRef) {
      const item = refMap.get(String(params.containerRef));
      if (!item) throw new PageError('TARGET_NOT_FOUND', `找不到容器 ${params.containerRef}`);
      return { element: item.element, container: true };
    }
    if (params.ref) {
      const element = byRef(params.ref);
      element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      return { element: null, container: false };
    }
    return { element: null, container: false };
  }

  async function scroll(params) {
    const target = scrollTarget(params);
    if (params.ref) {
      await raf();
      return { scrolled: { ref: params.ref }, viewport: { width: innerWidth, height: innerHeight } };
    }
    const element = target.container ? target.element : document.scrollingElement ?? document.documentElement;
    const before = { top: element.scrollTop, left: element.scrollLeft };
    const vertical = element === document.scrollingElement || element === document.documentElement;
    const amount = Number(params.amount);
    if (params.to === 'top') element.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    else if (params.to === 'bottom') element.scrollTo({ top: element.scrollHeight, left: element.scrollLeft, behavior: 'instant' });
    else if (params.direction === 'up') element.scrollBy({ top: -(Number.isFinite(amount) ? amount : 0.8) * element.clientHeight, behavior: 'instant' });
    else if (params.direction === 'left') element.scrollBy({ left: -(Number.isFinite(amount) ? amount : 0.8) * element.clientWidth, behavior: 'instant' });
    else if (params.direction === 'right') element.scrollBy({ left: (Number.isFinite(amount) ? amount : 0.8) * element.clientWidth, behavior: 'instant' });
    else element.scrollBy({ top: (Number.isFinite(amount) ? amount : 0.8) * element.clientHeight, behavior: 'instant' });
    await raf();
    const after = {
      top: element.scrollTop,
      left: element.scrollLeft,
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
      atTop: element.scrollTop <= 1,
      atBottom: vertical ? element.scrollTop + element.clientHeight >= element.scrollHeight - 2 : undefined,
    };
    return {
      scrolled: {
        container: target.container,
        before,
        after,
        changed: after.top !== before.top || after.left !== before.left,
      },
      viewport: { width: innerWidth, height: innerHeight },
      document: { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight },
      url: location.href,
    };
  }

  async function scrollToPoint(params) {
    const x = Math.max(0, Number(params.x) || 0);
    const y = Math.max(0, Number(params.y) || 0);
    window.scrollTo({ left: x, top: y, behavior: 'instant' });
    await raf();
    return {
      scroll: { x: window.scrollX, y: window.scrollY },
      viewport: { width: innerWidth, height: innerHeight },
      document: {
        width: document.documentElement.scrollWidth,
        height: document.documentElement.scrollHeight,
      },
    };
  }

  // -------------------------------------------------------------------------
  // Nested expansion (temporary, restored by the SW after the screenshot)

  const expansions = new Map();
  const expansionScrolls = new Map();
  let expansionSeq = 0;
  const MAX_EXPAND = 40;
  const EXPAND_EXCLUDE = new Set(['HTML', 'BODY', 'TEXTAREA', 'SELECT', 'VIDEO', 'AUDIO', 'IFRAME', 'OBJECT', 'EMBED']);
  const EXPAND_SKIP = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'HEAD', 'TITLE']);

  function expandable(element, scope = 'nested') {
    if (!(element instanceof HTMLElement)) return false;
    if (EXPAND_EXCLUDE.has(element.tagName) || EXPAND_SKIP.has(element.tagName)) return false;
    if (scope !== 'all' && scope !== 'page' && isLayoutScroller(element)) return false;
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const vertical = element.scrollHeight > element.clientHeight + 16;
    const horizontal = element.scrollWidth > element.clientWidth + 16;
    if (!vertical && !horizontal) return false;
    return ['auto', 'scroll', 'overlay'].includes(style.overflowY) || ['auto', 'scroll', 'overlay'].includes(style.overflowX);
  }

  async function expandNested(scope = 'nested') {
    const scrollState = [];
    for (const element of document.querySelectorAll('*')) {
      if (
        element.scrollTop ||
        element.scrollLeft ||
        element.scrollHeight > element.clientHeight + 1 ||
        element.scrollWidth > element.clientWidth + 1
      ) {
        scrollState.push({ element, top: element.scrollTop, left: element.scrollLeft });
      }
    }
    const candidates = [];
    for (const element of document.querySelectorAll('*')) {
      if (expandable(element, scope)) candidates.push(element);
    }
    // 页面主区：只展开可视面积最大的滚动容器，避免侧栏把页面撑到几万 px 留白。
    let pageMain = null;
    if (scope === 'page') {
      candidates.sort(
        (a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight,
      );
      pageMain = candidates[0] ?? null;
      candidates.length = 0;
      if (pageMain) candidates.push(pageMain);
    } else {
      // 页面里常有很多小 overflow:auto 装饰层；按内容高度优先，别让侧栏/对话区被 40 个上限挤掉。
      candidates.sort((a, b) => b.scrollHeight - a.scrollHeight);
    }
    const token = `exp${++expansionSeq}`;
    const saved = [];
    const seen = new Set();
    const warnings = [];
    if (scope === 'page' && !pageMain) {
      warnings.push('未找到主滚动区；按整页文档高度截图');
    }
    if (candidates.length > MAX_EXPAND) {
      warnings.push(`只展开前 ${MAX_EXPAND} 个可滚动容器`);
    }
    const remember = (element, contentHeight) => {
      if (!element || seen.has(element)) return;
      seen.add(element);
      const style = getComputedStyle(element);
      const minHeight = Math.max(parseFloat(style.minHeight) || 0, contentHeight);
      saved.push({
        element,
        style: element.getAttribute('style'),
        top: element.scrollTop,
        left: element.scrollLeft,
        marker: element.hasAttribute('data-bvb-expanded'),
      });
      element.setAttribute('data-bvb-expanded', '1');
      element.style.setProperty('overflow', 'visible', 'important');
      element.style.setProperty('overflow-x', 'visible', 'important');
      element.style.setProperty('overflow-y', 'visible', 'important');
      element.style.setProperty('max-height', 'none', 'important');
      element.style.setProperty('height', 'auto', 'important');
      element.style.setProperty('min-height', `${Math.round(minHeight)}px`, 'important');
      element.style.setProperty('contain', 'none', 'important');
    };
    let expandedCount = 0;
    for (const element of candidates.slice(0, MAX_EXPAND)) {
      remember(element, element.scrollHeight);
      expandedCount += 1;
      // 无论 nested 还是 page/all，被展开的滚动区都可能被固定高度的父级裁掉；
      // 只改自身高度不会让文档变高，必须同时把祖先链释放为可增长。
      let parent = element.parentElement;
      let depth = 0;
      while (parent && depth < 12) {
        const style = getComputedStyle(parent);
        const constrained =
          style.overflowY !== 'visible' ||
          style.overflowX !== 'visible' ||
          style.height !== 'auto' ||
          style.maxHeight !== 'none';
        if (constrained) remember(parent, parent.scrollHeight);
        parent = parent.parentElement;
        depth += 1;
      }
    }
    expansions.set(token, saved);
    expansionScrolls.set(token, scrollState);
    await raf();
    await raf();
    return {
      token,
      scope,
      expanded: expandedCount,
      warnings,
      documentWidth: Math.max(document.documentElement.scrollWidth, innerWidth),
      documentHeight: Math.max(document.documentElement.scrollHeight, innerHeight),
    };
  }

  function restoreNested(token) {
    const saved = expansions.get(token);
    if (!saved) return { restored: false };
    for (const item of saved) {
      if (!item.element.isConnected) continue;
      if (item.style === null) item.element.removeAttribute('style');
      else item.element.setAttribute('style', item.style);
      if (!item.marker) item.element.removeAttribute('data-bvb-expanded');
      item.element.scrollTop = item.top;
      item.element.scrollLeft = item.left;
    }
    for (const item of expansionScrolls.get(token) ?? []) {
      if (!item.element.isConnected) continue;
      item.element.scrollTop = item.top;
      item.element.scrollLeft = item.left;
    }
    expansions.delete(token);
    expansionScrolls.delete(token);
    return { restored: true, count: saved.length };
  }

  const COMPOSER_EDITABLE_SELECTOR = [
    'textarea:not([disabled]):not([readonly])',
    'input:not([type="hidden"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="checkbox"]):not([type="radio"]):not([disabled]):not([readonly])',
    '[contenteditable]:not([contenteditable="false"]):not([aria-disabled="true"])',
    '[role="textbox"]:not([aria-disabled="true"])',
  ].join(',');

  function isRenderedEditable(element) {
    if (!(element instanceof HTMLElement) || !element.matches(COMPOSER_EDITABLE_SELECTOR)) return false;
    if (element.disabled || element.readOnly) return false;
    if (element.closest('[inert], [aria-hidden="true"]')) return false;
    if (typeof element.checkVisibility === 'function') {
      if (!element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    }
    const rect = element.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    const style = getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
  }

  function viewportAnchor(element) {
    let node = element;
    while (node && node !== document.documentElement) {
      const position = getComputedStyle(node).position;
      if (position === 'fixed' || position === 'sticky') return node;
      node = node.parentElement;
    }
    return null;
  }

  function composerHostFor(editable, anchor) {
    const semantic = editable.closest('form, [role="form"], [role="search"], [role="group"]');
    if (semantic && (!anchor || anchor.contains(semantic))) return semantic;
    // 没有语义 form 时，优先钉最近的、尺寸像输入区的 fixed/sticky 外壳；
    // 不要把输入框从中钉到页底，否则内部固定工具条会各自再钉一次。
    let node = editable.parentElement;
    while (node && node !== document.body) {
      const style = getComputedStyle(node);
      if (style.position === 'fixed' || style.position === 'sticky') {
        const rect = node.getBoundingClientRect();
        if (
          rect.width >= 12 &&
          rect.height >= 12 &&
          rect.width <= innerWidth * 0.8 &&
          rect.height <= innerHeight * 0.45
        ) {
          return node;
        }
      }
      node = node.parentElement;
    }
    return editable;
  }

  function collectViewportComposers() {
    const found = [];
    const seenHosts = new Set();
    for (const editable of document.querySelectorAll(COMPOSER_EDITABLE_SELECTOR)) {
      if (!isRenderedEditable(editable)) continue;
      const anchor = viewportAnchor(editable);
      if (!anchor) continue;
      const host = composerHostFor(editable, anchor);
      if (seenHosts.has(host)) continue;
      seenHosts.add(host);
      const rect = host.getBoundingClientRect();
      if (rect.width < 12 || rect.height < 12) continue;
      found.push({
        host,
        editable,
        anchor,
        rect,
        name: editable.getAttribute('placeholder') || editable.getAttribute('aria-label') || '',
      });
    }
    return found;
  }

  function edgeForComposer(rect) {
    const threshold = Math.max(80, Math.min(innerWidth, innerHeight) * 0.3);
    const top = rect.top;
    const bottom = innerHeight - rect.bottom;
    if (Math.min(top, bottom) <= threshold) return top <= bottom ? 'top' : 'bottom';
    if (rect.width >= innerWidth * 0.6) return null;
    const left = rect.left;
    const right = innerWidth - rect.right;
    if (Math.min(left, right) <= threshold) return left <= right ? 'left' : 'right';
    return null;
  }

  function inspectComposers() {
    const candidates = collectViewportComposers();
    return {
      count: candidates.length,
      candidates: candidates.map((item) => ({
        tag: item.host.tagName.toLowerCase(),
        name: item.name,
        rect: {
          x: Math.round(item.rect.left),
          y: Math.round(item.rect.top),
          width: Math.round(item.rect.width),
          height: Math.round(item.rect.height),
        },
      })),
    };
  }


  const fixedCaptures = new Map();
  let fixedSeq = 0;

  // Full-page CDP tiles draw position:fixed/sticky elements once per tile.
  // Pin them into the document before tiling, restore afterwards.
  function prepareFullCapture(options = {}) {
    const chrome = options.chrome === 'frame' ? 'frame' : 'content';
    const stitch = options.stitch === true;
    const token = `fx${++fixedSeq}-${Date.now()}`;
    const saved = [];
    const overlays = [];
    const seen = new Set();
    const handled = new Set();
    const composerSelector = typeof options.composerSelector === 'string' ? options.composerSelector : '';
    const composerCandidates = collectViewportComposers();
    const candidateHosts = new Set(composerCandidates.map((item) => item.host));
    let composerHost = null;
    let composerSource = 'auto';
    if (composerSelector) {
      const selected = document.querySelector(composerSelector);
      if (
        selected instanceof HTMLElement &&
        (isRenderedEditable(selected) || selected.querySelector(COMPOSER_EDITABLE_SELECTOR))
      ) {
        composerHost = isRenderedEditable(selected)
          ? composerHostFor(selected, viewportAnchor(selected))
          : selected;
        composerSource = 'selector';
      }
    }
    if (!composerHost && composerCandidates.length === 1) {
      composerHost = composerCandidates[0].host;
    }
    const composerUncertain = !composerHost && composerCandidates.length !== 1;

    const hasScrollableAncestor = (element) => {
      let parent = element.parentElement;
      while (parent && parent !== document.body) {
        const style = getComputedStyle(parent);
        if (/(auto|scroll|overlay)/.test(`${style.overflowX} ${style.overflowY}`)) return true;
        parent = parent.parentElement;
      }
      return false;
    };
    const docHeight = () =>
      Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0, innerHeight);
    const docWidth = () =>
      Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth || 0, innerWidth);
    const save = (element) => {
      if (seen.has(element)) return false;
      seen.add(element);
      handled.add(element);
      saved.push({ element, style: element.getAttribute('style') });
      return true;
    };
    const record = (role, action, element, rect) => {
      overlays.push({
        role,
        action,
        tag: element.tagName.toLowerCase(),
        rect: { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) },
      });
    };
    const hide = (role, element, rect) => {
      if (!save(element)) return;
      element.style.setProperty('display', 'none', 'important');
      record(role, 'hide', element, rect);
    };
    const pin = (role, element, rect, edge) => {
      if (!save(element)) return;
      const width = Math.max(12, Math.min(rect.width, innerWidth));
      const x = Math.max(0, Math.min(rect.left + window.scrollX, innerWidth - width));
      const block = element.offsetParent;
      const blockRect = block?.getBoundingClientRect();
      const offsetX = blockRect ? blockRect.left + window.scrollX : 0;
      const offsetY = blockRect ? blockRect.top + window.scrollY : 0;
      const targetY = edge === 'bottom' ? Math.max(0, docHeight() - rect.height) : 0;
      const targetX =
        edge === 'left' ? 0 : edge === 'right' ? Math.max(0, docWidth() - width) : x;
      element.style.setProperty('position', 'absolute', 'important');
      element.style.setProperty('right', 'auto', 'important');
      element.style.setProperty('bottom', 'auto', 'important');
      element.style.setProperty('width', `${width}px`, 'important');
      element.style.setProperty('height', `${rect.height}px`, 'important');
      element.style.setProperty('z-index', '2147482000', 'important');
      element.style.setProperty('top', `${Math.max(0, targetY - offsetY)}px`, 'important');
      element.style.setProperty('left', `${Math.max(0, targetX - offsetX)}px`, 'important');
      record(role, `pin-${edge}`, element, rect);
    };
    const collect = (root, out) => {
      for (const element of root.querySelectorAll('*')) {
        out.push(element);
        if (element.shadowRoot) collect(element.shadowRoot, out);
      }
    };
    const elements = [];
    collect(document, elements);
    for (const element of elements) {
      if (!(element instanceof HTMLElement)) continue;
      if (element.closest('#sighthand-overlay-root')) continue;
      const style = getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
      if (!stitch && style.position === 'sticky' && hasScrollableAncestor(element)) continue;
      let ancestor = element.parentElement;
      let insideHandled = false;
      while (ancestor && ancestor !== document.body) {
        if (handled.has(ancestor)) {
          insideHandled = true;
          break;
        }
        ancestor = ancestor.parentElement;
      }
      if (insideHandled) continue;
      const isComposer = element === composerHost;
      const rect = element.getBoundingClientRect();
      if (rect.width < 12 || rect.height < 12) continue;
      let effectiveZIndex = 0;
      for (let node = element; node && node !== document.body; node = node.parentElement) {
        const z = Number.parseInt(getComputedStyle(node).zIndex, 10);
        if (Number.isFinite(z)) effectiveZIndex = Math.max(effectiveZIndex, z);
      }
      const edgeAnchored =
        rect.left <= 16 ||
        rect.top <= 16 ||
        rect.right >= innerWidth - 16 ||
        rect.bottom >= innerHeight - 16;
      const floatingLook =
        style.boxShadow !== 'none' || Number.parseFloat(style.borderRadius) > 0;
      // 绝对定位的浮层（例如邮箱的 AI 总结卡片）不属于 fixed/sticky，但同样会
      // 出现在视口 UI 层。只接受“小面板 + 浮层外观 + 高层级或贴视口边缘”的元素，
      // 避免把普通 absolute 布局列当成浮层隐藏。
      const absoluteOverlay =
        style.position === 'absolute' &&
        rect.width >= 24 &&
        rect.height >= 24 &&
        rect.width <= innerWidth * 0.85 &&
        rect.height <= innerHeight * 0.9 &&
        (overlayRole || (floatingLook && (effectiveZIndex >= 50 || edgeAnchored)));
      const candidate =
        style.position === 'fixed' ||
        style.position === 'sticky' ||
        isComposer ||
        candidateHosts.has(element) ||
        absoluteOverlay;
      if (!candidate) continue;
      if (composerUncertain && candidateHosts.has(element)) {
        hide('composer-uncertain', element, rect);
        continue;
      }
      const isRoot = element === document.documentElement || element === document.body;
      const hasExpanded =
        element.hasAttribute('data-bvb-expanded') ||
        Boolean(element.querySelector('[data-bvb-expanded]'));
      if (isRoot) {
        if (!save(element)) continue;
        element.style.setProperty('position', 'absolute', 'important');
        element.style.setProperty('top', '0px', 'important');
        element.style.setProperty('left', '0px', 'important');
        element.style.setProperty('width', `${docWidth()}px`, 'important');
        element.style.setProperty('height', 'auto', 'important');
        element.style.setProperty('min-height', `${docHeight()}px`, 'important');
        element.style.setProperty('max-height', 'none', 'important');
        element.style.setProperty('overflow', 'visible', 'important');
        element.style.setProperty('right', 'auto', 'important');
        element.style.setProperty('bottom', 'auto', 'important');
        record('root', 'normalize-root', element, rect);
        continue;
      }
      if (hasExpanded) continue;
      const modal =
        (element.tagName === 'DIALOG' ||
          element.matches('[role="dialog"], [aria-modal="true"]')) &&
        rect.width >= innerWidth * 0.4 &&
        rect.height >= innerHeight * 0.3;
      const top =
        rect.top <= Math.max(64, innerHeight * 0.12) &&
        rect.width >= innerWidth * 0.45 &&
        rect.height <= innerHeight * 0.25;
      const side =
        (rect.left <= 8 || rect.right >= innerWidth - 8) && rect.height >= innerHeight * 0.35;
      const anchored = style.position === 'fixed' || style.position === 'sticky';
      const bottom =
        anchored &&
        rect.top < innerHeight &&
        rect.top + rect.height >= innerHeight - 12 &&
        rect.height <= innerHeight * 0.6;
      const largePane = rect.width >= innerWidth * 0.6 && rect.height >= innerHeight * 0.6;
      if (largePane && !modal) continue;
      // sticky 只可能是视口 UI 的三种形态：顶栏、侧栏、底栏。其它 sticky 是内容列
      // （如 B 站视频页的左右两栏），在 content 模式下不能当浮层隐藏，否则整页图会空白。
      if (style.position === 'sticky' && !top && !side && !bottom && !isComposer) continue;
      const composerEdge = isComposer ? edgeForComposer(rect) : null;
      if (modal) {
        hide('modal', element, rect);
      } else if (absoluteOverlay && style.position !== 'fixed' && style.position !== 'sticky') {
        hide('floating', element, rect);
      } else if (chrome === 'content') {
        hide(isComposer ? 'composer' : top ? 'top' : side ? 'side' : bottom ? 'bottom' : 'floating', element, rect);
      } else if (isComposer) {
        if (composerEdge) pin('composer', element, rect, composerEdge);
        else hide('composer-floating', element, rect);
      } else if (bottom) {
        pin('bottom', element, rect, 'bottom');
      } else if (top) {
        pin('top', element, rect, 'top');
      } else if (side) {
        pin('side', element, rect, rect.left <= 8 ? 'left' : 'right');
      } else {
        hide('floating', element, rect);
      }
    }
    fixedCaptures.set(token, saved);
    return {
      token,
      count: saved.length,
      chrome,
      overlays,
      composer: {
        source: composerSource,
        selected: composerHost ? true : false,
        candidates: composerCandidates.length,
        uncertain: composerUncertain,
      },
    };
  }

  function restoreFullCapture(token) {
    const saved = fixedCaptures.get(token);
    if (!saved) return { restored: false };
    for (const item of saved) {
      if (!item.element.isConnected) continue;
      if (item.style === null) item.element.removeAttribute('style');
      else item.element.setAttribute('style', item.style);
    }
    fixedCaptures.delete(token);
    return { restored: true, count: saved.length };
  }

  function clearComposerMarker() {
    let count = 0;
    for (const element of document.querySelectorAll('[data-sighthand-ax-composer]')) {
      element.removeAttribute('data-sighthand-ax-composer');
      count += 1;
    }
    return { cleared: count };
  }

  function pageMetrics() {
    return {
      dpr: window.devicePixelRatio || 1,
      width: Math.max(document.documentElement.scrollWidth, innerWidth),
      height: Math.max(document.documentElement.scrollHeight, innerHeight),
    };
  }

  let composerPickerCleanup = null;
  let subtitlePicker = null;

  function selectorForElement(element, options = {}) {
    if (!(element instanceof Element)) return '';
    const unique = (selector) => {
      try {
        return document.querySelectorAll(selector).length === 1 && document.querySelector(selector) === element;
      } catch {
        return false;
      }
    };
    if (element.id) {
      const selector = `#${CSS.escape(element.id)}`;
      if (unique(selector)) return selector;
    }
    for (const attribute of ['data-testid', 'data-test', 'data-qa', 'name']) {
      const value = element.getAttribute(attribute);
      if (!value) continue;
      const selector = `${element.tagName.toLowerCase()}[${attribute}="${CSS.escape(value)}"]`;
      if (unique(selector)) return selector;
    }
    const parts = [];
    let node = element;
    while (node && node.nodeType === 1 && node !== document.documentElement) {
      let part = node.tagName.toLowerCase();
      if (node.id) {
        part = `#${CSS.escape(node.id)}`;
        parts.unshift(part);
        break;
      }
      const parent = node.parentElement;
      if (parent) {
        const siblings = [...parent.children].filter((item) => item.tagName === node.tagName);
        if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      node = parent;
      if (parts.length >= 8) break;
    }
    const selector = parts.join(' > ');
    if (unique(selector)) return selector;
    // 字幕层经常被框架复制出隐藏副本；允许保存非唯一路径，
    // 读取时再按可见性挑第一个，避免用户选中后拿不到任何选择器。
    return options.allowNonUnique ? selector : '';
  }

  function pickComposer() {
    if (composerPickerCleanup) composerPickerCleanup();
    return new Promise((resolve) => {
      const root = document.createElement('div');
      root.id = 'sighthand-overlay-root';
      root.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
      const outline = document.createElement('div');
      outline.style.cssText =
        'position:fixed;display:none;pointer-events:none;border:2px solid #34d399;border-radius:4px;box-shadow:0 0 0 1px rgba(0,0,0,.55);';
      const hint = document.createElement('div');
      hint.textContent = '点击要钉住的输入框，Esc 取消';
      hint.style.cssText =
        'position:fixed;left:50%;top:16px;transform:translateX(-50%);padding:8px 12px;border-radius:8px;background:#111827;color:#f9fafb;font:13px/1.4 system-ui,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.35);';
      root.append(outline, hint);
      document.documentElement.append(root);

      let target = null;
      const move = (event) => {
        const element = document.elementFromPoint(event.clientX, event.clientY);
        if (!element || root.contains(element)) return;
        target = element;
        const rect = element.getBoundingClientRect();
        outline.style.display = 'block';
        outline.style.left = `${rect.left}px`;
        outline.style.top = `${rect.top}px`;
        outline.style.width = `${rect.width}px`;
        outline.style.height = `${rect.height}px`;
      };
      const cleanup = () => {
        window.removeEventListener('mousemove', move, true);
        window.removeEventListener('click', click, true);
        window.removeEventListener('keydown', key, true);
        root.remove();
        composerPickerCleanup = null;
      };
      const finish = (result) => {
        cleanup();
        resolve(result);
      };
      const click = (event) => {
        event.preventDefault();
        event.stopPropagation();
        const element = document.elementFromPoint(event.clientX, event.clientY) ?? target;
        if (!element || root.contains(element)) return;
        const editable = element.closest(COMPOSER_EDITABLE_SELECTOR) || element;
        const selector = selectorForElement(editable);
        finish({
          selector,
          tag: editable.tagName.toLowerCase(),
          text: (editable.getAttribute('placeholder') || editable.getAttribute('aria-label') || '').slice(0, 80),
        });
      };
      const key = (event) => {
        if (event.key === 'Escape') finish({ cancelled: true });
      };
      composerPickerCleanup = () => finish({ cancelled: true });
      window.addEventListener('mousemove', move, true);
      window.addEventListener('click', click, true);
      window.addEventListener('keydown', key, true);
    });
  }

  function pickSubtitle() {
    if (composerPickerCleanup) composerPickerCleanup();
    return new Promise((resolve) => {
      const root = document.createElement('div');
      root.id = 'sighthand-overlay-root';
      root.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
      const outline = document.createElement('div');
      outline.style.cssText =
        'position:fixed;display:none;pointer-events:none;border:2px solid #fbbf24;border-radius:4px;box-shadow:0 0 0 1px rgba(0,0,0,.55);';
      const hint = document.createElement('div');
      hint.textContent = '移动到字幕容器上，↑/↓ 切换候选，Enter 或下方按钮确认，Esc 取消';
      hint.style.cssText =
        'position:fixed;left:50%;top:16px;transform:translateX(-50%);padding:8px 12px;border-radius:8px;background:#111827;color:#f9fafb;font:13px/1.4 system-ui,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.35);';
      const controls = document.createElement('div');
      controls.style.cssText =
        'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);display:flex;gap:8px;pointer-events:auto;';
      const control = (label, action) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.style.cssText =
          'padding:8px 14px;border:1px solid rgba(255,255,255,.25);border-radius:8px;background:#111827;color:#f9fafb;font:13px/1.2 system-ui,sans-serif;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.35);';
        button.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          action();
        });
        return button;
      };
      let target = null;
      let candidates = [];
      let candidateIndex = 0;
      const showCandidate = () => {
        if (!candidates.length) {
          target = null;
          outline.style.display = 'none';
          return;
        }
        candidateIndex = (candidateIndex + candidates.length) % candidates.length;
        target = candidates[candidateIndex];
        const rect = target.getBoundingClientRect();
        outline.style.display = 'block';
        outline.style.left = `${rect.left}px`;
        outline.style.top = `${rect.top}px`;
        outline.style.width = `${rect.width}px`;
        outline.style.height = `${rect.height}px`;
        hint.textContent = `已选候选 ${candidateIndex + 1}/${candidates.length}；用下方按钮切换或确认；Esc 取消`;
      };
      const cycle = (delta) => {
        if (!candidates.length) return;
        candidateIndex += delta;
        showCandidate();
      };
      const pick = () => {
        const element = target ?? candidates[0];
        if (!element || root.contains(element)) return;
        finish({
          selector: selectorForElement(element, { allowNonUnique: true }),
          tag: element.tagName.toLowerCase(),
          text: (element.innerText || element.textContent || '').trim().slice(0, 80),
        });
      };
      controls.append(
        control('上一个候选', () => cycle(-1)),
        control('下一个候选', () => cycle(1)),
        control('确认选择', pick),
        control('取消', () => finish({ cancelled: true })),
      );
      root.append(outline, hint, controls);
      document.documentElement.append(root);

      const move = (event) => {
        // 字幕常被播放器控制条/透明遮罩盖住，按堆叠顺序保留所有候选；
        // 默认选最上层，用户可用 ↑/↓ 或页面按钮穿透到底下的字幕容器。
        if (root.contains(event.target)) return;
        candidates = document
          .elementsFromPoint(event.clientX, event.clientY)
          .filter((element) => element && !root.contains(element));
        candidateIndex = 0;
        showCandidate();
      };
      const cleanup = () => {
        window.removeEventListener('mousemove', move, true);
        window.removeEventListener('click', click, true);
        window.removeEventListener('keydown', key, true);
        root.remove();
        composerPickerCleanup = null;
        subtitlePicker = null;
      };
      const finish = (result) => {
        cleanup();
        resolve(result);
      };
      const click = (event) => {
        if (root.contains(event.target)) {
          event.stopPropagation();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (!candidates.length) {
          candidates = document
            .elementsFromPoint(event.clientX, event.clientY)
            .filter((element) => element && !root.contains(element));
          candidateIndex = 0;
        }
        pick();
      };
      const key = (event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          finish({ cancelled: true });
          return;
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          if (!candidates.length) return;
          event.preventDefault();
          cycle(event.key === 'ArrowDown' ? 1 : -1);
          return;
        }
        if (event.key === 'Enter') {
          event.preventDefault();
          pick();
        }
      };
      composerPickerCleanup = () => finish({ cancelled: true });
      window.addEventListener('mousemove', move, true);
      window.addEventListener('click', click, true);
      window.addEventListener('keydown', key, true);
      subtitlePicker = {
        cycle: (delta) => {
          cycle(Number(delta) || 0);
          return {
            active: true,
            count: candidates.length,
            index: candidates.length ? candidateIndex : -1,
            text: target ? (target.innerText || target.textContent || '').trim().slice(0, 80) : '',
          };
        },
        confirm: () => {
          pick();
          return { active: true };
        },
        cancel: () => {
          finish({ cancelled: true });
          return { active: true };
        },
      };
    });
  }

  async function primePage(options = {}) {
    const originalX = window.scrollX;
    const originalY = window.scrollY;
    const maxSteps = Math.max(4, Math.min(60, Number(options.maxSteps) || 32));
    const stepDelay = Math.max(120, Math.min(800, Number(options.stepDelay) || 350));
    const step = Math.max(240, Math.floor(innerHeight * 0.8));
    let steps = 0;
    let y = 0;
    while (steps < maxSteps) {
      window.scrollTo({ left: 0, top: y, behavior: 'instant' });
      await sleep(stepDelay);
      steps += 1;
      const height = Math.max(
        document.documentElement.scrollHeight,
        document.body?.scrollHeight || 0,
        innerHeight,
      );
      if (y + innerHeight >= height - 2) break;
      y = Math.min(height - innerHeight, y + step);
    }
    // 到底后再停一拍，让随滚动进入视口的动画/图片有时间完成首帧。
    const pendingImages = [...document.images].filter((img) => !img.complete).slice(0, 40);
    if (pendingImages.length) {
      await Promise.race([
        Promise.all(
          pendingImages.map(
            (img) =>
              new Promise((resolve) => {
                img.addEventListener('load', resolve, { once: true });
                img.addEventListener('error', resolve, { once: true });
              }),
          ),
        ),
        sleep(800),
      ]);
    }
    await sleep(500);
    window.scrollTo({ left: originalX, top: originalY, behavior: 'instant' });
    await raf();
    await sleep(250);

    let animations = 0;
    try {
      const finite = document.getAnimations().filter((animation) => {
        try {
          const timing = animation.effect?.getComputedTiming?.();
          return timing && Number.isFinite(timing.endTime);
        } catch {
          return false;
        }
      });
      animations = finite.length;
      if (animations) {
        await Promise.race([
          Promise.all(finite.map((animation) => animation.finished.catch(() => null))),
          sleep(1200),
        ]);
      }
    } catch {
      /* 动画 API 不可用不影响截图 */
    }
    return {
      steps,
      animations,
      documentHeight: Math.max(document.documentElement.scrollHeight, innerHeight),
      scroll: { x: originalX, y: originalY },
    };
  }

  async function mediaFrame(message) {
    let item = refMap.get(String(message.mediaId ?? 'm1'));
    if (!item || item.tag !== 'video') {
      item = [...refMap.values()].find((entry) => entry.tag === 'video') ?? null;
    }
    if (!item) {
      throw new PageError('MEDIA_NO_SOURCE', '页面里没有可见的 video 元素', '先 browser_media action=info');
    }
    const video = item.element;
    const at = Number(message.at);
    if (Number.isFinite(at) && at >= 0) {
      const duration = Number.isFinite(video.duration) ? video.duration : null;
      const target = duration ? Math.min(at, Math.max(0, duration - 0.05)) : at;
      try {
        video.currentTime = target;
        await Promise.race([
          new Promise((resolve) => {
            video.addEventListener('seeked', resolve, { once: true });
            video.addEventListener('loadeddata', resolve, { once: true });
          }),
          sleep(1200),
        ]);
      } catch {
        /* seek 失败也继续截当前帧 */
      }
    }
    video.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const rect = video.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 20) {
      throw new PageError('MEDIA_FRAME_FAILED', '视频区域太小，无法取帧', '先让视频进入视口或放大');
    }
    return {
      media: {
        ref: item.ref,
        src: video.currentSrc || video.src || undefined,
        duration: Number.isFinite(video.duration) ? video.duration : undefined,
        currentTime: Number.isFinite(video.currentTime) ? video.currentTime : 0,
        paused: Boolean(video.paused),
      },
      rect: {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
      },
      pageRect: {
        x: rect.x + window.scrollX,
        y: rect.y + window.scrollY,
        width: rect.width,
        height: rect.height,
      },
      scroll: { x: window.scrollX, y: window.scrollY },
      dpr: window.devicePixelRatio || 1,
    };
  }

  function mediaItem(message) {
    let item = refMap.get(String(message.mediaId ?? 'm1'));
    if (!item || (item.tag !== 'video' && item.tag !== 'audio')) {
      item = [...refMap.values()].find((entry) => entry.tag === 'video' || entry.tag === 'audio') ?? null;
    }
    if (!item) {
      throw new PageError('MEDIA_NO_SOURCE', '页面里没有可见的媒体元素', '先 browser_media action=info');
    }
    return item;
  }

  async function mediaBox(message) {
    const item = mediaItem(message);
    const element = item.element;
    element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const rect = element.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 20) {
      throw new PageError('MEDIA_FRAME_FAILED', '媒体区域太小，无法定位', '先让媒体进入视口或放大');
    }
    return {
      media: { id: item.ref, ref: item.ref, kind: item.tag },
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      pageRect: {
        x: rect.x + window.scrollX,
        y: rect.y + window.scrollY,
        width: rect.width,
        height: rect.height,
      },
      scroll: { x: window.scrollX, y: window.scrollY },
      dpr: window.devicePixelRatio || 1,
    };
  }

  function mediaControls(message) {
    const item = mediaItem(message);
    const video = item.element;
    let scope = video.parentElement;
    let best = null;
    // 从 video 向上找“最近的、包含至少两个控件”的容器；不要退到整页。
    for (let node = video.parentElement, depth = 0; node && depth < 8; node = node.parentElement, depth += 1) {
      const count = node.querySelectorAll(
        'button,[role="button"],[role="slider"],[role="switch"]',
      ).length;
      if (count >= 2) {
        best = node;
        break;
      }
    }
    scope = best || scope || document.body;
    const controls = [];
    const seen = new Set();
    const nodes = scope.querySelectorAll(
      'button,[role="button"],[role="slider"],[role="switch"]',
    );
    for (const element of nodes) {
      if (controls.length >= 40) break;
      if (!(element instanceof Element) || element === video) continue;
      if (seen.has(element)) continue;
      if (!visible(element)) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width < 8 || rect.height < 8) continue;
      const name = accessibleName(element).slice(0, 80) || element.getAttribute('title') || '';
      if (!name) continue;
      seen.add(element);
      const ref = registerRef(element, 'e');
      controls.push({
        ref: ref.ref,
        name,
        role: roleOf(element),
        tag: element.tagName.toLowerCase(),
        rect: rectOf(element),
      });
    }
    // 控制条里不全是 role=button：例如 B 站“字幕”是 generic。
    // 同一行按钮的兄弟节点补进来，避免漏掉无 role 的播放器控件。
    const buttonParents = new Set(
      [...seen].map((element) => element.parentElement).filter(Boolean),
    );
    for (const parent of buttonParents) {
      for (const element of parent.children) {
        if (controls.length >= 40) break;
        if (!(element instanceof Element) || element === video || seen.has(element)) continue;
        if (element.querySelector('button,[role="button"]')) continue;
        if (!visible(element)) continue;
        const rect = element.getBoundingClientRect();
        if (rect.width < 8 || rect.height < 8) continue;
        const name = accessibleName(element).slice(0, 80) || element.getAttribute('title') || '';
        if (!name || name.length > 40) continue;
        seen.add(element);
        const ref = registerRef(element, 'e');
        controls.push({
          ref: ref.ref,
          name,
          role: roleOf(element),
          tag: element.tagName.toLowerCase(),
          rect: rectOf(element),
        });
      }
    }
    const scopeRect = scope.getBoundingClientRect();
    return {
      media: {
        id: item.ref,
        ref: item.ref,
        kind: item.tag,
        src: video.currentSrc || video.src || undefined,
        duration: Number.isFinite(video.duration) ? video.duration : undefined,
        paused: Boolean(video.paused),
      },
      player: {
        tag: scope.tagName.toLowerCase(),
        rect: {
          x: scopeRect.x,
          y: scopeRect.y,
          width: scopeRect.width,
          height: scopeRect.height,
        },
      },
      controls,
      count: controls.length,
      dpr: window.devicePixelRatio || 1,
    };
  }

  function mediaCaptions(message) {
    const item = mediaItem(message);
    const video = item.element;
    const selector = String(message.selector ?? '').trim();
    if (selector) {
      let matches = [];
      try {
        matches = [...document.querySelectorAll(selector)];
      } catch {
        throw new PageError('BAD_PARAMS', `字幕层选择器无效：${selector}`);
      }
      const visible = (element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      };
      const root = matches.find(visible) ?? matches[0] ?? null;
      if (!root) {
        throw new PageError('MEDIA_NO_SOURCE', `没有找到字幕层：${selector}`);
      }
      const text = (root.innerText || root.textContent || '').replace(/\s+\n/g, '\n').trim();
      return {
        media: {
          id: item.ref,
          ref: item.ref,
          kind: item.tag,
          duration: Number.isFinite(video.duration) ? video.duration : undefined,
        },
        source: 'selector',
        selector,
        text,
        tracks: [],
        cues: [],
      };
    }
    const tracks = [];
    const cues = [];
    for (const track of [...(video.textTracks || [])]) {
      const trackCues = [];
      try {
        for (const cue of [...(track.cues || [])]) {
          const text = String(cue.text ?? '').trim();
          if (!text) continue;
          trackCues.push({
            start: Number(cue.startTime),
            end: Number(cue.endTime),
            text,
          });
        }
      } catch {
        /* cue list can be unavailable for cross-origin tracks */
      }
      tracks.push({
        kind: track.kind,
        label: track.label,
        language: track.language,
        mode: track.mode,
        cues: trackCues,
      });
      cues.push(...trackCues);
    }
    return {
      media: {
        id: item.ref,
        ref: item.ref,
        kind: item.tag,
        duration: Number.isFinite(video.duration) ? video.duration : undefined,
      },
      source: 'track',
      text: cues.map((cue) => cue.text).join('\n'),
      tracks,
      cues,
    };
  }

  const ANNOTATION_ROOT_ID = 'sighthand-annotation-root';

  function clearAnnotations() {
    const root = document.getElementById(ANNOTATION_ROOT_ID);
    if (root) root.remove();
    return { cleared: Boolean(root) };
  }

  function annotate(message) {
    clearAnnotations();
    const mode = String(message.annotate ?? 'auto');
    if (mode === 'none') return { annotated: false, marks: 0, grid: false };
    const wantMarks = mode === 'marks' || mode === 'both' || mode === 'auto';
    const wantGrid = mode === 'grid' || mode === 'both';
    const coordinateSpace = message.coordinateSpace === 'document' ? 'document' : 'viewport';
    const refs = Array.isArray(message.refs) ? message.refs : [];
    const scroll = {
      x: Number(message.scroll?.x) || window.scrollX || 0,
      y: Number(message.scroll?.y) || window.scrollY || 0,
    };
    const viewport = {
      width: Math.max(1, Number(message.viewport?.width) || window.innerWidth || 1),
      height: Math.max(1, Number(message.viewport?.height) || window.innerHeight || 1),
    };
    const doc = {
      width: Math.max(
        document.documentElement?.scrollWidth || 0,
        document.body?.scrollWidth || 0,
        viewport.width,
      ),
      height: Math.max(
        document.documentElement?.scrollHeight || 0,
        document.body?.scrollHeight || 0,
        viewport.height,
      ),
    };
    const root = document.createElement('div');
    root.id = ANNOTATION_ROOT_ID;
    root.setAttribute('aria-hidden', 'true');
    const style = root.style;
    style.position = coordinateSpace === 'document' ? 'absolute' : 'fixed';
    style.left = '0';
    style.top = '0';
    style.width = `${coordinateSpace === 'document' ? doc.width : viewport.width}px`;
    style.height = `${coordinateSpace === 'document' ? doc.height : viewport.height}px`;
    style.zIndex = '2147483647';
    style.pointerEvents = 'none';
    style.overflow = 'hidden';
    style.contain = 'layout style paint';

    const add = (element) => {
      root.appendChild(element);
      return element;
    };
    const positionOf = (rect) => {
      if (coordinateSpace === 'document') {
        return { x: Number(rect.x) + scroll.x, y: Number(rect.y) + scroll.y };
      }
      return { x: Number(rect.x), y: Number(rect.y) };
    };

    if (wantGrid) {
      for (let percent = 10; percent < 100; percent += 10) {
        const vertical = add(document.createElement('div'));
        vertical.style.position = 'absolute';
        vertical.style.left = `${percent}%`;
        vertical.style.top = '0';
        vertical.style.width = '1px';
        vertical.style.height = '100%';
        vertical.style.background = 'rgba(255, 82, 82, .55)';
        const horizontal = add(document.createElement('div'));
        horizontal.style.position = 'absolute';
        horizontal.style.left = '0';
        horizontal.style.top = `${percent}%`;
        horizontal.style.width = '100%';
        horizontal.style.height = '1px';
        horizontal.style.background = 'rgba(255, 82, 82, .55)';
        const label = add(document.createElement('div'));
        label.textContent = `${percent}`;
        label.style.position = 'absolute';
        label.style.left = `calc(${percent}% + 3px)`;
        label.style.top = '3px';
        label.style.font = '10px/1.2 ui-monospace, monospace';
        label.style.color = 'rgba(255, 82, 82, .95)';
        label.style.textShadow = '0 1px 2px rgba(0,0,0,.65)';
      }
    }

    let marks = 0;
    if (wantMarks) {
      for (const ref of refs) {
        const rect = ref?.rect;
        if (!rect || !(Number(rect.width) > 0) || !(Number(rect.height) > 0)) continue;
        const point = positionOf(rect);
        if (coordinateSpace === 'document') {
          if (point.y + Number(rect.height) < 0 || point.y > doc.height) continue;
        } else if (
          point.x + Number(rect.width) < 0 ||
          point.y + Number(rect.height) < 0 ||
          point.x > viewport.width ||
          point.y > viewport.height
        ) {
          continue;
        }
        if (marks >= 200) break;
        const badge = add(document.createElement('div'));
        const number = String(ref.ref ?? '').replace(/^e/, '') || String(marks + 1);
        badge.textContent = number;
        badge.style.position = 'absolute';
        badge.style.left = `${point.x}px`;
        badge.style.top = `${point.y}px`;
        badge.style.transform = 'translate(-50%, -50%)';
        badge.style.minWidth = '14px';
        badge.style.height = '14px';
        badge.style.padding = '0 2px';
        badge.style.borderRadius = '3px';
        badge.style.background = 'rgba(0, 229, 255, .9)';
        badge.style.color = '#001418';
        badge.style.font = 'bold 9px/14px ui-monospace, monospace';
        badge.style.textAlign = 'center';
        badge.style.boxShadow = '0 1px 2px rgba(0,0,0,.55)';
        marks += 1;
      }
    }

    if (root.childElementCount) document.documentElement.appendChild(root);
    return { annotated: root.isConnected, marks, grid: wantGrid, mode, coordinateSpace };
  }

  function handle(message) {
    switch (message.command) {
      case 'annotate':
        return annotate(message);
      case 'clearAnnotations':
        return clearAnnotations();
      case 'snapshot':
        return snapshot();
      case 'mediaFrame':
        return mediaFrame(message);
      case 'mediaCaptions':
        return mediaCaptions(message);
      case 'mediaBox':
        return mediaBox(message);
      case 'mediaControls':
        return mediaControls(message);
      case 'click':
        return click(message);
      case 'pointer':
        return pointerAction(message);
      case 'locate':
        return locate(message);
      case 'type':
        return type(message);
      case 'readValue':
        return readValue(message);
      case 'press':
        return press(message);
      case 'scroll':
        return scroll(message);
      case 'scrollTo':
        return scrollToPoint(message);
      case 'expandNested':
        return expandNested(
          message.scope === 'all' || message.scope === 'page' ? message.scope : 'nested',
        );
      case 'restoreNested':
        return restoreNested(String(message.token ?? ''));
      case 'primePage':
        return primePage(message);
      case 'prepareFullCapture':
        return prepareFullCapture(message);
      case 'restoreFullCapture':
        return restoreFullCapture(String(message.token ?? ''));
      case 'inspectComposers':
        return inspectComposers();
      case 'pickComposer':
        return pickComposer();
      case 'pickSubtitle':
        return pickSubtitle();
      case 'subtitlePickerCycle':
        if (!subtitlePicker) return { active: false };
        return subtitlePicker.cycle(message.delta);
      case 'subtitlePickerConfirm':
        if (!subtitlePicker) return { active: false };
        return subtitlePicker.confirm();
      case 'subtitlePickerCancel':
        if (!subtitlePicker) return { active: false };
        return subtitlePicker.cancel();
      case 'clearComposerMarker':
        return clearComposerMarker();
      case 'pageMetrics':
        return pageMetrics();
      default:
        throw new PageError('UNKNOWN_METHOD', `未知页面命令：${message.command}`);
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== 'sighthand') return false;
    Promise.resolve()
      .then(() => handle(message))
      .then((data) => sendResponse({ ok: true, data }))
      .catch((error) => {
        sendResponse({
          ok: false,
          error: {
            code: error.code ?? 'INTERNAL',
            message: error.message ?? String(error),
            hint: error.hint ?? '',
          },
        });
      });
    return true;
  });
})();
