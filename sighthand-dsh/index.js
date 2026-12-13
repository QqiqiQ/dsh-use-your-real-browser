/**
 * SightHand Bridge — DSH host plugin.
 *
 * Starts a loopback WebSocket server for the SightHand Eye extension and
 * registers the browser_* tools. The server starting must never take down the
 * DSH host: failures are logged, tools stay registered, and browser_status
 * explains what is missing.
 */

import { BridgeServer } from './src/bridge-server.js';
import { registerTools } from './src/tools.js';
import { parseDataUrl } from './src/screenshot.js';

export const name = 'sighthand-bridge';
export const inject = ['tools'];

export function apply(ctx, pluginConfig = {}) {
  const log = ctx.logger?.('sighthand-bridge') ?? console;
  const bridge = new BridgeServer({
    port: Number(pluginConfig.port ?? 17321),
    extensionId: String(pluginConfig.extensionId ?? ''),
    cdpAuth: pluginConfig.cdpAuth === 'auto' ? 'auto' : 'manual',
    stateDir: pluginConfig.stateDir || undefined,
    version: '0.1.0',
    requestTimeoutMs: Number(pluginConfig.requestTimeoutMs ?? 30_000),
  });

  bridge.on('error', (error) => {
    log.warn?.(`[sighthand] ${error?.message ?? error}`);
  });
  bridge.on('paired', () => log.info?.('[sighthand] Eye paired'));
  bridge.on('eye-authenticated', ({ extensionId }) => {
    log.info?.(`[sighthand] Eye connected: ${extensionId || 'unknown extension'}`);
  });

  bridge.start().catch((error) => {
    log.error?.(`[sighthand] bridge failed to start: ${error?.message ?? error}`);
  });

  let disposeTools = null;
  const register = () => {
    try {
      disposeTools = registerTools(ctx, {
        bridge,
        logger: log,
        parseDataUrl,
      });
    } catch (error) {
      log.error?.(`[sighthand] tool registration failed: ${error?.message ?? error}`);
    }
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], register);
  } else {
    register();
  }

  ctx.effect?.(() => {
    return async () => {
      try {
        disposeTools?.();
      } catch {
        /* ignore */
      }
      await bridge.stop();
      log.info?.('[sighthand] disposed');
    };
  });
}
