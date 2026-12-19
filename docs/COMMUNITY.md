# Run maintenance for your own organization

This walkthrough uses a fictional shop, an external staging site and a GitLab.com repository. Substitute your own domains, project, repository, dates and branch ID. You can run the whole flow with read access to one repository and an Opsifier administrator session. No upstream organization membership, Studio account, publication grant or test box is required.

## 1. Set up the panel and access

1. Follow [Install](INSTALL.md) on a dedicated Linux server. Claim the first account privately, choose the server purpose, set up HTTPS for the panel, enable two-factor authentication and test a [backup and restore](BACKUPS.md). Use your own DNS and certificates. The managed address service is optional.
2. For an independent build, use the installer's `--image` option with your own reviewed image. Set `OPSIFIER_RELEASES_URL=off` on the panel service for manual updates or supply your own trusted HTTPS release feed following [the update contract](ARCHITECTURE.md). The default checks the upstream release feed. Official source, license, image and installer links identify the distribution. They grant no repository access.
3. Create project `shop` in the panel. Invite the people who operate it. Give viewers inventory access, operators deployment access and maintainers console access only where needed. Reserve administrator sessions for linking repositories, setting policy and starting executions. For automation, use a separate expiring API key limited to the required projects and operations. See [API permissions](API.md#permissions).
4. Install the [CLI](CLI.md#install) and sign in as a person with `opsifier login --web https://panel.example.org`. Keep credentials in your private credential store. Never put them in a manifest, example file, URL or shell argument.

## 2. Declare what to read

Commit this `.opsifier.yml` at the repository root with a real `package.json`, `package-lock.json` and the files for your build. Adapt the health page, test and build definitions to your project. The manifest describes the project. Only panel administrators can choose external destinations or grant access.

```yaml
version: 1
roots:
  - directory: "."
    manager: npm
tests: ["npm test"]
checks:
  pages:
    - path: /
      status: 200
      includes: ["Welcome"]
  timeoutMs: 10000
build:
  kind: docker
  dockerfile: Dockerfile
  tag: "release-{sha}"
minimum: []
```

Validate it offline with `opsifier manifest validate .opsifier.yml`. Prepare `branch.json` with an expiry in the next 365 days. Use the same ordered roots in the manifest and branch settings.

```json
{
  "provider": "gitlab",
  "repository": "examplelabs/shop",
  "branch": "main",
  "role": "staging",
  "roots": [{ "directory": ".", "manager": "npm" }],
  "expiresAt": "2027-03-01T00:00:00.000Z"
}
```

| Provider    | Read endpoint   | Publication                            |
| ----------- | --------------- | -------------------------------------- |
| `github`    | GitHub.com      | Separate GitHub App installation grant |
| `bitbucket` | Bitbucket Cloud | Separate repository or account grant   |
| `gitlab`    | GitLab.com      | Read only                              |

Use one owner or group and one repository. Nested groups and self-hosted Git endpoints are outside this adapter set. Each read resolves the branch once and requests files at that commit. For a private repository, add the branch in Project settings with a separate, short-lived, read-only bearer credential. Restrict the account to that repository. GitLab uses its [branch API](https://docs.gitlab.com/api/branches/), [raw file API](https://docs.gitlab.com/api/repository_files/) and [bearer authentication](https://docs.gitlab.com/api/rest/authentication/). Studio's own GitHub integration is separate.

For a public repository, run the following commands. Skip the first command if you already linked it in the panel. Replace `BRANCH_ID` everywhere with the ID from the list. Repeat the link and validation for each additional branch.

```sh
opsifier inventory add shop branch.json
opsifier inventory list shop --json
opsifier inventory audit shop BRANCH_ID
opsifier manifest validate shop BRANCH_ID
```

## 3. Set the organization's policy

Save `profile.json` outside the repository. Record the real decision date and source. The example permits checks on staging, requires an administrator for approval and disables merging. `accessRef` is a label for an access method. Keep the actual credentials separate.

```json
{
  "autonomy": "no_production",
  "decidedOn": "2026-12-18",
  "decisionSource": "Operations review",
  "approvers": { "role": "admin", "userIds": [] },
  "merge": "never",
  "windows": [],
  "blackouts": [],
  "targets": [
    {
      "role": "staging",
      "origin": "https://staging.example.org",
      "hosting": "other",
      "accessRef": "staging-web"
    }
  ],
  "branches": ["BRANCH_ID"],
  "trackerProjects": [],
  "supervisor": "Operations",
  "host": "Example hosting",
  "cdn": null,
  "hazards": []
}
```

```sh
opsifier project profile set shop profile.json
opsifier project profile get shop --json
opsifier checks baseline shop web BRANCH_ID https://staging.example.org --json
```

Check that `missing` is empty, the validated commit is the one you reviewed and the baseline is complete. Use a staging page reachable over public HTTPS without a login. The example uses `web` as the service label for an external site. If the URL is the service's own panel domain, use `service` for the baseline target. Keep the branch, service, check configuration and target identical for the comparison. Revalidate the manifest after changing it.

## 4. Compose a scenario

Save the following as `request.json`. It surveys the whole project, waits for a human decision and compares staging with the baseline. A successful survey can contain findings. Review them before approving.

```json
{
  "kind": "custom",
  "key": "preview-1",
  "service": "web",
  "branchId": "BRANCH_ID",
  "approvalHours": 12,
  "recipe": {
    "name": "preview",
    "steps": ["survey", "approval", "checks"],
    "target": "staging"
  }
}
```

Submit it in Executions, with `POST /api/v1/projects/shop/executions` or using the CLI. Reusing the same key and request returns the existing execution. Change the key for a new run. Only approve after reviewing the evidence. Use `--refuse` to decline.

```sh
opsifier executions start shop request.json
opsifier executions show shop/RUN_ID
opsifier approve shop/RUN_ID --comment "Reviewed staging survey"
opsifier executions export shop/RUN_ID --text
```

Choose a lowercase recipe name up to 31 characters, starting with a letter and using letters, digits or hyphens. Use each step at most once and end with `checks` or `survey`.

| Step       | Effect                                                                                                                                   |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `survey`   | Run the normal project security survey, including tracked branches.                                                                      |
| `approval` | Wait for a signed-in person with the configured role and, when present, a listed user ID. Set `approvalHours` from 1 to 168, default 24. |
| `wait`     | Set top-level `waitSeconds` from 1 to 3600 for a persisted delay.                                                                        |
| `checks`   | Choose exactly one declared `recipe.target` role, `staging` or `production`. The panel runs the HTTP comparison only.                    |

Omit `target` without checks and `waitSeconds` without a wait. The engine appends notification and cleanup, persists step order and rechecks policy. Paused profiles block execution. Both `no_production` and `on_site` block production checks. Custom recipes cannot request scripts, copies, package updates, browser suites, critical commands or publication. For those operations use the reviewed [built-in plans](CLI.md#maintenance-executions).

## 5. Add advisory sources

The standard [dependency audit](CLI.md#tracked-dependencies) remains enabled. To add organization advisories, prepare a directory controlled by the server operator. Place `team.json` in it before enabling the source.

```json
{
  "version": 1,
  "advisories": [
    {
      "id": "LIB-1",
      "ecosystem": "npm",
      "package": "@example/library",
      "affected": ">=1.0.0 <2.0.0",
      "severity": "high"
    }
  ]
}
```

- Mount the directory read-only at `$OPSIFIER_DATA_DIR/advisories` inside the panel service. The default production location is `/var/lib/opsifier/advisories`. Set `OPSIFIER_ADVISORY_SOURCES=team` on that service and restart the panel. To add a second source, provide `partners.json` and use `team,partners`. An unset variable disables supplemental sources. Use up to eight distinct names with the same rules as recipe names.
- Use regular UTF-8 JSON files of at most 1 MiB and 1,000 entries each. Replace files atomically in the mounted directory. A team can convert its own upstream feed to this format outside the panel. The panel reads local data only and never executes a feed.
- Use `composer` for Composer and `npm` for npm, pnpm and Yarn. Use a unique ID per ecosystem and package within each file, up to 48 letters, digits, dots, underscores or hyphens, starting with a letter or digit. Use supported release ranges and a severity of `critical`, `high`, `medium`, `low` or `unknown`.
- Rerun `opsifier inventory audit shop BRANCH_ID`. A matching installed version yields `local/team/LIB-1` with a human review decision and no suggested fix. Manual audits and scheduled surveys reread the files. File changes do not trigger immediate scans. Drupal feed polling remains separate.
- Missing files, symbolic links, invalid entries, an undecidable comparison or over 5,000 supplemental findings fail the audit. The previous successful inventory becomes stale. Correct the source and rerun. Removing a source from the setting takes effect after restart and the next successful audit. Disabled sources generate no fixed notifications.

## 6. Operate and revoke

- Enable nightly surveys for the project under Security and verify the first result with `opsifier security survey shop`. Inspect the next run and exceptions with `opsifier security`. The first successful audit establishes the comparison point.
- For signed events, configure your own receiver, verify its signatures and use [the event commands](CLI.md#signed-events) with a dedicated signing secret. Subscribe to `deps.check.failed`, `scenario.waiting_approval`, `scenario.failed` and `checks.failed` as appropriate. Export evidence before reducing server-wide retention.
- Leave publication unconfigured for this example. For supported write providers follow [Publication](CLI.md#publication) with a distinct credential, a short expiry, protected base and narrow branch prefixes. Test first on a disposable repository. A read grant alone cannot open a pull request.
- To stop work, pause the profile and abandon unfinished executions. Export evidence before removing a branch. Revoke any write grant, remove the branch with `opsifier inventory remove shop BRANCH_ID --yes` and revoke the credential at the provider. Rotate any secret that was actually exposed. Editing an example leaves older Git revisions intact.

## Optional mobile distribution

The panel and CLI run independently of the mobile build. To distribute a fork of the [mobile app](../apps/mobile/README.md), use your own Expo account and signing credentials. In `apps/mobile/app.json` set your own `expo.owner`, iOS bundle identifier and Android package. Replace `expo.extra.eas.projectId` with your own EAS project ID before building. The checked-in values identify the upstream build.

## Contribute another provider

Add a provider ID to `trackedGitProviders` in [the contract](../packages/contract/src/dependency-watch.ts) and implement its entry in [the reader registry](../apps/server/src/features/dependency-watch/providers.ts). Use a fixed API origin and validate the response commit. Keep redirects, time limits, read grants and byte limits in the shared reader. Test branch and file encoding, rejected commits, expired access and refusal of publication. The write allowlist is separate. Record the API change following [the API change process](API.md#changes) and update the provider table and both translations.

## Configure maintenance evidence

The [readiness guide](READINESS.md) includes separate synthetic examples for [log rules](examples/readiness-v2/shop.rules.json) and [active connections](examples/readiness-v2/engine/shop.rules.json). Each organization owns its source inventory, versioned predicates, collector and receiver evidence. Register only local, reviewed predicates. Keep executable code and credentials outside the panel inputs. A project profile can require decisions but cannot install its own producer.
