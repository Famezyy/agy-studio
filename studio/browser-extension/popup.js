/**
 * Pure-DOM MV3 popup controller for AGY Studio Browser Bridge.
 * Uses textContent and attributes only; no inline scripts or HTML injection.
 */
const STATUS_LABELS = Object.freeze({
  connected: 'Connected',
  broker_offline: 'Broker Offline',
  disconnected: 'Disconnected',
});

export function initPopup({
  doc = globalThis.document,
  chromeApi = globalThis.chrome,
} = {}) {
  if (!doc) return null;
  const statusEl = doc.getElementById('status-badge');
  const idEl = doc.getElementById('installation-id');
  const aliasInput = doc.getElementById('alias-input');
  const saveBtn = doc.getElementById('save-alias');
  const stopBtn = doc.getElementById('emergency-stop');
  const feedbackEl = doc.getElementById('feedback');

  function renderStatus(state) {
    const conn = state?.connectionStatus || 'disconnected';
    if (statusEl) {
      statusEl.setAttribute('data-state', conn);
      statusEl.textContent = STATUS_LABELS[conn] || 'Disconnected';
    }
    if (idEl) {
      idEl.textContent = state?.installationId || 'Unavailable';
    }
    if (aliasInput && typeof state?.alias === 'string' && !aliasInput.value) {
      aliasInput.value = state.alias;
    }
  }

  function setFeedback(text) {
    if (feedbackEl) feedbackEl.textContent = String(text || '');
  }

  async function refresh() {
    if (!chromeApi?.runtime?.sendMessage) return;
    try {
      const status = await chromeApi.runtime.sendMessage({ type: 'popup.getStatus' });
      renderStatus(status);
    } catch {
      renderStatus({ connectionStatus: 'disconnected', installationId: 'Unavailable' });
    }
  }

  if (saveBtn) {
    saveBtn.addEventListener('click', async () => {
      if (!chromeApi?.runtime?.sendMessage) return;
      const alias = String(aliasInput?.value || '').trim();
      try {
        await chromeApi.runtime.sendMessage({ type: 'popup.setAlias', alias });
        setFeedback('Profile alias saved.');
      } catch {
        setFeedback('Failed to save alias.');
      }
    });
  }

  if (stopBtn) {
    stopBtn.addEventListener('click', async () => {
      if (!chromeApi?.runtime?.sendMessage) return;
      try {
        await chromeApi.runtime.sendMessage({ type: 'popup.emergencyStop' });
        setFeedback('Automation leases revoked.');
      } catch {
        setFeedback('Revoke request failed.');
      }
    });
  }

  refresh();
  return { refresh, renderStatus, setFeedback };
}

if (typeof globalThis.document !== 'undefined' && typeof globalThis.chrome !== 'undefined') {
  initPopup();
}
