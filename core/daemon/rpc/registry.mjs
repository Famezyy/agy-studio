import { RPC_CONTRACT } from '../../../studio/shared/rpc-contract.mjs';

export function createRpcRegistry(contract = RPC_CONTRACT) {
  const handlers = new Map();

  function defineRpc(canonicalName, { handler, effects = [] }) {
    if (handlers.has(canonicalName)) throw new Error(`Duplicate RPC action: ${canonicalName}`);
    if (typeof handler !== 'function') throw new TypeError(`Missing RPC handler: ${canonicalName}`);
    const entry = Object.freeze({ canonicalName, handler, effects: Object.freeze([...effects]) });
    handlers.set(canonicalName, entry);
  }

  function assertContractParity() {
    const missing = Object.keys(contract).filter((name) => !handlers.has(name));
    const extra = [...handlers.keys()].filter((name) => !Object.hasOwn(contract, name));
    if (missing.length || extra.length) {
      throw new Error(`RPC contract mismatch. Missing: [${missing.join(', ')}]. Extra: [${extra.join(', ')}].`);
    }
  }

  function defineServiceRpc(canonicalName, handler, effects) {
    defineRpc(canonicalName, {
      handler: (payload, callerEntry) => handler(canonicalName, payload, callerEntry),
      effects,
    });
  }

  return { defineRpc, defineServiceRpc, assertContractParity, resolveRpc: (action) => handlers.get(action) };
}

export const { defineRpc, defineServiceRpc, assertContractParity, resolveRpc } = createRpcRegistry();

// Keep imports at the domain call site so service initialization stays lazy.
export function defineLazyService(names, load, method, options) {
  const handle = async (action, payload) => {
    const service = (await load())[method];
    return options ? service(action, payload, { ...options }) : service(action, payload);
  };
  for (const name of names) defineServiceRpc(name, handle);
}

export function conversationOptions(caller) {
  const conversationsDir = caller?.endpoint?.conversationsDir;
  return conversationsDir ? { conversationsDir } : {};
}
