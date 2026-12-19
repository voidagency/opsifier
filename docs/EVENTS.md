# Signed maintenance events

An administrator creates a subscription in Project settings, with the CLI or with POST /api/v1/projects/{project}/events. The receiver must use a public HTTPS address with a plain path. Supply the same high entropy secret to both ends through private configuration. Use at least 32 random characters. The panel stores the address and secret encrypted. Listings show only the hostname.

## Receiver contract

Each POST contains UTF-8 JSON conforming to `maintenanceEvent` in the contract package. Verify `X-Opsifier-Signature` against the exact bytes received before parsing. Its value is the literal prefix `sha256=` followed by the lowercase hexadecimal HMAC-SHA256 of the body under this subscription’s shared secret. Compare equal-length byte sequences in constant time. Reject a missing or invalid signature, an unknown version or an unexpected project. Check that `X-Opsifier-Event` matches the signed `id`.

Persist the ID and work durably before replying with a 2xx status. Repeated IDs should return success without repeating work. Retries and a manual resend use the same bytes and ID. An interrupted delivery may reach the receiver twice. Redirects are refused. After a failure the next delays are 1 minute, 5 minutes, 30 minutes, 2 hours and 12 hours. After the sixth failure use Resend. Removing a subscription cancels pending work and removes that subscription’s delivery history.

Each envelope includes version 1, a stable id, type, UTC timestamp at, project, nullable service and severity, evidence and data. Resolve evidence against the trusted panel origin with the receiver’s own authorised access. It is a relative path and contains no authentication details. The severity threshold applies to vulnerability events. The other events have no severity.

| Type                                                           | Meaning                                                                                                                                 |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| vulnerability.new, vulnerability.fixed                         | A new or resolved finding. Use project and data.advisory to group affected packages. An expired exception can announce a finding again. |
| scan.failed, deps.check.failed, script.failed, schedule.missed | A failed action or missed schedule. Inspect data.reference and the activity or survey history.                                          |
| scenario.waiting_approval, scenario.succeeded, scenario.failed | Follow data.run for the approval decision and evidence. An abandoned execution carries that status.                                     |
| pr.opened, pr.merged                                           | The reviewed advisory, execution and provider link are in data.advisory, data.run and data.pull.                                        |
| checks.failed, checks.passed                                   | A check outcome with data.reference identifying the action. A baseline never certifies a delivery.                                      |
| deploy.finished                                                | Read data.status to distinguish a successful deployment from a failure.                                                                 |

Do not infer a production delivery from an unrelated successful check. Correlate the project, service, deployment and evidence. Missing or inconclusive data requires review. Never automatically close a ticket.

## Evidence

For a stored site check, a tracked branch audit or an ended branch exception, the event URL includes `?reference=` followed by the record ID. The response keeps the usual `items` array. Verify that the single record matches `data.reference`, even after a retry. An empty array means the record is unavailable. The unfiltered lists show only the latest 50 checks or 400 audits. A check that failed before producing a report links to its action instead. An ended branch exception carries `data.status` equal to `exception_ended` and links to the exception. Each link requires the usual permissions. Site check reports require an administrator session.

The server-wide settings are surveys, checks, executions, dependencies and deliveries in days, each from 30 to 3650. Defaults are 400 days. The survey setting is shared with Security. Purging retains the last security result per service and source, unfinished executions and pending deliveries. The test runner manages screenshot files separately.

GET /api/v1/projects/{project}/events/evidence/{category} returns jsonl and next. Pass next as the after query parameter until next is null. Categories are surveys, results, checks, executions, dependencies, branches, inventory and deliveries. The inventory export includes one package list per tracked branch and commit, kept for the dependency retention period. Export before revoking a branch or a subscription, deleting a project or shortening retention.

The dependency archive starts with the latest available report from each box at upgrade time. Its retention period starts on the original check date. The export omits raw tool output. Check `simulated`, `incomplete` and `projectsOmitted` before using a report as evidence. An unreadable record is marked `unreadable` and `incomplete`. It cannot establish that a project has no findings.
