/**
 * Typed Desktop Project RPC Client (pure zero-dep ESM for Browser & Node tests).
 * Sends canonical contract keys to window.__agProjectCall.
 */
import { RPC_CONTRACT } from './rpc-contract.mjs';

export function getRpcTimeoutMs(name, overrideTimeoutMs) {
  if (typeof overrideTimeoutMs === 'number' && Number.isFinite(overrideTimeoutMs) && overrideTimeoutMs > 0) {
    return overrideTimeoutMs;
  }
  return RPC_CONTRACT[name]?.timeoutMs ?? 5000;
}

export function createRpcClient(options = {}) {
  const hasExplicitCall =
    options != null &&
    Object.prototype.hasOwnProperty.call(options, 'call') &&
    options.call !== undefined;

  const resolveCall = () => {
    if (hasExplicitCall) return options.call;
    return typeof window !== 'undefined' ? window.__agProjectCall : null;
  };

  async function callAction(name, payload = {}, opts = {}) {
    if (typeof name !== 'string' || !name.trim()) {
      return { ok: false, error: 'invalid_rpc_action' };
    }
    if (!Object.hasOwn(RPC_CONTRACT, name)) {
      return { ok: false, error: 'unknown_action', action: name };
    }
    const bridgeCall = resolveCall();
    if (typeof bridgeCall !== 'function') {
      return { ok: false, error: 'bridge_unavailable' };
    }
    const explicitTimeout = typeof opts === 'number' ? opts : opts?.timeoutMs;
    const timeoutMs = getRpcTimeoutMs(name, explicitTimeout);
    try {
      return await bridgeCall(name, payload ?? {}, timeoutMs);
    } catch (err) {
      return {
        ok: false,
        error: 'rpc_call_failed',
        message: String(err?.message || err),
      };
    }
  }

  const client = Object.create(null);
  client.call = callAction;
  client.isAvailable = () => typeof resolveCall() === 'function';

  const namespaces = [];
  for (const key of Object.keys(RPC_CONTRACT)) {
    const parts = key.split('.');
    let node = client;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i];
      if (!node[seg] || typeof node[seg] !== 'object') {
        const child = Object.create(null);
        node[seg] = child;
        namespaces.push(child);
      }
      node = node[seg];
    }
    const leaf = parts[parts.length - 1];
    node[leaf] = (payload = {}, opts = {}) => callAction(key, payload, opts);
  }

  for (let i = namespaces.length - 1; i >= 0; i -= 1) {
    Object.freeze(namespaces[i]);
  }
  return Object.freeze(client);
}

export const desktopRpc = createRpcClient();
