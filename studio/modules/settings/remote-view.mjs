/**
 * Pure-DOM Views for AGY Studio Settings -> Remote Control L2 View & L1 Summary.
 */
import { actionButton, ATTR_MS_REMOTE_PAIR_ROLE, ATTR_MS_REMOTE_PAIR_TTL, ATTR_MS_REMOTE_PROXY_LOC, ATTR_MS_REMOTE_TRANSPORT, UI_AGY_MS_INPUT, UI_AGY_MS_ROW_DESC, UI_AGY_MS_ROW_TEXT, UI_AGY_MS_ROW_TITLE } from '../../core/dom.mjs';
import { asText, isArray, isFiniteNumber, isRecord, lowerText, trimText } from '../../core/env.mjs';
import { settingsElement } from './ui-primitives.mjs';
import { fragmentWithDoc, h } from '../../shared/dom-kit.mjs';
import { renderQrSvgEl } from './qr-svg.mjs';
import {
  renderDescRow, renderField, renderNote, renderRowText, renderSection, renderSegBtn, renderSegGroup, renderSwitchRow,
  renderTools,
} from './ui-primitives.mjs';

const ATTR_MS_REMOTE_TUNNEL_TARGET = 'data-ms-remote-tunnel-target';
const UI_AGY_MS_DISCLOSURE = 'agy-ms-disclosure';


const isLoopbackHost = (host) => /^(?:127\.0\.0\.1|localhost|::1|\[::1\])$/i.test(trimText(host));

export function extractEditablePublicUrl(cfg) {
  if (!isRecord(cfg)) return '';
  for (const orig of cfg.allowedOrigins || []) {
    try {
      const u = new URL(trimText(orig));
      if (u.protocol === 'https:' && !isLoopbackHost(u.hostname)) return u.origin;
    } catch {}
  }
  for (const host of cfg.allowedHosts || []) {
    const clean = lowerText(host);
    if (clean && !isLoopbackHost(clean) && !clean.startsWith('127.0.0.1:') && !clean.startsWith('localhost:')) {
      return `https://${clean}`;
    }
  }
  return '';
}

export function getRemoteL1Summary(state, L) {
  const st = state?.remoteStatus;
  if (!st?.config) return L('网关 · 配对与通道', 'Gateway · Pairing & transport');
  const { config: cfg, gateway: gw = {} } = st;
  if (!cfg.enabled) return L('已关闭', 'Off');
  const port = gw.port || cfg.port || 18791;
  const runLbl = gw.running ? L(`运行中 :${port}`, `Running :${port}`) : L('正在启动', 'Starting');
  const n = Number(st.activeDeviceCount || 0);
  return `${runLbl}${n > 0 ? ` · ${L(`${n} 台设备`, `${n} ${n === 1 ? 'device' : 'devices'}`)}` : ''}`;
}

function formatTsShort(ts) {
  const n = Number(ts || 0);
  if (!isFiniteNumber(n) || n <= 0) return '';
  try {
    return new Date(n).toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  } catch { return ''; }
}

export function renderL2Remote(state, { L, doc } = {}) {
  const div = settingsElement(doc, 'div');
  const span = settingsElement(doc, 'span', true);
  const btn = (action, label, extra = {}) =>
    h('button', { ...extra, doc, type: 'button', className: 'agy-ms-btn', 'data-ms-remote-action': action }, label);
  const input = (key, attrs) =>
    h('input', { doc, type: 'text', className: UI_AGY_MS_INPUT, 'data-ms-remote-input': key, spellcheck: 'false', ...attrs });
  const field = (title, desc, children) => renderField(title, desc, children, doc);
  const tools = (children, attrs = {}) => renderTools(children, attrs, doc);
  const section = (title, children) => renderSection(title, children, '', doc);
  const segRow = (title, desc, attr, opts, cur, stack = true, groupLabel = title) =>
    div(
      stack ? 'agy-ms-row is-stack' : 'agy-ms-row',
      renderRowText(title, desc, doc),
      renderSegGroup(
        groupLabel,
        opts.map(([val, lbl]) => renderSegBtn({ role: 'radio', [attr]: String(val) }, lbl, cur === val, doc)),
        stack,
        'radiogroup',
        doc
      )
    );
  const copyLbl = L('复制', 'Copy');
  const copyHint = (label, codeAttr, val, action, extraBtnAttrs = {}, extraNode = null) =>
    div(
      'agy-ms-field',
      div('agy-ms-remote-tunnel-hint', span('', `${label}: `, h('code', { doc, [codeAttr]: '1' }, val)), btn(action, copyLbl, extraBtnAttrs)),
      extraNode
    );

  const st = state?.remoteStatus;
  const cfg = st?.config || {
    enabled: false, port: 18791, transport: 'loopback', allowedHosts: ['127.0.0.1', 'localhost'], allowedOrigins: [],
    cfAccessTeamDomain: '', cfAccessAud: '', tailscaleAllowedUsers: [], allowLocalPairingWithoutEdge: true,
  };
  const draft = state?.remoteDraft || {};
  const transport = draft.transport || cfg.transport || 'loopback';
  const defPort = String(cfg.port || 18791);
  const portVal = draft.port !== undefined ? String(draft.port) : defPort;
  const displayPort = /^\d+$/.test(portVal.trim()) ? portVal.trim() : defPort;
  const publicUrl =
    draft.publicUrl !== undefined
      ? draft.publicUrl
      : transport === 'trusted-proxy' ? cfg.proxyOrigin || '' : extractEditablePublicUrl(cfg);
  const pubUrlStr = String(publicUrl);
  const cfTeam = draft.cfAccessTeamDomain ?? cfg.cfAccessTeamDomain ?? '';
  const cfAud = draft.cfAccessAud !== undefined ? draft.cfAccessAud : asText(cfg.cfAccessAud);
  const tsUsers =
    draft.tailscaleUsers ?? (isArray(cfg.tailscaleAllowedUsers) ? cfg.tailscaleAllowedUsers.join(', ') : '');
  const localPairOn = draft.allowLocalPairingWithoutEdge !== undefined ? Boolean(draft.allowLocalPairingWithoutEdge) : cfg.allowLocalPairingWithoutEdge !== false;
  const androidOn = draft.androidIncludeUaTag !== undefined ? Boolean(draft.androidIncludeUaTag) : Boolean(cfg.androidIncludeUaTag);
  const androidUaTag = String(draft.androidUaTag ?? cfg.androidUaTag ?? '');

  const gw = st?.gateway || {};
  const runPort = gw.port || displayPort;
  let pillTone = 'muted';
  let pillText = L('未启用', 'Disabled');
  if (cfg.enabled) {
    if (gw.running && gw.healthStatus === 'edge_auth_required') {
      pillTone = 'ok';
      pillText = L(`运行中 :${runPort} · 外网鉴权中`, `Running :${runPort} · Edge auth`);
    } else if (gw.running && gw.healthStatus === 'ok') {
      pillTone = 'ok';
      pillText = L(`运行中 :${runPort}`, `Running :${runPort}`);
    } else if (gw.running) {
      pillTone = 'warn';
      pillText = L(`状态异常 (${gw.healthStatus || 'checking'})`, `Unhealthy (${gw.healthStatus || 'checking'})`);
    } else {
      pillTone = 'warn';
      pillText = L('已启用 · 正在启动', 'Enabled · Starting');
    }
  }

  const fpShort = st?.gatewayFingerprint ? st.gatewayFingerprint.slice(0, 12) : L('未生成', 'None');
  const diag = state?.remoteDiagnostics || st?.diagnostics || null;
  const allDiag = isArray(diag?.items) ? diag.items.filter(Boolean) : [];
  const diagIssues = allDiag.filter((x) => x.level !== 'info');
  const diagFailed = Boolean(diag && (diag.failed || (diag.ok === false && (!isArray(diag.items) || !diagIssues.length))));
  const errCnt = diagIssues.filter((x) => x.level === 'error').length;
  const warnCnt = diagIssues.length - errCnt;
  const diagItem = (lvl, txt) => div(lvl ? { className: 'agy-ms-remote-diag-item', 'data-level': lvl } : 'agy-ms-remote-diag-item', txt);
  const diagRow = (it, defLvl) => diagItem(it.level || defLvl, it.message || it.code);
  const diagList = (ch) => div('agy-ms-remote-diag-list', ch);

  let diagEl = null;
  if (diagFailed) {
    diagEl = diagList(diagItem('error', L('诊断失败，请确认守护进程正常运行后重试。', 'Diagnostics failed. Check the daemon and try again.')));
  } else if (diagIssues.length) {
    const sum = errCnt && warnCnt
      ? L(`诊断：${errCnt} 错误 · ${warnCnt} 警告`, `Diagnostics: ${errCnt} error(s), ${warnCnt} warning(s)`)
      : errCnt
        ? L(`诊断：${errCnt} 项错误`, `Diagnostics: ${errCnt} error(s)`)
        : L(`诊断：${warnCnt} 项警告`, `Diagnostics: ${warnCnt} warning(s)`);
    diagEl = h(
      'details',
      { className: UI_AGY_MS_DISCLOSURE, open: Boolean(state?.remoteDiagnostics || errCnt), doc },
      h('summary', { doc }, sum),
      diagList(diagIssues.map((it) => diagRow(it, 'warn')))
    );
  } else if (state?.remoteDiagnostics && diag?.ok === true && isArray(diag.items)) {
    diagEl = h(
      'details',
      { className: UI_AGY_MS_DISCLOSURE, doc },
      h('summary', { doc }, L('✓ 诊断通过（查看详情）', '✓ Diagnostics passed (details)')),
      diagList(
        allDiag.length
          ? allDiag.map((it) => diagRow(it, 'info'))
          : diagItem(null, L('✓ 网关配置、权限与构建检查全部通过。', '✓ All gateway config, permission, and build checks passed.'))
      )
    );
  }

  const tunnelTarget = `http://127.0.0.1:${displayPort}`;
  const publicUrlLbl = L('公网 HTTPS 地址', 'Public HTTPS URL');
  const viewOnlyLbl = L('只读', 'View only');
  const collabLbl = L('协作', 'Collaborate');
  const hideLbl = L('收起', 'Hide');

  let transportFields = [];
  if (transport === 'cloudflare-access') {
    const tun = st?.tunnel && typeof st.tunnel === 'object' ? st.tunnel : null;
    let tunnelStatusEl = null;
    if (tun) {
      const connLbl = tun.ready
        ? L(`Tunnel 就绪（${tun.readyConnections ?? '?'} 连接）`, `Tunnel ready (${tun.readyConnections ?? '?'} connections)`)
        : tun.reachable
          ? L('Tunnel 未就绪（0 连接）', 'Tunnel not ready (0 connections)')
          : L('cloudflared 指标端口不可达', 'cloudflared metrics unreachable');
      const proto = tun.service?.protocol || tun.protocol;
      const restartPart = tun.lastRestartAt
        ? ` · ${L('最近重启', 'Last restart')}: ${formatTsShort(tun.lastRestartAt) || String(tun.lastRestartAt)}${tun.lastRestartReason ? ` (${tun.lastRestartReason})` : ''}`
        : '';
      tunnelStatusEl = div(
        { className: UI_AGY_MS_ROW_DESC, 'data-ms-remote-tunnel-status': '' },
        `${connLbl}${proto ? ` · ${L('协议', 'Protocol')}: ${proto}` : ''}${restartPart}`
      );
    }
    transportFields = [
      field(publicUrlLbl, L('绑定到 Cloudflare Tunnel 的域名，用于配对链接与来源校验', 'Your Cloudflare Tunnel domain for pairing links and origin checks'), input('publicUrl', { type: 'url', value: pubUrlStr, placeholder: 'https://agy.yourdomain.com' })),
      field('Cloudflare Access Team Domain', '', input('cfAccessTeamDomain', { value: String(cfTeam), placeholder: 'myteam.cloudflareaccess.com' })),
      field('Application AUD Tag', '', input('cfAccessAud', { value: String(cfAud), placeholder: '64-char Zero Trust AUD tag' })),
      copyHint(L('cloudflared 本地源站', 'cloudflared origin'), ATTR_MS_REMOTE_TUNNEL_TARGET, tunnelTarget, 'copy-tunnel-target', {}, tunnelStatusEl),
    ];
  } else if (transport === 'trusted-proxy') {
    const primaryLanIp = (isArray(st?.detectedLanIps) ? st.detectedLanIps[0] : '') || '';
    const savedListen = String(cfg.proxyListenIp || '127.0.0.1').trim();
    const savedPeer = String(cfg.proxyPeerIp || '127.0.0.1').trim();
    const proxyLoc = draft.proxyLocation === 'lan' || draft.proxyLocation === 'local'
      ? draft.proxyLocation
      : !isLoopbackHost(savedListen) || !isLoopbackHost(savedPeer) ? 'lan' : 'local';
    const listenVal = draft.proxyListenIp ?? (proxyLoc === 'lan' && !isLoopbackHost(savedListen) ? savedListen : '');
    const peerVal = draft.proxyPeerIp ?? (proxyLoc === 'lan' && !isLoopbackHost(savedPeer) ? savedPeer : '');
    const targetIp = proxyLoc === 'local' ? '127.0.0.1' : (String(listenVal).trim() || primaryLanIp || '127.0.0.1');
    const proxyPreview = `http://${targetIp.includes(':') && !targetIp.startsWith('[') ? `[${targetIp}]` : targetIp}:${displayPort}`;

    transportFields = [
      field(publicUrlLbl, L('手机访问的域名；非 443 端口需附端口号，如 https://agy.example.com:8443', 'Domain your phone opens (include non-443 port, e.g. https://agy.example.com:8443)'), input('publicUrl', { type: 'url', value: pubUrlStr, placeholder: 'https://agy.example.com:8443' })),
      segRow(
        L('反向代理部署位置', 'Reverse proxy location'),
        L('本机运行 Nginx / Caddy / Lucky 选「就在本机」；NAS 或软路由选右侧', 'Pick "This computer" for local Nginx/Caddy/Lucky, or "LAN device" for NAS/router'),
        ATTR_MS_REMOTE_PROXY_LOC,
        [['local', L('就在本机（免填 IP）', 'This computer (no IPs)')], ['lan', L('局域网设备（NAS / 软路由）', 'LAN device (NAS / Router)')]],
        proxyLoc
      ),
      ...(proxyLoc === 'lan'
        ? [
            field(L('反向代理设备局域网 IP', 'Reverse proxy LAN IP'), L('仅允许该设备访问本机网关', 'Only this proxy IP can reach your gateway'), input('proxyPeerIp', { value: String(peerVal), placeholder: L('反向代理设备内网 IP', 'Reverse proxy LAN IP') })),
            field(
              L('本机局域网 IP（留空自动检测）', 'This computer LAN IP (blank to auto-detect)'),
              primaryLanIp ? L(`已检测本机 IP：${primaryLanIp}，留空自动使用`, `Detected LAN IP: ${primaryLanIp}. Leave blank to use it`) : L('留空将自动检测本机内网 IP', 'Leave blank to auto-detect'),
              input('proxyListenIp', { value: String(listenVal), placeholder: primaryLanIp ? L(`自动：${primaryLanIp}`, `Auto: ${primaryLanIp}`) : L('自动检测', 'Auto-detect') })
            ),
          ]
        : []),
      copyHint(L('反向代理转发目标', 'Reverse proxy target'), 'data-ms-remote-proxy-target', proxyPreview, 'copy-proxy-target', { 'data-ms-copy-val': proxyPreview }),
      field(
        L('反向代理校验密钥（请求头 X-AGY-Proxy-Token）', 'Reverse proxy auth token (header X-AGY-Proxy-Token)'),
        L('粘贴到反向代理自定义请求头；同时开启 WebSocket、保留 Host 并设置 X-Forwarded-Proto: https', 'Paste into reverse proxy headers; enable WebSocket, preserve Host, and set X-Forwarded-Proto: https'),
        [
          input('proxyToken', {
            type: 'password',
            autocomplete: 'new-password',
            'data-ms-sensitive': '1',
            placeholder: cfg.proxyTokenConfigured ? L('已保存，留空沿用', 'Saved; leave blank to reuse') : L('点下方按钮生成并粘贴到请求头', 'Generate below and paste into proxy header'),
          }),
          btn('generate-proxy-token', L('生成并复制代理密钥', 'Generate and copy proxy key')),
        ]
      ),
    ];
  } else if (transport === 'tailscale-serve') {
    transportFields = [
      field(L('Tailscale HTTPS 地址（可选）', 'Tailscale HTTPS URL (optional)'), '', input('publicUrl', { type: 'url', value: pubUrlStr, placeholder: 'https://mac.tailnet-xxxx.ts.net' })),
      field(L('允许的 Tailscale 用户邮箱（逗号分隔）', 'Allowed Tailscale users (comma-separated)'), '', input('tailscaleUsers', { value: String(tsUsers), placeholder: 'alice@example.com' })),
    ];
  } else {
    transportFields = [
      renderSwitchRow(
        'allowLocalPairingWithoutEdge',
        'remote-local-pair',
        L('允许本机直接配对', 'Allow direct pairing on this computer'),
        L('仅在通过本机浏览器或 SSH 端口转发访问 http://127.0.0.1 时使用', 'For local browser or SSH port-forwarding on http://127.0.0.1'),
        localPairOn,
        doc
      ),
      copyHint(L('本机访问地址', 'Local URL'), ATTR_MS_REMOTE_TUNNEL_TARGET, tunnelTarget, 'copy-tunnel-target'),
    ];
  }

  const pairRole = state?.remotePairRole || 'observe';
  const pairTtl = Number(state?.remotePairTtl || 120);
  const pairing = state?.remotePairing;
  const qrToolsStyle = { style: { padding: '2px 0 0', justifyContent: 'center' } };
  let qrStageEl = null;
  if (pairing?.code && pairing.pairingUrl) {
    const isExpired = Number(pairing.expiresAt || 0) > 0 && Date.now() >= Number(pairing.expiresAt);
    if (isExpired) {
      qrStageEl = div(
        'agy-ms-remote-qr-stage',
        diagItem('warn', L('配对二维码已过期，请重新生成。', 'Pairing QR expired. Generate a new code.')),
        tools(btn('clear-pair', hideLbl), qrToolsStyle)
      );
    } else {
      let qrSvgEl = null;
      try { qrSvgEl = renderQrSvgEl(pairing.pairingUrl, { sizePx: 180, quietZone: 4, doc }); } catch {}
      const expStr = formatTsShort(pairing.expiresAt);
      const roleLbl = pairing.role === 'steer' ? collabLbl : viewOnlyLbl;
      qrStageEl = div(
        'agy-ms-remote-qr-stage',
        qrSvgEl ? div('agy-ms-remote-qr-box', qrSvgEl) : null,
        div('agy-ms-remote-qr-code', pairing.code),
        div('agy-ms-remote-qr-url', pairing.pairingUrl),
        div({ className: UI_AGY_MS_ROW_DESC, style: { margin: '0' } }, L(`权限：${roleLbl} · 过期：${expStr}`, `Role: ${roleLbl} · Expires: ${expStr}`)),
        tools([btn('copy-pair-url', L('复制链接', 'Copy URL')), btn('copy-pair-code', L('复制配对码', 'Copy code')), btn('clear-pair', hideLbl)], qrToolsStyle)
      );
    }
  }

  const activeDevices = isArray(st?.devices) ? st.devices.filter((d) => !d?.revokedAt) : [];
  const revokedCount = Number(st?.revokedDeviceCount || 0);
  const deviceNodes = activeDevices.length
    ? activeDevices.map((d) => {
        const isSteer = d.role === 'steer' || d.role === 'admin';
        const lastSeenStr = d.lastSeenAt ? formatTsShort(d.lastSeenAt) : L('未连接', 'Never');
        return div(
          'agy-ms-remote-dev-row',
          div(
            UI_AGY_MS_ROW_TEXT,
            div(UI_AGY_MS_ROW_TITLE, d.name),
            div('agy-ms-remote-dev-meta', span('agy-ms-remote-role-badge', isSteer ? collabLbl : viewOnlyLbl), span('', L(`最近活跃 ${lastSeenStr}`, `Last seen ${lastSeenStr}`)))
          ),
          div(
            'agy-ms-remote-dev-actions',
            actionButton(h, { doc, className: 'agy-ms-btn', 'data-ms-remote-device-id': d.deviceId, 'data-ms-remote-device-role': isSteer ? 'observe' : 'steer' },
              isSteer ? L('改为只读', 'Set to View only') : L('改为协作', 'Set to Collaborate')
            ),
            actionButton(h, { doc, className: 'agy-ms-btn is-danger', 'data-ms-remote-revoke': d.deviceId }, L('吊销', 'Revoke'))
          )
        );
      })
    : [renderDescRow(L('暂无已配对设备；生成配对二维码后即可扫码连接。', 'No paired devices yet. Generate a pairing QR code above to connect.'), doc)];

  const borderTop = { style: { borderTop: '1px solid var(--ms-border)' } };
  const gwEnableLbl = L('启用远程控制网关', 'Enable Remote Gateway');
  const gwCard = div(
    'agy-ms-card',
    div(
      'agy-ms-remote-hdr',
      renderRowText(gwEnableLbl, L('配对设备使用签名验证，连接方式由下方通道决定', 'Paired devices authenticate with keys over the selected method'), doc),
      actionButton(h, { doc, className: 'agy-ms-switch', role: 'switch', 'data-ms-remote-toggle': 'enabled', 'aria-label': gwEnableLbl, 'aria-checked': cfg.enabled ? 'true' : 'false' }, span(''))
    ),
    div(
      'agy-ms-remote-meta',
      span({ className: 'agy-ms-remote-pill', 'data-tone': pillTone }, span('agy-ms-remote-dot'), span('', pillText)),
      span('', `${L('宿主窗口', 'Hosts')}: ${Number(st?.hostCount || 0)}`),
      span('', `${L('网关指纹', 'Gateway fingerprint')}: ${fpShort}`)
    ),
    tools([btn('refresh', L('刷新状态', 'Refresh')), btn('diagnose', L('运行诊断', 'Diagnostics'))], borderTop),
    diagEl
  );

  const transportSec = section(L('连接方式', 'Connection Method'), [
    segRow(
      L('访问通道', 'Connection method'),
      L('推荐自有域名与 Cloudflare Tunnel，手机浏览器直接访问', 'Recommended: your domain with Cloudflare Tunnel for mobile browser access'),
      ATTR_MS_REMOTE_TRANSPORT,
      [
        ['cloudflare-access', L('Cloudflare 域名', 'Cloudflare Access')],
        ['trusted-proxy', L('反向代理', 'Reverse proxy')],
        ['loopback', L('仅本机', 'This computer only')],
        ['tailscale-serve', 'Tailscale'],
      ],
      transport,
      true,
      L('连接方式', 'Connection method')
    ),
    field(
      L('本地服务端口（默认 18791）', 'Local gateway port (default 18791)'),
      L('本机监听端口，通常保持 18791', 'Port on this computer (keep 18791 unless occupied)'),
      input('port', { type: 'number', min: '1024', max: '65535', value: portVal })
    ),
    ...transportFields,
    tools(btn('save-config', L('保存通道配置', 'Save connection settings')), borderTop),
  ]);

  const pairingSec = section(L('配对二维码', 'Pairing QR code'), [
    segRow(
      L('设备权限', 'Device permission'),
      L('只读仅查看进度与用量；协作可审批、发消息与压缩', 'View only shows progress and usage; Collaborate can approve, send, and compact'),
      ATTR_MS_REMOTE_PAIR_ROLE,
      [['observe', viewOnlyLbl], ['steer', collabLbl]],
      pairRole
    ),
    segRow(L('配对码有效期', 'Code validity'), '', ATTR_MS_REMOTE_PAIR_TTL, [[60, '60s'], [120, '2m'], [300, '5m']], pairTtl, false),
    tools(btn('pair', L('生成配对二维码', 'Generate pairing QR code')), borderTop),
    qrStageEl,
  ]);

  const devicesSec = section(L(`已配对设备（${activeDevices.length}）`, `Paired Devices (${activeDevices.length})`), [
    ...deviceNodes,
    revokedCount > 0 ? renderDescRow(L(`另有 ${revokedCount} 台已吊销记录`, `${revokedCount} revoked device(s) archived`), doc) : null,
  ]);

  const androidSec = h(
    'details',
    { className: UI_AGY_MS_DISCLOSURE, open: androidOn, doc },
    h('summary', { doc }, L('Android APK 打包选项', 'Android APK build options')),
    div(
      'agy-ms-card',
      renderSwitchRow(
        'androidIncludeUaTag',
        'remote-android-ua',
        L('打包时附加自定义 User-Agent 标记', 'Embed custom User-Agent tag in APK'),
        L('仅当反向代理或 WAF 按 User-Agent 放行私有客户端时开启', 'Enable only if your reverse proxy or WAF filters by User-Agent'),
        androidOn,
        doc
      ),
      androidOn
        ? field(L('自定义 User-Agent 标记（8–96 位字母、数字或 . _ / -）', 'Custom User-Agent tag (8–96 chars: A-Z, 0-9, . _ / -)'), '', [
            input('androidUaTag', { value: androidUaTag, placeholder: 'AGYRemote/your-private-tag' }),
            tools(
              [btn('generate-android-ua', L('生成随机标记', 'Generate tag')), btn('copy-android-ua', L('复制标记', 'Copy tag')), btn('save-android-build', L('保存打包配置', 'Save build config'))],
              { style: { padding: '4px 0 0' } }
            ),
          ])
        : null
    )
  );

  const noteEl = renderNote(
    L('设备密钥、配对码与远程通道设置仅保存在本机，不会随配置导出。吊销设备会立即断开连接。', 'Device keys, pairing codes, and transport settings stay stored on this computer and are excluded from exports. Revoking disconnects immediately.'),
    doc
  );

  return fragmentWithDoc(doc, gwCard, transportSec, pairingSec, devicesSec, androidSec, noteEl);
}
