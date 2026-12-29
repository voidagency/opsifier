import type {
  ActionEntry,
  AutoDeployRequest,
  BackupConfigEntry,
  BasicAuthEntry,
  BasicAuthException,
  BasicAuthExceptionList,
  BasicAuthList,
  CreateBasicAuthExceptionRequest,
  CreateBasicAuthRequest,
  DatabaseNameList,
  ListScriptRunsQuery,
  MetricsHistory,
  MetricsHistoryQuery,
  PendingChanges,
  RedirectList,
  RedirectRule,
  ReleaseDetail,
  RenameServiceRequest,
  ResourcesSpec,
  RestoreBackupRequest,
  RevealedSecret,
  SaveBackupConfigRequest,
  SaveRedirectRequest,
  ScriptList,
  ScriptRun,
  ScriptRunPage,
  ScriptSchedule,
  ServiceDetail,
  ServiceNotes,
  ServiceNotesVisibility,
  ServiceSource,
  StorageDocument,
  StorageProviderOptions,
  UpdateBasicAuthRequest,
} from "@opsifier/contract";
import type { RouteRef, ServiceRef } from "./api";
import type { RequestOptions } from "./http";

const SERVICE = "/api/v1/projects/{project}/services/{service}";

/** What a service's own pages use beside what the command line does, listed with the others in `ROUTES`. */
export const SERVICE_ROUTES = {
  metricsHistory: { method: "GET", path: `${SERVICE}/metrics/history` },
  resources: { method: "GET", path: `${SERVICE}/resources` },
  saveResources: { method: "PUT", path: `${SERVICE}/resources` },
  databaseResources: { method: "GET", path: `${SERVICE}/database-resources` },
  saveDatabaseResources: { method: "PUT", path: `${SERVICE}/database-resources` },
  storage: { method: "GET", path: `${SERVICE}/storage` },
  saveNotes: { method: "PUT", path: `${SERVICE}/notes` },
  hideNotes: { method: "PUT", path: `${SERVICE}/notes/visibility` },
  renameService: { method: "POST", path: `${SERVICE}/rename` },
  autoDeploy: { method: "PUT", path: `${SERVICE}/source/auto-deploy` },
  pendingChanges: { method: "GET", path: `${SERVICE}/deployments/pending` },
  release: { method: "GET", path: `${SERVICE}/releases/{number}` },
  saveScript: { method: "PUT", path: `${SERVICE}/scripts/{index}` },
  scriptRuns: { method: "GET", path: `${SERVICE}/script-runs` },
  cancelScriptRun: { method: "POST", path: `${SERVICE}/script-runs/{id}/cancel` },
  restoreBackup: { method: "POST", path: `${SERVICE}/backups/{backup}/restore` },
  removeBackup: { method: "DELETE", path: `${SERVICE}/backups/{backup}` },
  backupDestinations: { method: "GET", path: `${SERVICE}/backups/destinations` },
  backupDatabases: { method: "GET", path: `${SERVICE}/backups/databases` },
  addBackupPlan: { method: "POST", path: `${SERVICE}/backups/configs` },
  saveBackupPlan: { method: "PUT", path: `${SERVICE}/backups/configs/{config}` },
  removeBackupPlan: { method: "DELETE", path: `${SERVICE}/backups/configs/{config}` },
  passwords: { method: "GET", path: `${SERVICE}/basic-auth` },
  addPassword: { method: "POST", path: `${SERVICE}/basic-auth` },
  changePassword: { method: "PUT", path: `${SERVICE}/basic-auth/{entry}` },
  removePassword: { method: "DELETE", path: `${SERVICE}/basic-auth/{entry}` },
  revealPassword: { method: "POST", path: `${SERVICE}/basic-auth/{entry}/reveal` },
  passwordExceptions: { method: "GET", path: `${SERVICE}/basic-auth-exceptions` },
  addPasswordException: { method: "POST", path: `${SERVICE}/basic-auth-exceptions` },
  removePasswordException: { method: "DELETE", path: `${SERVICE}/basic-auth-exceptions/{exception}` },
  redirects: { method: "GET", path: `${SERVICE}/redirects` },
  addRedirect: { method: "POST", path: `${SERVICE}/redirects` },
  saveRedirect: { method: "PUT", path: `${SERVICE}/redirects/{redirect}` },
  removeRedirect: { method: "DELETE", path: `${SERVICE}/redirects/{redirect}` },
} as const satisfies Record<string, RouteRef>;

/** What a script is made of. Left out, how long it may run stays at the panel's own limit. */
export interface ScriptFields {
  name: string;
  script: string;
  runAfterDeploy: boolean;
  maxDurationSeconds?: number;
  schedule: ScriptSchedule | null;
}

type Call = <T>(route: RouteRef, params?: Record<string, string>, options?: RequestOptions) => Promise<T>;

/** The calls behind a service's pages: its figures over time, its limits, its passwords, its redirects. */
export function serviceApi(ask: Call) {
  return {
    history: (target: ServiceRef, query: Partial<MetricsHistoryQuery> = {}, signal?: AbortSignal) =>
      ask<MetricsHistory>(SERVICE_ROUTES.metricsHistory, target, { query, signal }),
    resources: (target: ServiceRef) => ask<ResourcesSpec>(SERVICE_ROUTES.resources, target),
    /** In megabytes and cores, 0 for none. Applied at the next deployment. */
    saveResources: (target: ServiceRef, resources: ResourcesSpec) =>
      ask<ResourcesSpec>(SERVICE_ROUTES.saveResources, target, { body: resources }),
    /** The same for a database, which has routes of its own. */
    databaseResources: (target: ServiceRef) => ask<ResourcesSpec>(SERVICE_ROUTES.databaseResources, target),
    saveDatabaseResources: (target: ServiceRef, resources: ResourcesSpec) =>
      ask<ResourcesSpec>(SERVICE_ROUTES.saveDatabaseResources, target, { body: resources }),
    storage: (target: ServiceRef) => ask<StorageDocument>(SERVICE_ROUTES.storage, target),
    saveNotes: (target: ServiceRef, notes: string) =>
      ask<ServiceNotes>(SERVICE_ROUTES.saveNotes, target, { body: { notes } satisfies ServiceNotes }),
    hideNotes: (target: ServiceRef, hidden: boolean) =>
      ask<ServiceNotesVisibility>(SERVICE_ROUTES.hideNotes, target, {
        body: { hidden } satisfies ServiceNotesVisibility,
      }),
    rename: (target: ServiceRef, request: RenameServiceRequest) =>
      ask<ServiceDetail>(SERVICE_ROUTES.renameService, target, { body: request }),
    setAutoDeploy: (target: ServiceRef, enabled: boolean) =>
      ask<ServiceSource>(SERVICE_ROUTES.autoDeploy, target, {
        body: { enabled } satisfies AutoDeployRequest,
      }),
    /** What was saved since the service was last deployed. */
    pendingChanges: (target: ServiceRef) => ask<PendingChanges>(SERVICE_ROUTES.pendingChanges, target),
    /** One release, with what it changed from the one before. */
    release: (target: ServiceRef, number: number) =>
      ask<ReleaseDetail>(SERVICE_ROUTES.release, { ...target, number: String(number) }),

    /** One script as a whole, schedule included: the one at `index`, or a new one without it. */
    saveScript: (target: ServiceRef, index: number | null, script: ScriptFields) =>
      index === null
        ? ask<ScriptList>({ method: "POST", path: `${SERVICE}/scripts` }, target, { body: script })
        : ask<ScriptList>(SERVICE_ROUTES.saveScript, { ...target, index: String(index) }, { body: script }),
    scriptRuns: (target: ServiceRef, query: Partial<ListScriptRunsQuery> = {}) =>
      ask<ScriptRunPage>(SERVICE_ROUTES.scriptRuns, target, { query }),
    cancelScriptRun: (target: ServiceRef, id: string) =>
      ask<ScriptRun>(SERVICE_ROUTES.cancelScriptRun, { ...target, id }),

    /** Puts a backup back over what is there. The panel first keeps a copy of what it replaces. */
    restoreBackup: (target: ServiceRef, backup: string, request: RestoreBackupRequest) =>
      ask<ActionEntry>(SERVICE_ROUTES.restoreBackup, { ...target, backup }, { body: request }),
    /** Deletes the copy where it is kept, not what it is a copy of. */
    removeBackup: (target: ServiceRef, backup: string) =>
      ask<ActionEntry>(SERVICE_ROUTES.removeBackup, { ...target, backup }),

    /** What is copied, when and to where. */
    backupPlans: {
      /** The places set up in the panel, this server's own disk among them. */
      destinations: (target: ServiceRef) =>
        ask<StorageProviderOptions>(SERVICE_ROUTES.backupDestinations, target),
      /** The databases there are, read in the database server itself. */
      databases: (target: ServiceRef) => ask<DatabaseNameList>(SERVICE_ROUTES.backupDatabases, target),
      add: (target: ServiceRef, plan: SaveBackupConfigRequest) =>
        ask<BackupConfigEntry>(SERVICE_ROUTES.addBackupPlan, target, { body: plan }),
      save: (target: ServiceRef, config: string, plan: SaveBackupConfigRequest) =>
        ask<BackupConfigEntry>(SERVICE_ROUTES.saveBackupPlan, { ...target, config }, { body: plan }),
      /** The copies already made stay. */
      remove: (target: ServiceRef, config: string) =>
        ask<{ id: string }>(SERVICE_ROUTES.removeBackupPlan, { ...target, config }),
    },

    /** Who may open the service's sites, and what gets in without a password. */
    passwords: {
      list: (target: ServiceRef) => ask<BasicAuthList>(SERVICE_ROUTES.passwords, target),
      add: (target: ServiceRef, request: CreateBasicAuthRequest) =>
        ask<BasicAuthEntry>(SERVICE_ROUTES.addPassword, target, { body: request }),
      /** Without a password, the one kept stays. */
      change: (target: ServiceRef, entry: string, request: UpdateBasicAuthRequest) =>
        ask<BasicAuthEntry>(SERVICE_ROUTES.changePassword, { ...target, entry }, { body: request }),
      remove: (target: ServiceRef, entry: string) =>
        ask<{ id: string }>(SERVICE_ROUTES.removePassword, { ...target, entry }),
      /** The panel records it in its activity log. */
      reveal: (target: ServiceRef, entry: string) =>
        ask<RevealedSecret>(SERVICE_ROUTES.revealPassword, { ...target, entry }),
      exceptions: (target: ServiceRef) =>
        ask<BasicAuthExceptionList>(SERVICE_ROUTES.passwordExceptions, target),
      addException: (target: ServiceRef, request: CreateBasicAuthExceptionRequest) =>
        ask<BasicAuthException>(SERVICE_ROUTES.addPasswordException, target, { body: request }),
      removeException: (target: ServiceRef, exception: string) =>
        ask<{ id: string }>(SERVICE_ROUTES.removePasswordException, { ...target, exception }),
    },

    redirects: {
      list: (target: ServiceRef) => ask<RedirectList>(SERVICE_ROUTES.redirects, target),
      add: (target: ServiceRef, rule: SaveRedirectRequest) =>
        ask<RedirectRule>(SERVICE_ROUTES.addRedirect, target, { body: rule }),
      save: (target: ServiceRef, redirect: string, rule: SaveRedirectRequest) =>
        ask<RedirectRule>(SERVICE_ROUTES.saveRedirect, { ...target, redirect }, { body: rule }),
      remove: (target: ServiceRef, redirect: string) =>
        ask<{ id: string }>(SERVICE_ROUTES.removeRedirect, { ...target, redirect }),
    },
  };
}
