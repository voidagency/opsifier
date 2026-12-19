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
