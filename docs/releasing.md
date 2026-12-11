# Controlled production releases

Quality CI runs on main and codex branches. Besides build/type/lint/unit/audit checks, it creates an isolated PostgreSQL 18 database from empty, applies migrations twice, grants a restricted runtime role, seeds database service definitions and exercises two real Workers through Neon's WebSocket proxy. It runs the integration suite and the 100-customer contention proof. These fixtures are not production Neon and do not establish Neon throughput; actual Neon evidence remains separate.

Turbo preserves the package build graph and explicitly passes `CLOUDFLARE_ENV`, but build-result caching is disabled. Generated Worker configurations depend on environment selection and server-only source packages without separate compiled outputs; reusing a build before those inputs are fully modeled would be unsafe. Release/CI checks already build directly. Re-enable caching only after an environment/transitive-source invalidation proof. [Turbo cache configuration](https://turborepo.dev/docs/reference/configuration#cache).

CI uses pinned PostgreSQL/proxy image digests, loopback-only published ports and a private Docker network. The proxy can forward only to its fixture PostgreSQL container. Plain WebSocket transport is accepted only for the exact loopback `quickbus_ci` database/port and is forbidden by production configuration validation. The CI database allows 250 connections so a 100-request correctness burst does not test PostgreSQL's default 100-connection capacity ceiling. The runtime has no DDL, owner or role-management privilege and cannot edit service definitions. No production secrets are needed by this workflow.

## Local reproduction

Stop the application's local servers/inbox first; the harness refuses occupied app ports. Do not overwrite `.env` with CI values.

```sh
docker compose -f infra/compose.ci.yml up -d --wait
node --import tsx scripts/setup-ci.ts
node scripts/ci-integration.mjs
docker compose -f infra/compose.ci.yml down --volumes
```

The generated `.env.ci`, runtime vars and fixture logs remain ignored. Restart the normal inbox and `pnpm dev` afterward; the dev launcher restores its allowlisted runtime configuration from `.env`. Fixture code refuses production database names even if local flags are accidentally enabled.

## Release

Review the commits and verify the actual browser flows before merging. Merge by fast-forward to main, push and wait for that exact revision's Quality run. With the existing local Wrangler authorization and ignored `.env.production` configured:

```sh
node --import tsx scripts/release.ts --production --revision <full-main-commit> --ci-run <successful-Quality-run-id> --apply-migrations
```

Omit `--apply-migrations` when the reviewed schema/grants/service bootstrap are already applied. The script requires a clean main checkout equal to the pushed remote and successful exact-revision CI. A direct PostgreSQL advisory lock serializes release operators. The migrator separately serializes all migration runners. Production builds precede private API then web deployment. The guard captures previous/new Worker versions and source/CI identity under private ignored `artifacts/local/releases/`.

For P1 additive catalog migrations, the seed fills the complete rolling horizon and missing stop menus. After the private API replacement, the guard repeats bounded, trip-locked catalog backfill before deploying the web consumer. This covers a legacy-shaped trip published by the previous cron handler during rollout. Existing menus, IDs, quotes, reservations and customer choices are preserved. A failed backfill stops web deployment and requires deliberate recovery/retry.

The production environment is never bulk-uploaded or passed wholesale into Wrangler. Existing runtime secrets persist. Owner access stays in local migration/backup tooling; the API receives only its restricted role. Initial maintenance performs real runtime-role expiry/renewal while Cron configuration propagates; a later scheduled invocation must advance each success heartbeat independently.

HTTP probes are necessary but do not complete release acceptance. Use the normal HTTPS site in the browser: guest selection → Google/email OTP → restored selection → reserve → full reload → release, desktop/mobile. Verify no unexpected console/network failures, motion/reduced-motion, legacy read redirects, wrong-origin mutation rejection and the private API. Record evidence and tag only after those checks.

## Compatible rollback

Use the previous version IDs captured by the release. Re-running a revision that had already started deploying keeps the versions from its first attempt. Review that both versions use the current canonical origin and remain compatible with the additive schema. Never automatically reverse migrations, delete new reservations or restore a database over production.

```sh
pnpm exec wrangler rollback <previous-api-version> -c apps/api/wrangler.jsonc --env production
pnpm exec wrangler rollback <previous-web-version> -c apps/web/wrangler.jsonc
```

Check normal HTTPS and a real browser flow. To restore the exact newer versions without rebuilding, use `wrangler versions deploy <version>@100% --yes` for API then web with the corresponding config/environment. Trigger configuration is separate operational state: an older Worker without a scheduled handler cannot process the newer cron schedules. Keep such a drill brief and restore the scheduled-handler version promptly; investigate failed Cron events rather than ignoring them.

A live compatibility drill records actual times and source/Worker IDs. The separate [database recovery drill](recovery.md) restores only to an isolated disposable target.

Retain the P0 release as a known-good baseline for later rollbacks. Its native query-redaction policy must remain enabled as well as canonical origins, private API routing and schema compatibility. Versions predating that fix are not an approved authentication-logging baseline; verify provider settings after a rollback. Do not restore an old environment file or weaken monitoring to recover application code.

## Payment-aware rollout and rollback

First deploy the payment-aware API/web with PAYMENTS_ENABLED=false and all three
approved **test** provider secrets. This establishes a compatible rollback version
before any PAYMENT_PENDING/CONFIRMED state can be created publicly. Then enable
admission in a second reviewed exact-CI deployment. Keep recovery/webhooks running
when admission is disabled. The release primes the payment worker and refuses
nonzero financial/inventory invariant counts before replacing Workers.

Do not roll back a payment-enabled release to the earlier unpaid-only API. Its
expiry/availability queries do not understand the new booking states. Record the
payment-aware disabled versions as the rollback baseline; preserve database rows,
credentials, query redaction and canonical routes. A forced process termination
can leave a valid lease; allow expiry/reclaim and reconcile provider reads rather
than manually issuing another financial mutation.

After enabling, repeat real hosted sandbox success, failure, explicit retry,
late-capture refund, full reload and desktop/mobile HTTPS/CSP acceptance. Provider
webhook intake and independently fetched financial state must be evidenced.
Synthetic fault tests supplement these journeys; they do not replace them.

## Lifecycle-aware rollback baseline

Before replacing the serving API, the release guard uploads the exact reviewed
new implementation with PAYMENTS_ENABLED=false. It records recoveryApi from
Wrangler's structured version-upload output. Uploading alone does not change
traffic. This baseline understands trip-drain jobs, cancellation history and
notification delivery while refusing new checkout; older releases may not.
Existing provider credentials and recovery stay enabled. The deployed web version
already understands these lifecycle states and can remain during API recovery.

Use the recorded recoveryApi explicitly with `wrangler versions deploy
<recoveryApi>@100% --yes -c apps/api/wrangler.jsonc --env production`, then verify
status/recovery in the normal browser. Restore the captured enabled API version
explicitly after the drill. Preserve private routing, query redaction and secrets.
[Wrangler structured operation output](https://developers.cloudflare.com/workers/wrangler/system-environment-variables/).

An older in-flight Worker can confirm during the additive migration/deployment
window after legacy-email backfill. The notification minute worker repairs at
most three missing confirmation intents using persisted confirmation events and
the unique booking/kind key. It never changes SKIPPED or SENT history. Normal
confirmation still enqueues atomically. This closes the upgrade gap without a
second message transport or replaying historical mail. The aggregate restore
and release audit detects a missing confirmation intent independently.
