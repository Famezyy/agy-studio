/**
 * Automation Broker — Anti-Nagging 3-Class Policy Classifier
 * (GREEN, AMBER_ROUTINE, AMBER_CONSEQUENTIAL, RED) + Cross-Tier Anti-Circumvention.
 * L2 Daemon module: pure Node built-ins + L1 protocol constants only.
 */
import { APPROVAL_CLASSES, ERROR_CODES } from '../../../shared/automation-protocol.mjs';
import { normalizeAppKey, normalizeOrigin } from './grants.mjs';

const BROWSER_READONLY_OPS = new Set([
  'browser_list_slots',
  'browser_open',
  'browser_tabs',
  'browser_observe',
  'browser_scroll',
  'browser_wait',
  'browser_console',
  'browser_network',
]);

const COMPUTER_DISCOVERY_OPS = new Set([
  'computer_apps',
  'computer_windows',
  'computer_release',
  'computer_wait',
]);

const BROWSER_APP_RE = /\b(google chrome|chrome|chromium|com\.google\.chrome|chrome\.exe|microsoft edge|msedge|brave browser|brave|arc browser|com\.brave\.browser|com\.microsoft\.edgemac|company\.thebrowser\.browser|vivaldi)\b/i;

const OWN_UI_RE = /(data-maga-own|maga-approval|maga-hud|agy-approval|agy-automation-hud|antigravity.{0,24}(approval|hud|takeover))/i;

const OS_SECURITY_DIALOG_RE = /\b(securityagent|com\.apple\.securityagent|coreservicesuiagent|usernotificationcenter|consent\.exe|credentialuibroker|user account control|\buac\b|windows security|touch id|privacy & security|tcc dialog|allow.+control your computer|accessibility access)\b/i;

const PASSWORD_MANAGER_RE = /\b(1password|onepassword|bitwarden|keepass|keepassxc|keychain|lastpass|dashlane|enpass|nordpass|proton ?pass|icloud passwords)\b/i;

const PASSWORD_FIELD_RE = /\b(password|passphrase|passwd|current-password|new-password|secret[-_ ]?key|private[-_ ]?key|seed[-_ ]?phrase|recovery[-_ ]?phrase|api[-_ ]?key|pin[-_ ]?code)\b/i;

const OTP_RE = /\b(otp|2fa|mfa|totp|two[- ]?factor|one[- ]?time[- ]?(code|passcode|password)|verification[- ]?code|authenticator|sms[- ]?code|security[- ]?code)\b/i;

const BANKING_PAYMENT_HOST_RE = /(checkout\.stripe\.com|paypal\.com|venmo\.com|chase\.com|bankofamerica\.com|wellsfargo\.com|citi\.com|citibank\.|hsbc\.|capitalone\.com|americanexpress\.com|alipay\.com|pay\.google\.com|billing\.stripe\.com)/i;

const BANKING_PAYMENT_CONTENT_RE = /\b(credit[- ]?card|debit[- ]?card|card[- ]?number|cvv|cvc|iban|routing[- ]?number|wire[- ]?transfer|bank[- ]?transfer|online[- ]?banking|checkout|payment[- ]?(method|details|form)|pay[- ]?now|complete[- ]?payment)\b/i;

const CONSEQUENTIAL_ACTION_KINDS = new Set([
  'submit',
  'send',
  'publish',
  'delete',
  'purchase',
  'external_share',
  'external-share',
  'share',
  'foreground',
]);

const CONSEQUENTIAL_LABEL_RE = /\b(submit|send|publish|delete|remove permanently|erase|purchase|buy now|place order|external[- ]?share|share publicly|make public|invite externally|transfer ownership|deploy|merge pull request)\b/i;

const DESTRUCTIVE_MENU_RE = /\b(quit|shut down|restart|log out|empty trash|erase|format|uninstall|delete permanently|factory reset)\b/i;

const PRIVATE_INBOX_DASHBOARD_HOST_RE = /(^|\.)(mail\.google\.com|gmail\.com|outlook\.live\.com|outlook\.office\.com|outlook\.office365\.com|mail\.yahoo\.com|mail\.proton\.me|app\.slack\.com|notion\.so|linear\.app|console\.aws\.amazon\.com|console\.cloud\.google\.com|portal\.azure\.com|intranet\.|internal\.|admin\.|corp\.)/i;

const PRIVATE_HOST_SUFFIX_RE = /\.(local|internal|intranet|corp|lan|home\.arpa)$/i;

function isPrivateHostname(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0') return true;
  if (PRIVATE_HOST_SUFFIX_RE.test(h)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  const m172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
  if (m172) {
    const oct = Number(m172[1]);
    if (oct >= 16 && oct <= 31) return true;
  }
  return false;
}

export function isPrivateOrAuthenticatedOrigin(rawUrlOrOrigin, target = {}) {
  if (target.isPrivateOrigin === true || target.authenticated === true) return true;
  if (['inbox', 'mail', 'private_dashboard', 'intranet', 'internal'].includes(target.category)) {
    return true;
  }
  if (!rawUrlOrOrigin || typeof rawUrlOrOrigin !== 'string') return false;
  try {
    const u = new URL(rawUrlOrOrigin);
    if (u.protocol === 'file:') return true;
    if (isPrivateHostname(u.hostname)) return true;
    if (PRIVATE_INBOX_DASHBOARD_HOST_RE.test(u.hostname)) return true;
  } catch {}
  return false;
}

function normalizeShortcut(args = {}, target = {}) {
  const raw = args.shortcut || args.combo || args.key || target.shortcut || '';
  const mods = Array.isArray(args.modifiers) ? args.modifiers : [];
  const combined = mods.length > 0 && raw ? `${mods.join('+')}+${raw}` : String(raw || '');
  return combined.trim().toLowerCase().replace(/\s+/g, '');
}

function isDestructiveShortcut(shortcut) {
  if (!shortcut) return false;
  const parts = new Set(
    shortcut
      .split('+')
      .map((p) => {
        if (p === 'command' || p === 'cmd' || p === 'meta' || p === 'super' || p === 'win') return 'meta';
        if (p === 'option' || p === 'opt' || p === 'alt') return 'alt';
        if (p === 'control' || p === 'ctrl') return 'ctrl';
        if (p === 'delete' || p === 'del' || p === 'backspace') return 'del';
        return p;
      })
      .filter(Boolean),
  );
  if (parts.has('meta') && parts.has('q')) return true;
  if (parts.has('alt') && parts.has('f4')) return true;
  if (parts.has('meta') && parts.has('r')) return true;
  if (parts.has('shift') && parts.has('del')) return true;
  if (parts.has('ctrl') && parts.has('alt') && parts.has('del')) return true;
  if (parts.has('meta') && parts.has('alt') && parts.has('esc')) return true;
  return false;
}

function collectStrings(...values) {
  return values
    .filter((v) => typeof v === 'string' && v.trim())
    .join(' ');
}

function detectRedReason({ target = {}, args = {}, rawUrl = '', appStr = '' }) {
  if (
    target.isMagaOwn === true ||
    target.dataMagaOwn === true ||
    target.attributes?.['data-maga-own'] !== undefined ||
    OWN_UI_RE.test(collectStrings(target.selector, args.selector, target.windowTitle, target.app, target.label))
  ) {
    return 'own_approval_or_hud_ui';
  }
  if (
    target.isOsSecurityDialog === true ||
    OS_SECURITY_DIALOG_RE.test(collectStrings(appStr, target.bundleId, target.windowTitle, target.role))
  ) {
    return 'os_security_dialog';
  }
  if (
    PASSWORD_MANAGER_RE.test(collectStrings(appStr, target.bundleId, target.windowTitle, rawUrl))
  ) {
    return 'password_manager_surface';
  }
  if (
    target.isOtp === true ||
    target.inputType === 'otp' ||
    target.autocomplete === 'one-time-code' ||
    OTP_RE.test(collectStrings(target.fieldName, target.label, target.ariaLabel, target.selector, args.selector, target.windowTitle, rawUrl))
  ) {
    return 'otp_or_2fa_surface';
  }
  if (
    target.inputType === 'password' ||
    target.role === 'password' ||
    target.autocomplete === 'current-password' ||
    target.autocomplete === 'new-password' ||
    PASSWORD_FIELD_RE.test(collectStrings(target.fieldName, target.label, target.ariaLabel, target.selector, args.selector, target.placeholder))
  ) {
    return 'credential_or_password_field';
  }
  if (
    target.isPayment === true ||
    target.autocomplete === 'cc-number' ||
    target.autocomplete === 'cc-csc' ||
    BANKING_PAYMENT_HOST_RE.test(rawUrl) ||
    BANKING_PAYMENT_CONTENT_RE.test(collectStrings(rawUrl, target.windowTitle, target.fieldName, target.label, target.ariaLabel))
  ) {
    return 'banking_or_payment_surface';
  }
  return null;
}

export function classifyAction({
  tier,
  operation = '',
  args = {},
  target = {},
  task = null,
} = {}) {
  const effectiveTier = tier || (String(operation).startsWith('computer_') ? 'computer' : 'browser');
  const rawUrl = String(target.url || target.origin || args.url || args.origin || '');
  const origin = normalizeOrigin(rawUrl);
  const appRaw = String(target.bundleId || target.app || args.bundleId || args.app || '');
  const appKey = normalizeAppKey(appRaw);
  const scopeKey = effectiveTier === 'computer'
    ? (appKey ? `app:${appKey}` : 'app:desktop')
    : (origin ? `origin:${origin}` : 'origin:browser');

  // 1. Cross-tier anti-circumvention: computer tier targeting Chrome/browser governed by browser tier
  if (effectiveTier === 'computer' && !COMPUTER_DISCOVERY_OPS.has(operation)) {
    const appText = collectStrings(target.app, target.bundleId, target.processName, target.windowTitle, args.app, args.bundleId);
    const isBrowserTarget = target.governedByBrowser === true
      || (target.governedByBrowser !== false && BROWSER_APP_RE.test(appText));
    if (isBrowserTarget) {
      return {
        cls: APPROVAL_CLASSES.RED,
        reason: 'cross_tier_browser_circumvention',
        scopeKey,
        consequential: true,
        requiresBlackout: false,
        refused: true,
        blocked: true,
        errorCode: ERROR_CODES.POLICY_BLOCKED,
        message: 'Computer tier cannot target browser windows governed by the browser tier',
      };
    }
  }

  // 2. RED (mandatory takeover + immediate blackout — NEVER downgraded)
  const redReason = detectRedReason({ target, args, rawUrl, appStr: collectStrings(target.app, target.bundleId, args.app) });
  if (redReason) {
    return {
      cls: APPROVAL_CLASSES.RED,
      reason: redReason,
      scopeKey,
      consequential: true,
      requiresBlackout: true,
      refused: false,
      blocked: false,
    };
  }

  // 3. AMBER_CONSEQUENTIAL (ALWAYS Allow once, never promoted to task-wide grant)
  if (operation === 'browser_file') {
    return {
      cls: APPROVAL_CLASSES.AMBER_CONSEQUENTIAL,
      reason: 'file_upload_assignment',
      scopeKey,
      consequential: true,
      requiresBlackout: false,
      refused: false,
      blocked: false,
    };
  }
  if (target.requiresForeground === true || args.requiresForeground === true || args.activateForeground === true) {
    return {
      cls: APPROVAL_CLASSES.AMBER_CONSEQUENTIAL,
      reason: 'requires_foreground_activation',
      scopeKey,
      consequential: true,
      requiresBlackout: false,
      refused: false,
      blocked: false,
    };
  }
  const shortcut = normalizeShortcut(args, target);
  if (isDestructiveShortcut(shortcut)) {
    return {
      cls: APPROVAL_CLASSES.AMBER_CONSEQUENTIAL,
      reason: 'destructive_system_shortcut',
      scopeKey,
      consequential: true,
      requiresBlackout: false,
      refused: false,
      blocked: false,
    };
  }
  if (
    operation === 'computer_menu' &&
    DESTRUCTIVE_MENU_RE.test(collectStrings(args.menuPath, args.item, target.label, target.text))
  ) {
    return {
      cls: APPROVAL_CLASSES.AMBER_CONSEQUENTIAL,
      reason: 'destructive_system_menu_action',
      scopeKey,
      consequential: true,
      requiresBlackout: false,
      refused: false,
      blocked: false,
    };
  }
  const actionKind = String(target.actionKind || args.actionKind || '').toLowerCase();
  const labelText = collectStrings(target.label, target.text, target.ariaLabel, args.menuPath);
  const isMutatingAction = !BROWSER_READONLY_OPS.has(operation) && !COMPUTER_DISCOVERY_OPS.has(operation);
  if (
    target.consequential === true ||
    args.consequential === true ||
    CONSEQUENTIAL_ACTION_KINDS.has(actionKind) ||
    target.inputType === 'submit' ||
    target.role === 'submit' ||
    (isMutatingAction && CONSEQUENTIAL_LABEL_RE.test(labelText))
  ) {
    return {
      cls: APPROVAL_CLASSES.AMBER_CONSEQUENTIAL,
      reason: actionKind ? `consequential_${actionKind}` : 'consequential_mutation',
      scopeKey,
      consequential: true,
      requiresBlackout: false,
      refused: false,
      blocked: false,
    };
  }

  // 4. Browser tier: private/authenticated origin protection + public anti-nagging
  if (effectiveTier === 'browser') {
    const isPrivate = isPrivateOrAuthenticatedOrigin(rawUrl, target);
    if (isPrivate && origin) {
      const hasPrivateGrant = Boolean(task?.grantedPrivateOrigins?.has(origin));
      if (!hasPrivateGrant) {
        return {
          cls: APPROVAL_CLASSES.AMBER_ROUTINE,
          reason: 'private_origin_scope_expansion',
          scopeKey: `private_origin:${origin}`,
          scopeType: 'privateOrigin',
          scopeValue: origin,
          consequential: false,
          requiresBlackout: false,
          refused: false,
          blocked: false,
        };
      }
      return {
        cls: APPROVAL_CLASSES.GREEN,
        reason: 'private_origin_granted',
        scopeKey: `private_origin:${origin}`,
        consequential: false,
        requiresBlackout: false,
        refused: false,
        blocked: false,
      };
    }

    if (BROWSER_READONLY_OPS.has(operation)) {
      return {
        cls: APPROVAL_CLASSES.GREEN,
        reason: 'public_readonly_browser_action',
        scopeKey,
        consequential: false,
        requiresBlackout: false,
        refused: false,
        blocked: false,
      };
    }

    if (origin && task?.grantedOrigins?.has(origin)) {
      return {
        cls: APPROVAL_CLASSES.GREEN,
        reason: 'origin_already_granted',
        scopeKey,
        consequential: false,
        requiresBlackout: false,
        refused: false,
        blocked: false,
      };
    }

    return {
      cls: APPROVAL_CLASSES.AMBER_ROUTINE,
      reason: 'new_origin_mutation',
      scopeKey,
      scopeType: 'origin',
      scopeValue: origin,
      consequential: false,
      requiresBlackout: false,
      refused: false,
      blocked: false,
    };
  }

  // 5. Computer tier: passive discovery vs first interaction with a new desktop app
  if (COMPUTER_DISCOVERY_OPS.has(operation)) {
    return {
      cls: APPROVAL_CLASSES.GREEN,
      reason: 'computer_discovery_action',
      scopeKey,
      consequential: false,
      requiresBlackout: false,
      refused: false,
      blocked: false,
    };
  }

  if (appKey && task?.grantedApps?.has(appKey)) {
    return {
      cls: APPROVAL_CLASSES.GREEN,
      reason: 'app_already_granted',
      scopeKey,
      consequential: false,
      requiresBlackout: false,
      refused: false,
      blocked: false,
    };
  }

  return {
    cls: APPROVAL_CLASSES.AMBER_ROUTINE,
    reason: 'new_app_interaction',
    scopeKey,
    scopeType: 'app',
    scopeValue: appKey,
    consequential: false,
    requiresBlackout: false,
    refused: false,
    blocked: false,
  };
}
