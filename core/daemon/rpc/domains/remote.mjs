import { defineLazyService } from '../registry.mjs';

defineLazyService([
  'remote.status.get',
  'remote.config.save',
  'remote.pairing.create',
  'remote.device.revoke',
  'remote.deviceRole.update',
  'remote.diagnostics.run',
], () => import('../../remote/settings-rpc.mjs'), 'handleRemoteSettingsRpc');
