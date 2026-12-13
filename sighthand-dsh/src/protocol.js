/**
 * SightHand wire protocol constants (Bridge side).
 * Keep in sync with ../../../docs/PROTOCOL.md and the extension's src/shared/protocol.js.
 */

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 17321;
export const PORT_RANGE = Object.freeze([17321, 17322, 17323, 17324, 17325, 17326, 17327, 17328, 17329, 17330]);

export const METHOD = Object.freeze({
  PAIR_REQUEST: 'pair.request',
  PAIR_CONFIRM: 'pair.confirm',
  HELLO: 'hello',
  CMD_WORKSPACE: 'cmd.workspace',
  CMD_TAB: 'cmd.tab',
  CMD_ATTACH: 'cmd.attach',
  CMD_DETACH: 'cmd.detach',
  CMD_SCREENSHOT: 'cmd.screenshot',
  CMD_SNAPSHOT: 'cmd.snapshot',
  CMD_CLICK: 'cmd.click',
  CMD_TYPE: 'cmd.type',
  CMD_PRESS: 'cmd.press',
  CMD_SCROLL: 'cmd.scroll',
  CMD_NAVIGATE: 'cmd.navigate',
  CMD_MEDIA: 'cmd.media',
  CMD_DIALOG: 'cmd.dialog',
  CMD_WAIT: 'cmd.wait',
  CMD_STOP: 'cmd.stop',
  EVENT_TAB: 'event.tab',
  EVENT_DIALOG: 'event.dialog',
  EVENT_DOWNLOAD: 'event.download',
  EVENT_REPLACED: 'event.replaced',
});

export const ERROR_CODES = Object.freeze({
  PAIRING_REQUIRED: 'PAIRING_REQUIRED',
  AUTH_FAILED: 'AUTH_FAILED',
  UNKNOWN_METHOD: 'UNKNOWN_METHOD',
  BAD_PARAMS: 'BAD_PARAMS',
  NO_WORKSPACE: 'NO_WORKSPACE',
  TAB_OUTSIDE_WORKSPACE: 'TAB_OUTSIDE_WORKSPACE',
  TAB_NOT_CONTROLLED: 'TAB_NOT_CONTROLLED',
  NO_CONTROLLED_TAB: 'NO_CONTROLLED_TAB',
  RESTRICTED_PAGE: 'RESTRICTED_PAGE',
  NEED_PRECISE_PERMISSION: 'NEED_PRECISE_PERMISSION',
  CDP_POLICY_MANUAL: 'CDP_POLICY_MANUAL',
  FULL_CAPTURE_REQUIRES_PRECISE: 'FULL_CAPTURE_REQUIRES_PRECISE',
  PAGE_TOO_TALL: 'PAGE_TOO_TALL',
  EXPANDED_COORDINATE_UNSUPPORTED: 'EXPANDED_COORDINATE_UNSUPPORTED',
  SCROLL_FAILED: 'SCROLL_FAILED',
  MEDIA_PROTECTED: 'MEDIA_PROTECTED',
  MEDIA_NO_SOURCE: 'MEDIA_NO_SOURCE',
  MEDIA_FRAME_FAILED: 'MEDIA_FRAME_FAILED',
  TYPE_FAILED: 'TYPE_FAILED',
  NEW_TAB_NOT_TRACKED: 'NEW_TAB_NOT_TRACKED',
  WORKSPACE_LOST: 'WORKSPACE_LOST',
  TIMEOUT: 'TIMEOUT',
  IMAGE_TOO_LARGE: 'IMAGE_TOO_LARGE',
  INTERNAL: 'INTERNAL',
});

export const TOOL_NAMES = Object.freeze([
  'browser_status',
  'browser_open',
  'browser_look',
  'browser_click',
  'browser_type',
  'browser_press',
  'browser_scroll',
  'browser_navigate',
  'browser_dialog',
  'browser_media',
]);

export function ok(id, data) {
  return { id: String(id), result: { ok: true, data } };
}

export function fail(id, code, message, hint = '', retryable = false, detail = undefined) {
  return {
    id: String(id),
    error: { code, message, hint, retryable, ...(detail === undefined ? {} : { detail }) },
  };
}
