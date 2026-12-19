# Maintenance evidence

An administrator session can use Project settings or `opsifier readiness`. The corresponding request is `POST /api/v1/projects/{project}/maintenance`. This endpoint never accepts measurements, connection details, SQL, arbitrary paths or commands. The server operator approves the producer and mounts its UTF-8 JSON files read-only under `$OPSIFIER_DATA_DIR/maintenance`. Use regular files under 256 KiB, replace atomically and restrict writers. This directory is a trust boundary. A writable mount accessible to an application or agent would allow forged attestations.

## Check a runtime requirement

Run `opsifier readiness preview shop --json` to obtain `preview.projectCreatedAt`. Use that exact timestamp in `shop.rules.json`. The timestamp prevents reuse after deleting and recreating a project. Replace the example revision with the deployed commit and target with the corresponding profile access reference.

```json
{
  "projectCreatedAt": "2026-12-01T00:00:00.000Z",
  "rules": [
    {
      "id": "stage-db",
      "kind": "engine",
      "ruleVersion": "v1",
      "family": "mysql",
      "minimum": "8.0.0",
      "source": "stage-primary",
      "target": "stage-web",
      "environment": "staging",
      "revision": "r1",
      "maxAgeSeconds": 600
    },
    {
      "id": "live-db",
      "kind": "engine",
      "ruleVersion": "v1",
      "family": "mysql",
      "minimum": "8.0.0",
      "source": "primary",
      "target": "live-web",
      "environment": "production",
      "revision": "r1",
      "maxAgeSeconds": 600
    }
  ]
}
```

Have a trusted collector measure the application's **active connection** on each deployment and periodically. Use a different file for every rule and replace it when the connection changes. Remove the old observation immediately when the binding becomes uncertain. A completed provisioning job or HTTP response cannot establish the active version.

`shop.stage-db.json`

```json
{
  "source": "stage-primary",
  "target": "stage-web",
  "environment": "staging",
  "revision": "r1",
  "observedAt": "2026-12-19T10:00:00.000Z",
  "family": "mysql",
  "version": "8.0.35"
}
```

`shop.live-db.json`

```json
{
  "source": "primary",
  "target": "live-web",
  "environment": "production",
  "revision": "r1",
  "observedAt": "2026-12-19T10:00:00.000Z",
  "family": "mysql",
  "version": "5.7.39"
}
```

```sh
opsifier readiness evaluate shop stage-db --json
opsifier readiness evaluate shop live-db --json
opsifier readiness show shop DECISION_ID --json
opsifier readiness invalidate shop DECISION_ID
opsifier readiness restore shop DECISION_ID
```

For fresh samples, staging passes and production fails. Missing, malformed, future, mismatched or expired measurements return `unknown`. Invalid rule configurations are refused. An observation is recorded once per distinct decision. Responses include the requested decision first, plus recent history. An HTTP success means the request completed. Inspect the verdict before acting.

Pass up to five decision IDs as `evidenceIds` on an execution to enforce the checks. The engine verifies each stored result against the current observation, role, target access reference and validated commit at policy checks, including after approval. Post-deployment runs use production, custom checks use their configured role and other plans use staging. A failed, unknown or invalidated decision blocks execution. Restoration retains the audit trail and never extends the validity period. Historical results describe the time of measurement. Evaluate again for a current verdict.

## Preview a staging copy

Example `shop.preview.json` from a trusted inventory. Identify the active connection through the running application's configuration. Use logical references only. The interval must be current and at most 24 hours.

```json
{
  "projectCreatedAt": "2026-12-01T00:00:00.000Z",
  "revision": "r1",
  "connection": "live-web",
  "policy": "sample-v1",
  "exclusions": ["sessions", "media"],
  "observedAt": "2026-12-19T10:00:00.000Z",
  "expiresAt": "2026-12-19T11:00:00.000Z",
  "sources": [
    {
      "id": "primary",
      "active": true,
      "readOnly": true,
      "family": "mysql",
      "version": "8.0.35",
      "estimatedBytes": 4096
    },
    {
      "id": "archive",
      "active": false,
      "readOnly": true,
      "family": "mysql",
      "version": "5.7.39",
      "estimatedBytes": 2048
    }
  ],
  "target": {
    "id": "new-staging",
    "environment": "staging",
    "fresh": true,
    "isolated": true,
    "availableBytes": 40960
  },
  "loadAcceptable": true,
  "sanitizationAvailable": true
}
```

`opsifier readiness preview shop --json` reads metadata only. Resolve missing metadata, ambiguous or writable sources, capacity, isolation, sanitizer and expiry blockers before proceeding. Refresh after any change. The plan ID covers the whole inventory, project instance and signed-in user. A preview never authorizes a transfer.

## Run one approved copy

The production observation above would block this example. Only after independently measuring a compatible live engine matching the preview, evaluate `live-db` again. A separate authorized human must review the plan and arrange a fresh `shop.order.json` through the protected operator channel. Replace both ID placeholders with the corresponding 64-character hexadecimal IDs and use the exact preview actor. The reviewer must differ from the executing user. Keep this file available throughout the operation. Use a unique order reference and expire it no later than the plan.

```json
{
  "order": "trial-01",
  "plan": "PLAN_ID",
  "actor": "EXECUTOR_ID",
  "requestedBy": "reviewer",
  "decisionId": "DECISION_ID",
  "expiresAt": "2026-12-19T10:09:00.000Z"
}
```

```sh
opsifier readiness start shop trial-01 PLAN_ID --json
opsifier readiness status shop RUN_ID --json
opsifier readiness resume shop RUN_ID --json
opsifier readiness cancel shop RUN_ID --json
```

Use the first returned copy's `id` as `RUN_ID`. Poll status until ready or interrupted. Replaying an order returns its original run. Use resume only after reviewing an interruption. It requests proof of the uncertain phase and continues only on a confirmed match. If proof is unavailable, cancel and verify cleanup. Cancellation also retires a ready copy. Retirement runs at startup and every 30 seconds. A `cleanup_required` status requires investigation until `removed` is confirmed. An expired target must enforce its own deletion even when the panel is offline.

### Operator integration

The panel ships without any database credentials or preconfigured staging destination. Run the [connector library](../apps/server/src/features/maintenance/source-worker.ts) as a single separate process inside the trusted source perimeter. Supply the following integration before enabling copies.

- Bind `connectorServer(sourceWorker(db, source, target))` only to the protected Unix socket mounted at `$OPSIFIER_DATA_DIR/maintenance/staging.sock`. Use a private durable SQLite database on encrypted storage for the connector journal. Restrict access, enforce retention independently and retain order tombstones. The panel receives phase receipts with snapshot fingerprints and counts.
- Implement `SourceAdapter.approve` against the independent order and live inventory. Match project instance, actor, reviewer, order, scope, revision, policy, load, capacity, engine, active connection and expiry. Reject any drift. Open a dedicated read-only MySQL or MariaDB connection to the active database. The [snapshot reader](../apps/server/src/features/maintenance/sanitize.ts) supports InnoDB and up to 100,000 included rows. Map every table and column explicitly. Use `"exclude"` for sessions and private media, `{"key":"person"}` and `{"reference":"person"}` to remap related IDs, `{"alias":"email"}` for sample addresses and `{"constant":null}` for discarded text. Disable real accounts and integrations. Validate schema, counts, relationships and forbidden markers in `validate` before transfer. Never log rows or SQL.
- Implement `StagingAdapter` for an encrypted, isolated staging environment. Reserve a fresh resource per run, block outbound traffic including mail, payments and callbacks, disable jobs and provide an independent expiry. Enforce these conditions throughout. Import the sanitized snapshot once over a protected channel, verify schema, counts, relationships and markers, then start and health-check. Keep durable receipts for read-only inspection. Remove only resources owned by the exact run, with no transfer back. The adapter must confirm absence and prevent late writes after cancellation.

See the [local simulation](../apps/server/src/features/maintenance/copies.test.ts) for the adapter contracts and interrupted import. It uses a simulated reader and SQLite staging. A real deployment requires its own reviewed policy, adapters and isolation tests.

## Require evidence for a target

Add `"requiredEvidence":[{"rule":"stage-db","ruleVersion":"v1"}]` to the staging target in the project profile to make the check mandatory. Each target accepts up to five unique rules. Use a single target for that role. Keep the approved rule file under operator control. Increment the version when its meaning changes. Include the corresponding decision IDs as `evidenceIds` in the execution file. Missing or mismatched evidence blocks execution even if the caller omitted the property. Existing profiles without requirements keep their previous behavior.

`opsifier readiness evaluate` returns exit code 1 with a JSON report on standard output for a failed, indeterminate or invalidated evaluation. Check the exit code and the first decision. Listing historical records does not refresh them.

## Measure log coverage

Add a rule like this to the `rules` array of `shop.rules.json`. Use an explicit start (inclusive), end (exclusive) and fixed bucket duration. Calculate the boundaries in the declared time zone, then encode each instant in UTC with milliseconds. When clocks change, use hourly buckets to cover the actual elapsed time.

```json
{
  "id": "public-errors",
  "kind": "logs",
  "ruleVersion": "v1",
  "source": "http",
  "target": "live-web",
  "environment": "production",
  "revision": "r1",
  "format": "http-json-v1",
  "zone": "UTC",
  "filter": "public-v1",
  "from": "2026-12-18T10:00:00.000Z",
  "to": "2026-12-19T10:00:00.000Z",
  "bucketSeconds": 86400,
  "metric": "errorRate",
  "thresholdBps": 200,
  "maxAgeSeconds": 900
}
```

The corresponding `shop.public-errors.json` contains counts only. Run `opsifier readiness evaluate shop public-errors --json`. The sample fails at 5.73%. The comparison uses the exact integer ratio before rounding. The threshold of 200 basis points requires a rate strictly below 2%.

```json
{
  "ruleVersion": "v1",
  "source": "http",
  "target": "live-web",
  "environment": "production",
  "revision": "r1",
  "format": "http-json-v1",
  "zone": "UTC",
  "filter": "public-v1",
  "from": "2026-12-18T10:00:00.000Z",
  "to": "2026-12-19T10:00:00.000Z",
  "bucketSeconds": 86400,
  "metric": "errorRate",
  "observedAt": "2026-12-19T10:01:00.000Z",
  "buckets": [
    {
      "from": "2026-12-18T10:00:00.000Z",
      "to": "2026-12-19T10:00:00.000Z",
      "requests": 855,
      "errors": 49,
      "hits": 0,
      "rejected": 0,
      "complete": true
    }
  ]
}
```

Use distinct rules for `absence` (zero matching hits over seven days) and `depth` (continuous coverage over thirty days). Set the exact bounds and omit `thresholdBps` for both. An old line, a successful search or an empty result cannot certify continuity. The producer must independently establish the complete inventory, including evidence for idle intervals. The report includes missing bucket count, first gap and rejected records. Invalid formats, unknown zones, inconsistent or incomplete coverage, parsing failures and rates without requests return `unknown`. Age starts at the end of the window. Reissuing an old report cannot refresh it.

### Source integration

Run [aggregateBucket](../apps/server/src/features/maintenance/log-source.ts) on the source. Supply an immutable inventory of rotation IDs and half-open record positions for each bucket, a local iterable of records and a reviewed filter function matching the configured version. The producer is responsible for rotation inventory, continuity monitoring, time zone conversion, filter selection and atomic publication. Fail closed if a rotation may be missing. Do not delete logs. The panel has no access to the raw records.

The bundled reader accepts JSON records with UTC `at` and integer HTTP `status`. It counts included 5xx responses and signature matches selected by the filter. Limit each bucket to 100,000 records and each file to 1,024 buckets within the size limit above. Retry by rereading the same immutable inventory. Identical positions with the same content count once. Distinct positions count separately even with identical text. Conflicting replays prevent certification. Export only the returned bucket and approved metadata. Never send line text, paths, raw signatures, client identifiers or rotation names to the panel.

## Versioned log criteria

The [synthetic configuration](examples/readiness-v2/shop.rules.json) uses UTC test dates. Run it in the local test harness. For a field deployment replace the dates, project creation time, source and target references and revision. Keep the interval within 1,024 buckets. Give each rule a distinct ID, version its predicates and increment `ruleVersion` whenever the population, event or policy changes.

Use [collectWindow](../apps/server/src/features/maintenance/log-source.ts) inside the source perimeter. Give it one approved rule, a local registry of population and signature predicates for that source, certified intervals, the observation time and optionally the incident state. See the [runnable collector example](../apps/server/src/features/maintenance/criteria.test.ts). Each interval has the original rotation identities and ordinal ranges, local lines, and any required retention or delivery evidence. Never calculate completeness from the first and last lines. Certify an idle interval using an inventory span with equal first and end positions. If the inventory is unavailable, omit the interval or supply an empty inventory. Revoke the observation on collection failure. Never hot-load code from a rule file.

- `filter` selects the admissible population. `event` selects an exact numeric status such as 404, 301 or 500, the string `"5xx"` or an object such as `{"signature":"timeout-v2"}`. The signature is a local predicate reference. Use `application-json-v1` for application records with an `at` timestamp and no HTTP requirement. Malformed or indeterminate records must cause the predicate to throw. Exclude a record only when it is known to be outside the population.
- Publish only the result of `collectWindow` as `shop.<id>.json`. The sample echoes the existing binding, window and rule version plus `ruleId`, the selector and the applicable `thresholdBps` or `limit`. Each bucket counts included records as `requests`, HTTP 5xx responses as `errors` and selected matches as `hits`. Application records carry no invented status. Read `values.events` for the selected count in the decision. Legacy HTTP rate rules without a selector continue to use `errors`. Existing absence rules still use the original filter's `hits`.
- Rates use the **sum of events divided by the sum of admissible records**. A strict limit compares integers before rounding. A zero total, missing interval, rejection or conflicting replay prevents a pass. An explicitly active incident blocks recovery even if the rate passes. An omitted incident state gives no evidence of resolution.
- Use `absence` for zero occurrences over the entire window. Use `dailyCount` with `limit: 5` for strictly fewer than five matching events on **each** local calendar day. Supply whole local days and buckets that do not cross midnight. The report gives the maximum daily count and first offending date.
- `depth` certifies continuous collection. `retention` also requires an independent read-only check that every interval is still accessible at observation time. Set `queryable` on each bucket. Missing evidence gives `unknown` and a confirmed shortfall gives `fail`. Never infer retention from the age of counters.
- Use a separate `alert` rule for hourly rates at or above its configured threshold. For every crossing, the trusted producer must correlate a receiver acknowledgement to that source, rule version and closed UTC hour before providing `receivedAt`. A timestamp must fall between the end of the hour and observation. No crossing gives `unknown`. A crossing without confirmed receipt fails this criterion. The evaluator never sends a notification. Require both the recovery and receipt rules in the target profile if both are acceptance criteria.

### Reproduce without a server

From the repository root with dependencies installed, run the following command. Tests use local fixtures, an isolated panel and a synthetic stream. They do not contact a log provider.

```sh
bun run test apps/server/src/features/maintenance/criteria.test.ts packages/cli/src/readiness.test.ts
```

The 168-hour sample with 19 responses of 404 and 100 of 301 out of 1,000 passes `missing` and fails `redirects`. Its exact 500 absence check passes. A 720-hour inventory with only the last 120 hours queryable fails `accessible`. The alert rule with no crossing remains unknown. The CLI test evaluates 49 responses of 404 out of 855 with zero 5xx. Its redacted first decision contains these fields and the command exits with code 1.

```json
{
  "verdict": "fail",
  "reason": "threshold_reached",
  "values": {
    "zone": "UTC",
    "event": 404,
    "events": 49,
    "requests": 855,
    "errors": 0,
    "threshold": 2,
    "operator": "<",
    "unit": "percent",
    "percent": "5.73",
    "covered": 1,
    "expected": 1,
    "gaps": 0,
    "rejected": 0
  }
}
```

## Interpret preview and evidence separately

A preview reads metadata, rules and existing history. It never evaluates a rule or opens a connection. It can succeed as a command while reporting a blocked inventory. With no operator files, `opsifier readiness preview shop --json` exits 0. The response includes the following redacted fields.

```json
{
  "preview": { "blockers": ["metadata_unavailable"] },
  "preparation": {
    "state": "blocked",
    "authorized": false,
    "reason": "metadata_unavailable",
    "prerequisite": "project_metadata",
    "role": "server_operator",
    "nextAction": "provide_metadata"
  },
  "rules": [],
  "decisions": [],
  "copies": []
}
```

The operator controls the inventory and rules. With usable metadata but no matching production engine rule, expect `engine_rule_unavailable`. The `review` state only means an administrator can proceed to verify the engine and request independent review. The preparation section always describes the preview, even when a report also contains past runs. Only an explicit start with the matching unexpired order can create a run. Reconciliation also requires an explicit request. Do not schedule start or resume from a timer, webhook or ticket event.

### Reproduce the engine and copy checks

The [engine example](examples/readiness-v2/engine/shop.rules.json) has its own inventory and observations. Use this fixture separately from the log example. The harness replaces the static timestamps with its test clock. The production archive has a newer engine than the active database. A collector may supply `activeConnections` on an engine observation. Only 1 is unambiguous. For legacy observations without this field the producer must still guarantee uniqueness.

```sh
bun run test apps/server/src/features/maintenance apps/server/src/features/scenarios/engine.test.ts packages/cli/src/readiness.test.ts apps/web/src/features/maintenance/Maintenance.test.tsx
```

| Check                                     | Expected result in the fixture                                                     |
| ----------------------------------------- | ---------------------------------------------------------------------------------- |
| `readiness evaluate shop stage-db --json` | 8.0.35 passes the 8.0.0 requirement                                                |
| `readiness evaluate shop live-db --json`  | Active 5.7.39 fails with `below_minimum` regardless of the 8.0.35 archive          |
| Zero or multiple active connections       | `unknown` with `ambiguous_source`                                                  |
| Stale observation or changed target       | Current evidence refused, earlier decision kept                                    |
| Missing order or self-approval            | HTTP 409 before the source opens                                                   |
| Lost import acknowledgement               | Explicit reconciliation confirms one import, then expiry removes only the new copy |

To protect a scenario, put `requiredEvidence` on the profile target, include `evidenceIds` in the [execution request](COMMUNITY.md#4-compose-a-scenario) and retain the approval step. Use the tracked manifest commit and the target's access reference in the rule and sample. A matching lock file or closed ticket cannot substitute for the active connection. A successful evaluation never supplies approval.

### Field validation after authorization

1. Select a designated non-production pilot, define the target scope and obtain an approved read-only source. On a known dataset compare event totals against an independent count, including repeated rotations and a certified idle hour. Verify retention separately with a current read test and receipts against a receiver record. Do not trigger a test notification.
2. Compare the engine observation to the active connection inventory. Confirm a changed deployment, expired sample and different target all require fresh evidence. Check that an approval cannot revive expired evidence.
3. Begin with preview only. For a later, separately authorized copy, review the source and target adapters, outbound isolation, retention and independent cleanup. Verify the previous staging instance remains available. Do not accept a field result until the operator records the observed outcomes.
