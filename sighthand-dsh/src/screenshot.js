/**
 * SightHand Bridge — screenshot attachment adapter.
 *
 * Decodes the Eye's data URL, enforces byte limits, and saves it through the
 * public attachments service. The raw data URL never appears in model text.
 */

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i;

export function parseDataUrl(dataUrl) {
  const match = DATA_URL_RE.exec(String(dataUrl ?? ''));
  if (!match) return null;
  const data = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (data.byteLength === 0 || data.byteLength > MAX_IMAGE_BYTES) return null;
  return { mediaType: match[1].toLowerCase(), data };
}

export async function saveScreenshot(ctx, dataUrl, name = `sighthand-${Date.now()}.png`) {
  const parsed = parseDataUrl(dataUrl);
  if (!parsed) {
    const error = new Error('截图数据不是合法 PNG/JPEG/WebP，或超过 8 MB');
    error.code = 'IMAGE_TOO_LARGE';
    throw error;
  }
  const attachments = ctx?.attachments ?? (typeof ctx?.get === 'function' ? ctx.get('attachments') : null);
  if (!attachments?.saveImage) {
    const error = new Error('当前没有 attachments 服务，无法把截图放进会话');
    error.code = 'INTERNAL';
    throw error;
  }
  return attachments.saveImage({
    data: parsed.data,
    mediaType: parsed.mediaType,
    name,
  });
}
