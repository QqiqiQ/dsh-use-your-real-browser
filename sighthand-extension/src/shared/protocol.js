/**
 * SightHand wire protocol constants (Eye side).
 * Keep in sync with ../../../docs/PROTOCOL.md and the DSH plugin's src/protocol.js.
 */

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 17321;
export const PORT_RANGE = Object.freeze([17321, 17322, 17323, 17324, 17325, 17326, 17327, 17328, 17329, 17330]);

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

export function request(id, method, params = {}) {
  return { id: String(id), method, params };
}

export function ok(id, data) {
  return { id: String(id), result: { ok: true, data } };
}

export function fail(id, code, message, hint = '', retryable = false, detail = undefined) {
  return {
    id: String(id),
    error: {
      code,
      message,
      hint,
      retryable,
      ...(detail === undefined ? {} : { detail }),
    },
  };
}

export function isDataImage(url) {
  return typeof url === 'string' && /^data:image\/(png|jpeg|webp);base64,/i.test(url);
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Chrome's internal pages cannot be scripted or captured. */
export function isRestrictedUrl(url) {
  if (!url) return true;
  return (
    url.startsWith('chrome://') ||
    url.startsWith('chrome-extension://') ||
    url.startsWith('edge://') ||
    url.startsWith('about:') ||
    url.startsWith('devtools://') ||
    url.startsWith('https://chromewebstore.google.com/') ||
    url.startsWith('https://chrome.google.com/webstore')
  );
}
