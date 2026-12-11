import { expect, test } from 'vitest';
import { rollbackVersions } from '../../scripts/rollback-versions';

test('a re-run never records its own revision as the one to roll back to', () => {
  const before = { api: 'old-api', web: 'old-web' };
  const halfDeployed = { api: 'new-api', web: 'old-web' };

  const first = rollbackVersions(before);
  expect(first).toEqual({ previous: before });
  // Nothing was deployed, so whatever is live now is still the right target.
  const changed = { api: 'new-secret-api', web: 'old-web' };
  expect(rollbackVersions(changed, first)).toEqual({ previous: changed });

  const started = { ...first, recoveryApi: 'recovery' };
  const second = rollbackVersions(halfDeployed, started);
  expect(second).toEqual(started);
  expect(rollbackVersions(halfDeployed, second)).toEqual(started);
});
