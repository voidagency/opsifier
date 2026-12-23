# Maintenance review

Use an administrator session. From project settings open **Review multiple projects**, paste a request and select **Review**. This is a panel-wide view. The same server returns the JSON through `POST /api/v1/maintenance/review` and `opsifier readiness review <file> --json`. API keys and project members cannot read across projects. Exit 0 means the diagnostic returned. Inspect each row, its reason and its validity window. Every row has `canExecute: false`. The diagnostic never starts a check, accepts a risk, grants access or changes a ticket.

## Match targets

Run `opsifier readiness review docs/examples/review/targets.json --json` with the [example](examples/review/targets.json). Supply up to 200 unique opaque references with tracker project, exact Git provider, repository, branch, branch role, environment and service name. Use only opaque identifiers, never credentials. Narrow the search with the stable service UUID and tracked source ID. Keep both IDs for repeat requests. A new service under the same name requires a new review.

Reuse the [profile and validated manifest](COMMUNITY.md) and [Readiness files](READINESS.md). An operator supplies `<data>/maintenance/<project>.bindings.json` from an authorized inventory. Use current UTC times, a maximum 24-hour window and the actual project creation time. Replace the example IDs with the stable IDs from the inventory. This file links existing identities and access labels. It contains no connection details.

```json
{
  "projectCreatedAt": "2026-01-01T00:00:00.000Z",
  "observedAt": "2026-01-01T01:00:00.000Z",
  "expiresAt": "2026-01-01T02:00:00.000Z",
  "links": [
    {
      "serviceId": "11111111-1111-4111-8111-111111111111",
      "sourceId": "SOURCE_ID",
      "accessRef": "staging-web",
      "environment": "staging"
    }
  ]
}
```

An exact match still needs the current read grant, operator binding, selected profile branch, declared target, tracker association and matching environment rules. The staging preview can block independently. Missing, incomplete and ambiguous targets stay visible beside verified rows. Verification concerns configuration only. No claim about actual runtime or test success follows from it.

For an existing valid profile the only supported patch adds one absent tracker project. Read the proposed addition, project and IDs. Confirm that row in the panel or put the original query row, the returned `proposal.confirm` and row `expiresAt` into a JSON object with keys `row`, `confirm`, `expiresAt`. After reviewing it, use `opsifier readiness link reviewed.json --yes` or `POST /api/v1/maintenance/link` with that object. This requires the profile administration session, records the normal profile action and rechecks the diff, user, binding and inventory within five minutes. On conflict, rerun the review. Create missing profiles or change other settings in the profile editor. No batch write is available.

## Compare one deployment

Run `opsifier readiness review docs/examples/review/delivery.json --json` with the [expected build](examples/review/delivery.json). A trusted observer writes [a time-limited receipt](examples/review/observation.json) as `<data>/maintenance/<project>.delivery-<service UUID>-<environment>.json`. Collect only identifiers, immutable artifacts and a digest of the reviewed non-secret configuration. Never send environment values, build logs or the release snapshot. For a container use `sha256:<digest>`. For another system the observer must first verify its immutable release receipt and supply `release:<SHA-256 of receipt>`. This adapter trusts the server operator. It does not query a hosting provider or verify a remote signature.

Pin the project creation time, source, target access label, service update time and latest panel release number (null if none). Record delivery time, rollout generation, full instance inventory and the artifact a new panel deployment would select. Use null if that artifact cannot be determined. For a squash require a unique change-to-revision mapping from the build system. Refresh the receipt after every rollout and restoration. Expire it promptly. A newer local release, an uncertain runtime or a changed service timestamp rejects the old observation. External changes require a current observer.

Use the existing site checks in baseline mode before the rollout and diff mode afterwards. Supply their report IDs. The latest matching diff must be complete, tied to the baseline and validated manifest, target, branch and service. Supply current Readiness decision IDs for required rules. Invalidated or mismatched evidence cannot pass. A passing diff covers only its configured checks and can still have known baseline issues.

Read `delivery.verdict` separately from target configuration state. A failed axis fails delivery. Otherwise a missing axis leaves it unknown. Provenance checks build, revision and artifact per instance. Coverage checks completeness, count and distinct instance IDs. Configuration compares the declared digest. Acceptance checks functional reports and required evidence. Panel replay compares the artifact that would be selected on redeployment with the observed artifacts. No reconciliation or rollback is attempted.

## Select work without scheduling it

Use `opsifier readiness review docs/examples/review/queue.json --json` with the [queue request](examples/review/queue.json). Keep at most 200 rows and keep CLI files below 256 KiB. Priority 1 sorts first, then the earliest `since` and finally the opaque reference in code point order. A row names its stable service UUID, rule and version, revision, family, blocker, expected event kind, last decision ID, next due time, mandate, event cursor and retry count. Use null where no evidence, date, event or mandate exists. A verified target is required.

The operator supplies `<data>/maintenance/<project>.signals.json` following the [signals example](examples/review/signals.json). An adapter at the trust boundary validates incoming signed events and checks independent approvals before atomically replacing this local file. The reader accepts no webhook or client-supplied approval. Keep a unique increasing sequence per project and the same ID and sequence on retries. Keep only scoped summaries, never event payloads. A repeated identical event has one effect. Conflicting sequences or IDs, future events and stale or unavailable snapshots trigger a bounded retry recommendation. The file limit is 256 KiB. Snapshots can cover at most 24 hours. Use short windows and refresh on revocation.

A deployment event can suggest a verification. It cannot prove a check passed or authorize an action. The selector checks current saved decisions against the approved rule, rechecks invalidation and rejects an absent, expired or mismatched mandate. A window still in progress takes precedence over a matching event. Each row distinguishes `event`, `evidenceVerified`, `approved` and `canExecute`. A mandate here concerns review eligibility only. Any operation still requires its own authorization.

The caller keeps its own state. Advance the cursor only after handling a result, persist the latest proof and update the blocker after resolving it. On interruption, replay the same request with the current session. The panel rereads identities, mandates and observations. No queue worker, execution or ticket is created. Keep the next retry time and increment attempts after each failed observation. Suggested delays are one, two and four minutes, respecting later due dates. At attempt three the source needs operator review. Reset the count after recovery. With one idle pass, record the previous family to obtain a different eligible family. With two, inspect the grouped questions. The ticket system retains all communication and status changes.

For example, after substituting live fixture IDs and times, the queue summary for one approved delivery event is:

```json
{ "verify": ["case-1"], "waiting": [], "arbitrate": [], "suggestedFamily": "release", "questions": [] }
```

## Coverage and reproduction

| Scope     | Existing behavior reused                                                             | Required configuration or adapter                                                               | Added here                                                                        |
| --------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Targets   | Tracked branches, manifests, profiles, stable service IDs, staging preview and rules | Time-bound link between a service, source and access label                                      | Batch matching, ambiguity and missing fields, a confirmed single profile addition |
| Delivery  | Service release history, baseline and diff reports, current decisions                | Verified build mapping, per-instance inventory, panel replay artifact and configuration digests | Separate verdicts, coverage and stale receipt detection                           |
| Selection | Profile permissions, existing event kinds and decision validation                    | Authorized event and mandate summaries, caller-owned cursor and retry state                     | Read-only priority lists, reasons, next dates and grouped questions               |

From a development checkout with dependencies installed:

```sh
bunx vitest run apps/server/src/features/maintenance/targets.test.ts apps/server/src/features/maintenance/delivery.test.ts apps/server/src/features/maintenance/queue.test.ts --silent=false
bunx vitest run packages/cli/src/readiness.test.ts apps/web/src/features/maintenance/Maintenance.test.tsx apps/server/src/api-surface.test.ts
bun run typecheck
bun run lint
bun run test
```

The tests create two fictional projects, reuse the community manifest, simulate a rollout, restart the panel and rotate a service identity. They substitute fixture IDs and timestamps without connecting to a real provider. The queue test times 200 individual profile reads plus 200 previews against one batch for 200 cases on a shared target. This is an uncached, in-process comparison. It excludes networking, observation production and human review. A caller already caching by project could also reduce the individual calls. Neither path runs a functional check. The selector recommends zero rechecks for unchanged cases and three for the simulated delivery.
