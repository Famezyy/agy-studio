/**
 * Delegated Events & RPC Helpers for AGY Studio Settings -> Remote Control View.
 */
import { desktopRpc } from '../../shared/rpc-client.mjs';

const REMOTE_ERR = {
  invalid_proxy_origin: ['请填写完整的 HTTPS 域名与端口，如 https://agy.example.com:8443', 'Enter an HTTPS domain and external port'],
  invalid_proxy_ip: ['请填写具体的局域网或本机 IP', 'Enter a specific LAN or local IP'],
  invalid_proxy_token: ['请生成代理密钥或输入 32–128 位安全字符', 'Generate a key or enter 32–128 URL-safe chars'],
  missing_cf_access_config: ['请先填写 Cloudflare Team Domain 与 AUD', 'Enter Cloudflare Team Domain and AUD first'],
  missing_tailscale_allowlist: ['请至少填写一个允许的 Tailscale 邮箱', 'Enter at least one allowed Tailscale user'],
  invalid_public_url: ['公网访问地址格式无效', 'Invalid public HTTPS URL'],
  public_url_must_be_https: ['外网地址必须使用 HTTPS', 'Public URL must use HTTPS'],
  invalid_port: ['端口需为 1024–65535 整数', 'Port must be between 1024 and 65535'],
  wildcard_forbidden: ['安全策略禁止通配符 * 或 0.0.0.0', 'Wildcard * or 0.0.0.0 is forbidden'],
  invalid_android_ua_tag: ['User-Agent 标记需为 8–96 位字母、数字或 . _ / -', 'User-Agent tag must be 8–96 chars (A-Z, 0-9, . _ / -)'],
  missing_android_ua_tag: ['请先填写或生成 User-Agent 标记', 'Enter or generate a User-Agent tag first'],
};

const TRANSPORT_KEYS = ['transport', 'port', 'publicUrl', 'cfAccessTeamDomain', 'cfAccessAud', 'tailscaleUsers', 'proxyLocation', 'proxyListenIp', 'proxyPeerIp'];
const ANDROID_KEYS = ['androidIncludeUaTag', 'androidUaTag'];
const DRAFT_INPUTS = ['port', 'publicUrl', 'cfAccessTeamDomain', 'cfAccessAud', 'tailscaleUsers', 'proxyListenIp', 'proxyPeerIp', 'androidUaTag'];

const isLoopback = (h) => /^(?:127\.0\.0\.1|localhost|::1|\[::1\])$/i.test(String(h || '').trim());
const qIn = (root, k) => root?.querySelector?.(`[data-ms-remote-input="${k}"]`) || null;
const isExpired = (p) => Boolean(p && Number(p.expiresAt || 0) > 0 && Date.now() >= Number(p.expiresAt));

function clearDraftKeys(state, keys) {
  if (!state?.remoteDraft) return;
  for (const k of keys) delete state.remoteDraft[k];
  if (!Object.keys(state.remoteDraft).length) state.remoteDraft = null;
}

export function stopRemotePairingTimer(state) {
  if (!state?.remotePairingTimer) return;
  clearTimeout(state.remotePairingTimer);
  state.remotePairingTimer = 0;
}

function revokeDaemonPairing(code = '') {
  if (!desktopRpc.isAvailable()) return;
  const payload = code ? { clear: true, code } : { clear: true };
  desktopRpc.remote.pairing.create(payload, { timeoutMs: 3000 }).catch(() => null);
}

function clearPairing(state, { revokeDaemon = false } = {}) {
  stopRemotePairingTimer(state);
  if (!state) return;
  const hadActiveOrPending = Boolean(state.remotePairing || state.remotePairPending);
  state.remotePairGen = (state.remotePairGen || 0) + 1;
  state.remotePairPending = false;
  state.remotePairing = null;
  if (revokeDaemon && hadActiveOrPending) revokeDaemonPairing();
}

function resolveProxyLoc(state) {
  const cur = state?.remoteStatus?.config || {};
  const loc = state?.remoteDraft?.proxyLocation;
  if (loc === 'lan' || loc === 'local') return loc;
  return (cur.proxyListenIp && !isLoopback(cur.proxyListenIp)) || (cur.proxyPeerIp && !isLoopback(cur.proxyPeerIp)) ? 'lan' : 'local';
}

function livePortStr(root, state) {
  const cur = state?.remoteStatus?.config || {};
  const el = qIn(root, 'port');
  const raw = (el ? el.value : String(state?.remoteDraft?.port ?? (cur.port || 18791))).trim();
  return /^\d+$/.test(raw) ? raw : String(cur.port || 18791);
}

function liveProxyTarget(root, state) {
  const cur = state?.remoteStatus?.config || {};
  const loc = resolveProxyLoc(state);
  const el = qIn(root, 'proxyListenIp');
  const saved = String(cur.proxyListenIp || '127.0.0.1').trim();
  const listen = el ? el.value.trim() : state?.remoteDraft?.proxyListenIp !== undefined ? String(state.remoteDraft.proxyListenIp).trim() : loc === 'lan' && !isLoopback(saved) ? saved : '';
  const ip = loc === 'local' ? '127.0.0.1' : (listen || state?.remoteStatus?.detectedLanIps?.[0] || '127.0.0.1');
  return `http://${ip.includes(':') && !ip.startsWith('[') ? `[${ip}]` : ip}:${livePortStr(root, state)}`;
}

function captureDraft(root, state) {
  if (!root?.querySelector || !state) return;
  const next = { ...(state.remoteDraft || {}) };
  for (const k of DRAFT_INPUTS) {
    const el = qIn(root, k);
    if (el) next[k] = el.value;
  }
  state.remoteDraft = next;
}

export function handleRemoteSettingsInput(target, root, { state }) {
  if (!target?.matches?.('[data-ms-remote-input]') || !state) return false;
  const k = target.getAttribute('data-ms-remote-input');
  if (!k || k === 'proxyToken') return true;
  state.remoteDraft = { ...(state.remoteDraft || {}), [k]: target.value };
  if (k === 'port' || k === 'proxyListenIp' || k === 'proxyPeerIp') {
    const tun = root?.querySelector?.('[data-ms-remote-tunnel-target]');
    if (tun) tun.textContent = `http://127.0.0.1:${livePortStr(root, state)}`;
    const px = liveProxyTarget(root, state);
    const pxEl = root?.querySelector?.('[data-ms-remote-proxy-target]');
    if (pxEl) pxEl.textContent = px;
    root?.querySelector?.('[data-ms-remote-action="copy-proxy-target"]')?.setAttribute('data-ms-copy-val', px);
  }
  return true;
}

function buildTransportPayload(root, state) {
  const cur = state?.remoteStatus?.config || {};
  const draft = state?.remoteDraft || {};
  const transport = draft.transport || cur.transport || 'loopback';
  const portEl = qIn(root, 'port');
  const rawPort = (portEl ? portEl.value : draft.port !== undefined ? String(draft.port) : String(cur.port ?? '')).trim();
  const port = /^\d+$/.test(rawPort) ? Number(rawPort) : NaN;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return { ok: false, error: 'invalid_port' };

  const val = (k, fb = '') => {
    const el = qIn(root, k);
    return (el ? el.value : draft[k] ?? fb ?? '').toString().trim();
  };

  if (transport === 'cloudflare-access') {
    return { ok: true, payload: { transport, port, publicUrl: val('publicUrl'), cfAccessTeamDomain: val('cfAccessTeamDomain', cur.cfAccessTeamDomain), cfAccessAud: val('cfAccessAud', cur.cfAccessAud) } };
  }
  if (transport === 'trusted-proxy') {
    const loc = resolveProxyLoc(state);
    return {
      ok: true,
      payload: {
        transport,
        port,
        publicUrl: val('publicUrl', cur.proxyOrigin),
        proxyLocation: loc,
        proxyListenIp: loc === 'lan' ? val('proxyListenIp') : '127.0.0.1',
        proxyPeerIp: loc === 'lan' ? val('proxyPeerIp') : '127.0.0.1',
        proxyToken: qIn(root, 'proxyToken')?.value?.trim() || '',
      },
    };
  }
  if (transport === 'tailscale-serve') {
    const fb = Array.isArray(cur.tailscaleAllowedUsers) ? cur.tailscaleAllowedUsers.join(', ') : '';
    return { ok: true, payload: { transport, port, publicUrl: val('publicUrl'), tailscaleAllowedUsers: val('tailscaleUsers', fb) } };
  }
  return { ok: true, payload: { transport, port } };
}

async function copyText(text) {
  if (!text) return false;
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(String(text));
      return true;
    }
  } catch {}
  return false;
}

function toastErr(flashToast, code, zh, en) {
  const pair = REMOTE_ERR[code];
  flashToast(pair ? pair[0] : zh, pair ? pair[1] : en, 'error');
}

export function loadRemoteControlStatusIfNeeded(state, viewName, onLoaded) {
  if (!state) return;
  const prev = state._remoteLastView || '';
  state._remoteLastView = viewName || '';
  if (viewName !== 'l1' && viewName !== 'remote') return;
  const refresh = viewName === 'remote' && prev !== 'remote' && Boolean(state.remoteNeedsRefresh);
  if ((!refresh && state.remoteStatus) || state.remoteLoading || !desktopRpc.isAvailable()) return;
  if (refresh) state.remoteNeedsRefresh = false;
  state.remoteLoading = true;
  desktopRpc.remote.status.get().then(
    (res) => {
      state.remoteLoading = false;
      if (res?.ok) {
        state.remoteStatus = res;
        onLoaded?.();
      }
    },
    () => { state.remoteLoading = false; }
  );
}

export async function handleRemoteSettingsClick(target, root, { state, renderActiveHost, flashToast }) {
  const rerender = () => renderActiveHost(true);
  const attr = (el, k) => el.getAttribute(k);
  const needRpc = () => {
    if (desktopRpc.isAvailable()) return true;
    flashToast('守护进程未连接', 'Daemon not connected', 'error');
    return false;
  };
  const copyOrToast = async (val, okZh, okEn) => {
    if (val && (await copyText(val))) flashToast(okZh, okEn);
    else flashToast('复制失败，请手动复制', 'Copy failed. Copy it manually.', 'error');
  };

  const toggleBtn = target.closest('[data-ms-remote-toggle="enabled"]');
  if (toggleBtn) {
    if (!needRpc()) return true;
    captureDraft(root, state);
    const on = attr(toggleBtn, 'aria-checked') !== 'true';
    const res = await desktopRpc.remote.config.save({ enabled: on }, { timeoutMs: 6000 });
    if (res?.ok) {
      state.remoteStatus = res;
      clearPairing(state, { revokeDaemon: true });
      rerender();
      flashToast(on ? '✓ 远程网关已启用' : '✓ 远程网关已关闭', on ? '✓ Remote enabled' : '✓ Remote disabled');
    } else {
      toastErr(flashToast, res?.error, '切换网关状态失败', 'Failed to toggle gateway');
    }
    return true;
  }

  const localPairBtn = target.closest('[data-ms-kind="remote-local-pair"][data-ms-key="allowLocalPairingWithoutEdge"]');
  if (localPairBtn) {
    if (!needRpc()) return true;
    captureDraft(root, state);
    const nextVal = attr(localPairBtn, 'aria-checked') !== 'true';
    const res = await desktopRpc.remote.config.save({ allowLocalPairingWithoutEdge: nextVal });
    if (res?.ok) {
      state.remoteStatus = res;
      clearDraftKeys(state, ['allowLocalPairingWithoutEdge']);
      rerender();
      flashToast('✓ 已保存', '✓ Saved');
    } else {
      toastErr(flashToast, res?.error, '保存失败', 'Save failed');
    }
    return true;
  }

  const androidBtn = target.closest('[data-ms-kind="remote-android-ua"][data-ms-key="androidIncludeUaTag"]');
  if (androidBtn) {
    if (!needRpc()) return true;
    captureDraft(root, state);
    const nextVal = attr(androidBtn, 'aria-checked') !== 'true';
    const curTag = String(state.remoteDraft?.androidUaTag ?? state.remoteStatus?.config?.androidUaTag ?? '').trim();
    if (!nextVal) {
      const res = await desktopRpc.remote.config.save({ androidIncludeUaTag: false });
      if (res?.ok) {
        state.remoteStatus = res;
        clearDraftKeys(state, ['androidIncludeUaTag']);
        rerender();
        flashToast('✓ 已关闭自定义 User-Agent 标记', '✓ Custom User-Agent tag disabled');
      } else {
        toastErr(flashToast, res?.error, '保存失败', 'Save failed');
      }
      return true;
    }
    state.remoteDraft = { ...(state.remoteDraft || {}), androidIncludeUaTag: true, ...(curTag ? { androidUaTag: curTag } : {}) };
    if (curTag) {
      const res = await desktopRpc.remote.config.save({ androidIncludeUaTag: true, androidUaTag: curTag });
      if (res?.ok) {
        state.remoteStatus = res;
        clearDraftKeys(state, ANDROID_KEYS);
        rerender();
        flashToast('✓ 已开启自定义 User-Agent 标记', '✓ Custom User-Agent tag enabled');
        return true;
      }
      toastErr(flashToast, res?.error, '保存打包配置失败', 'Failed to save build config');
    }
    rerender();
    return true;
  }

  const proxyLocBtn = target.closest('[data-ms-remote-proxy-loc]');
  if (proxyLocBtn) {
    captureDraft(root, state);
    const loc = attr(proxyLocBtn, 'data-ms-remote-proxy-loc') === 'lan' ? 'lan' : 'local';
    state.remoteDraft = { ...(state.remoteDraft || {}), proxyLocation: loc, ...(loc === 'local' ? { proxyListenIp: '127.0.0.1', proxyPeerIp: '127.0.0.1' } : {}) };
    rerender();
    return true;
  }

  const transportBtn = target.closest('[data-ms-remote-transport]');
  if (transportBtn) {
    captureDraft(root, state);
    state.remoteDraft = { ...(state.remoteDraft || {}), transport: attr(transportBtn, 'data-ms-remote-transport') || 'loopback' };
    rerender();
    return true;
  }

  const pairRoleBtn = target.closest('[data-ms-remote-pair-role]');
  if (pairRoleBtn) {
    const nextRole = attr(pairRoleBtn, 'data-ms-remote-pair-role') || 'observe';
    if (state.remotePairRole !== nextRole) {
      state.remotePairRole = nextRole;
      clearPairing(state, { revokeDaemon: true });
    }
    rerender();
    return true;
  }

  const pairTtlBtn = target.closest('[data-ms-remote-pair-ttl]');
  if (pairTtlBtn) {
    const n = Number(attr(pairTtlBtn, 'data-ms-remote-pair-ttl') || 120);
    if (Number.isInteger(n) && state.remotePairTtl !== n) {
      state.remotePairTtl = n;
      clearPairing(state, { revokeDaemon: true });
    }
    rerender();
    return true;
  }

  const roleBtn = target.closest('[data-ms-remote-device-id][data-ms-remote-device-role]');
  if (roleBtn) {
    if (!needRpc()) return true;
    const res = await desktopRpc.remote.deviceRole.update({
      deviceId: attr(roleBtn, 'data-ms-remote-device-id') || '',
      role: attr(roleBtn, 'data-ms-remote-device-role') || 'observe',
    });
    if (res?.ok) {
      state.remoteStatus = res;
      rerender();
      flashToast('✓ 设备权限已更新', '✓ Device permission updated');
    } else {
      flashToast('更新设备权限失败', 'Failed to update permission', 'error');
    }
    return true;
  }

  const revokeBtn = target.closest('[data-ms-remote-revoke]');
  if (revokeBtn) {
    if (!needRpc()) return true;
    const res = await desktopRpc.remote.device.revoke({ deviceId: attr(revokeBtn, 'data-ms-remote-revoke') || '' });
    if (res?.ok) {
      state.remoteStatus = res;
      rerender();
      flashToast('✓ 设备已吊销', '✓ Device revoked');
    } else {
      flashToast('吊销失败', 'Revoke failed', 'error');
    }
    return true;
  }

  const actBtn = target.closest('[data-ms-remote-action]');
  if (!actBtn) return false;
  const act = attr(actBtn, 'data-ms-remote-action');

  if (act === 'generate-android-ua') {
    const tag = `AGYRemote/${Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')}`;
    const el = qIn(root, 'androidUaTag');
    if (el) el.value = tag;
    state.remoteDraft = { ...(state.remoteDraft || {}), androidIncludeUaTag: true, androidUaTag: tag };
    if (await copyText(tag)) flashToast('✓ 已生成并复制标记，请保存生效', '✓ Tag generated and copied. Save to apply.');
    else flashToast('已生成标记，复制失败，请手动复制并保存', 'Tag generated, but copy failed. Copy manually and save.', 'warn');
  } else if (act === 'copy-android-ua') {
    const val = qIn(root, 'androidUaTag')?.value?.trim() || state.remoteStatus?.config?.androidUaTag || '';
    if (!val) toastErr(flashToast, 'missing_android_ua_tag', '请先填写标记', 'Enter a tag first');
    else await copyOrToast(val, '✓ 已复制 User-Agent 标记', '✓ User-Agent tag copied');
  } else if (act === 'save-android-build') {
    if (!needRpc()) return true;
    captureDraft(root, state);
    const includeUaTag = state.remoteDraft?.androidIncludeUaTag !== undefined ? Boolean(state.remoteDraft.androidIncludeUaTag) : Boolean(state.remoteStatus?.config?.androidIncludeUaTag);
    const uaTag = String(qIn(root, 'androidUaTag')?.value ?? state.remoteDraft?.androidUaTag ?? state.remoteStatus?.config?.androidUaTag ?? '').trim();
    const res = await desktopRpc.remote.config.save({ androidIncludeUaTag: includeUaTag, androidUaTag: uaTag }, { timeoutMs: 6000 });
    if (res?.ok) {
      state.remoteStatus = res;
      clearDraftKeys(state, ANDROID_KEYS);
      rerender();
      flashToast('✓ 打包配置已保存', '✓ Build config saved');
    } else {
      toastErr(flashToast, res?.error, '保存打包配置失败', 'Failed to save build config');
    }
  } else if (act === 'generate-proxy-token') {
    const tok = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('');
    if (await copyText(tok)) {
      const el = qIn(root, 'proxyToken');
      if (el) el.value = tok;
      flashToast('已复制，请粘贴到反向代理请求头后保存', 'Copied. Paste into reverse proxy header, then save.');
    } else {
      flashToast('复制失败，请手动填写代理密钥', 'Copy failed. Enter a proxy key manually.', 'error');
    }
  } else if (act === 'refresh') {
    if (!needRpc()) return true;
    const res = await desktopRpc.remote.status.get();
    if (res?.ok) {
      state.remoteStatus = res;
      state.remoteNeedsRefresh = false;
      rerender();
      flashToast('✓ 状态已刷新', '✓ Status refreshed');
    } else {
      flashToast('刷新失败', 'Refresh failed', 'error');
    }
  } else if (act === 'diagnose') {
    let res = null;
    if (desktopRpc.isAvailable()) {
      try { res = await desktopRpc.remote.diagnostics.run({}, { timeoutMs: 6000 }); } catch {}
    }
    if (!res || typeof res.ok !== 'boolean' || !Array.isArray(res.items)) {
      state.remoteDiagnostics = { ok: false, failed: true, error: res?.error || 'diagnostics_failed', items: [] };
      rerender();
      flashToast('运行诊断失败', 'Diagnostics failed', 'error');
    } else {
      state.remoteDiagnostics = res;
      rerender();
      const hasErr = !res.ok || res.items.some((x) => x?.level === 'error');
      const hasWarn = res.items.some((x) => x?.level === 'warn');
      if (hasErr) flashToast('诊断发现错误', 'Diagnostics found errors', 'error');
      else if (hasWarn) flashToast('诊断发现警告', 'Diagnostics found warnings', 'warn');
      else flashToast('✓ 诊断通过', '✓ Diagnostics passed');
    }
  } else if (act === 'save-config') {
    if (!needRpc()) return true;
    captureDraft(root, state);
    const built = buildTransportPayload(root, state);
    if (!built.ok) {
      toastErr(flashToast, built.error, '保存失败', 'Save failed');
      return true;
    }
    const res = await desktopRpc.remote.config.save(built.payload, { timeoutMs: 6000 });
    if (res?.ok) {
      state.remoteStatus = res;
      clearPairing(state, { revokeDaemon: true });
      clearDraftKeys(state, TRANSPORT_KEYS);
      state.remoteDiagnostics = null;
      const pt = qIn(root, 'proxyToken');
      if (pt) pt.value = '';
      rerender();
      flashToast('✓ 通道配置已保存', '✓ Connection settings saved');
    } else {
      toastErr(flashToast, res?.error, '保存通道配置失败', 'Save failed');
    }
  } else if (act === 'pair') {
    if (!needRpc()) return true;
    const gen = (state.remotePairGen = (state.remotePairGen || 0) + 1);
    state.remotePairPending = true;
    const res = await desktopRpc.remote.pairing.create({ role: state.remotePairRole || 'observe', ttlSec: Number(state.remotePairTtl || 120) });
    if (state.remotePairGen !== gen) {
      if (res?.ok) {
        if (res.code) revokeDaemonPairing(res.code);
        else if (!state.remotePairing && !state.remotePairPending) revokeDaemonPairing();
      }
      return true;
    }
    state.remotePairPending = false;
    if (res?.ok) {
      stopRemotePairingTimer(state);
      state.remotePairing = res;
      state.remoteNeedsRefresh = true;
      const ms = Number(res.expiresAt || 0) - Date.now();
      if (Number.isFinite(ms) && ms > 0) {
        state.remotePairingTimer = setTimeout(() => {
          state.remotePairingTimer = 0;
          if (isExpired(state.remotePairing)) rerender();
        }, Math.min(ms + 50, 2147483647));
        state.remotePairingTimer?.unref?.();
      }
      rerender();
      flashToast('✓ 配对二维码已生成', '✓ Pairing QR code ready');
    } else {
      flashToast('生成配对码失败', 'Failed to generate pairing code', 'error');
    }
  } else if (act === 'copy-pair-url' || act === 'copy-pair-code') {
    const val = act === 'copy-pair-url' ? state.remotePairing?.pairingUrl : state.remotePairing?.code;
    if (!val || isExpired(state.remotePairing)) {
      rerender();
      flashToast('配对码已过期，请重新生成', 'Pairing code expired. Generate a new one.', 'error');
    } else {
      await copyOrToast(val, act === 'copy-pair-url' ? '✓ 已复制配对链接' : '✓ 已复制配对码', act === 'copy-pair-url' ? '✓ Pairing URL copied' : '✓ Pairing code copied');
    }
  } else if (act === 'copy-proxy-target') {
    await copyOrToast(liveProxyTarget(root, state) || attr(actBtn, 'data-ms-copy-val'), '✓ 已复制转发目标', '✓ Reverse proxy target copied');
  } else if (act === 'copy-tunnel-target') {
    await copyOrToast(`http://127.0.0.1:${livePortStr(root, state)}`, '✓ 已复制本地地址', '✓ Local origin copied');
  } else if (act === 'clear-pair') {
    clearPairing(state, { revokeDaemon: true });
    rerender();
  }
  return true;
}
