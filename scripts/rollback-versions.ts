export type Versions = { api: string; web: string };
export type RollbackVersions = { previous?: Versions; recoveryApi?: string };

/**
 * The versions to return to if this revision goes wrong. recoveryApi is recorded
 * just before the first deploy, so once it exists the live versions may already
 * be this revision's own and an earlier attempt's record must be kept.
 */
export const rollbackVersions = (
  live: Versions,
  earlier?: RollbackVersions,
): RollbackVersions =>
  earlier?.recoveryApi
    ? { previous: earlier.previous, recoveryApi: earlier.recoveryApi }
    : { previous: live };
