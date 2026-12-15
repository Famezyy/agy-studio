export function rpcError(code) {
  return Object.assign(new Error(code), { code });
}
