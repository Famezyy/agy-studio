/**
 * Re-export facade preserving Remote Control cascade-lock imports on top of
 * the shared persisted daemon cascade lease & monotonic fence registry.
 */
export {
  DEFAULT_LOCK_STALE_MS,
  DEFAULT_RECENT_WRITE_COOLDOWN_MS,
  acquireCascadeLease,
  defaultIsPidAlive,
  isCascadeWriteActive,
  isCascadeWriteActiveOrRecent,
  isCascadeWriteRecent,
  markCascadeWritten,
  releaseCascadeLease,
  resetCascadeWriteLocksForTest,
  validateCascadeFence,
  withCascadeWriteLock,
} from '../cascade-lease.mjs';
