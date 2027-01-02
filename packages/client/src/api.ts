import type {
  AccountSessionList,
  ActionDetail,
  ActionEntry,
  ActionPage,
  Approval,
  ApprovalList,
  ApproveApprovalRequest,
  AskApprovalRequest,
  AskedAction,
  AskedImageBuild,
  BackupsDocument,
  BranchAudit,
  CallerIdentity,
  CheckedDeployDetail,
  CheckedDeploysDocument,
  CheckReport,
  CheckRequest,
  ClearedMailbox,
  CliLoginCollect,
  CliLoginKind,
  CliLoginSession,
  CliLoginStart,
  CliLoginStarted,
  CopyFilesRequest,
  CreateDatabaseRequest,
  CreatedInvitations,
  CreateInvitationsRequest,
  CreateMailboxRequest,
  CreateProjectRequest,
  CreateRegistryRequest,
  CreateSandboxRequest,
  CreateServiceRequest,
  CreateWatchExceptionRequest,
  DatabaseCredentials,
  DatabaseNameList,
  DatabaseSecretName,
  DeploymentPage,
  DeployRequest,
  DestroyRequest,
  DnsAccountList,
  DnsChangeList,
  DnsNameDetail,
  DnsNameList,
  DomainEntry,
  DomainList,
  DryRunAnswer,
  DuplicateProjectRequest,
  EnvDocument,
  EnvSummary,
  EventState,
  EvidenceCategory,
  EvidencePage,
  EvidenceRetention,
  FileSource,
  FileSourceList,
  GrantRequest,
  HandOverRequest,
  HeldMessageDetail,
  HeldMessages,
  HeldMessagesQuery,
  ImageBuild,
  ImageBuildPage,
  ImagesToPull,
  ImportFilesRequest,
  ImportOptions,
  ImportSqlRequest,
  InventoryMatch,
  LinkRequest,
  ListActionsQuery,
  ListDeploymentsQuery,
  LoadCheck,
  LogSearchQuery,
  LogSearchResult,
  MailArrivals,
  MailArrivalsQuery,
  MailboxState,
  MaintenanceReport,
  MaintenanceRequest,
  MaintenanceSettings,
  MaintenanceSettingsInput,
  ManagedNode,
  ManagedNodeList,
  MoveProjectRequest,
  OutsideDeliveryList,
  OutsideDeliveryRequest,
  OutsideHandover,
  OutsideHandoverList,
  OutsideHandoverTable,
  OutsideLogCountList,
  OutsideLogRequest,
  OutsideProgram,
  OutsideProgramKey,
  OutsideReadingPage,
  OutsideSite,
  OutsideSiteList,
  PanelProfile,
  PanelUser,
  PipelineProjectList,
  PipelineProjectsQuery,
  PipelineSettings,
  PointDnsNameRequest,
  PrivateNetworkState,
  ProfileDocument,
  ProjectList,
  ProjectMovePlan,
  ProjectNetworkState,
  ProjectPipeline,
  ProjectSummary,
  ProjectVulnerabilities,
  ProjectWatch,
  PublicationState,
  ReadActionQuery,
  RefuseApprovalRequest,
  RegistryCopies,
  RegistryShares,
  ReleaseList,
  RevealedSecret,
  RevealSecretRequest,
  RevertCheckedDeployRequest,
  ReviewReport,
  ReviewRequest,
  ReviewRow,
  RollbackRequest,
  Sandbox,
  SandboxList,
  SaveDomainRequest,
  SaveFileSourceRequest,
  SaveOutsideHandoverRequest,
  SaveOutsideProgramRequest,
  SaveOutsideSiteRequest,
  SaveSourceRequest,
  ScenarioArchive,
  ScenarioInput,
  ScenarioRun,
  ScriptList,
  ScriptRun,
  ScriptRunDetail,
  SecurityOverview,
  SeriesDetail,
  SeriesList,
  SeriesRecipe,
  ServiceDefinitionRequest,
  ServiceDetail,
  ServiceEnvironment,
  ServiceLoadChecks,
  ServiceMetrics,
  ServiceSource,
  ServiceTests,
  ServiceVulnerabilities,
  SetProjectExpiryRequest,
  SiteTestSettings,
  SourceSettings,
  StartCheckedDeployRequest,
  StartedWatchSurvey,
  StartImageBuildRequest,
  StartLoadCheckRequest,
  StartScriptRunRequest,
  StartTestRunRequest,
  StorageProviderOptions,
  SubscriptionInput,
  SystemInfo,
  TagsToPull,
  TestRunDetail,
  TrackBranchRequest,
  TrackedBranch,
  UpdateMailboxRequest,
  UpdateUserRequest,
  UploadedSuite,
  UploadFilesQuery,
  UploadSqlQuery,
  UserList,
  ValidatedManifest,
  VulnerabilitySeverity,
  WatchDiff,
  WatchException,
  WatchExceptionList,
  WatchHistory,
  WatchSettings,
  WatchSource,
  WatchSurvey,
  WatchSurveyList,
  WorkspaceSuites,
} from "@opsifier/contract";
import { BOX_ROUTES, boxApi } from "./box-api";
import type { PanelClient } from "./http";
import { SERVER_ROUTES, serverApi } from "./server-api";
import { SERVICE_ROUTES, serviceApi } from "./service-api";
import { STUDIO_ROUTES, studioApi } from "./studio-api";

export interface RouteRef {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** As written in the OpenAPI document: what the OpenAPI test checks against the real server. */
  path: string;
}

const SERVICE = "/api/v1/projects/{project}/services/{service}";
const IMAGE = "/api/v1/projects/{project}/images/{image}";

/** Every route the dedicated commands and tools use. A test checks each against the real document. */
export const ROUTES = {
  identity: { method: "GET", path: "/api/v1/auth/identity" },
  projects: { method: "GET", path: "/api/v1/projects" },
  createProject: { method: "POST", path: "/api/v1/projects" },
  dnsAccounts: { method: "GET", path: "/api/v1/dns/accounts" },
  dnsNames: { method: "GET", path: "/api/v1/dns/names" },
  dnsName: { method: "GET", path: "/api/v1/dns/names/{name}" },
  pointDnsName: { method: "POST", path: "/api/v1/dns/names/{name}/point" },
  dnsChanges: { method: "GET", path: "/api/v1/dns/changes" },
  undoDnsChange: { method: "POST", path: "/api/v1/dns/changes/{id}/undo" },
  approvals: { method: "GET", path: "/api/v1/approvals" },
  askApproval: { method: "POST", path: "/api/v1/approvals" },
  approval: { method: "GET", path: "/api/v1/approvals/{approval}" },
  withdrawApproval: { method: "DELETE", path: "/api/v1/approvals/{approval}" },
  approveApproval: { method: "POST", path: "/api/v1/approvals/{approval}/approve" },
  refuseApproval: { method: "POST", path: "/api/v1/approvals/{approval}/refuse" },
  nodes: { method: "GET", path: "/api/v1/nodes" },
  node: { method: "GET", path: "/api/v1/nodes/{node}" },
  project: { method: "GET", path: "/api/v1/projects/{project}" },
  createService: { method: "POST", path: "/api/v1/projects/{project}/services" },
  createDatabase: { method: "POST", path: "/api/v1/projects/{project}/databases" },
  createRegistry: { method: "POST", path: "/api/v1/projects/{project}/registries" },
  createMailbox: { method: "POST", path: "/api/v1/projects/{project}/mailboxes" },
  mailbox: { method: "GET", path: `${SERVICE}/mailbox` },
  updateMailbox: { method: "PUT", path: `${SERVICE}/mailbox` },
  mailArrivals: { method: "GET", path: `${SERVICE}/mailbox/arrivals` },
  heldMessages: { method: "GET", path: `${SERVICE}/mailbox/messages` },
  clearMailbox: { method: "DELETE", path: `${SERVICE}/mailbox/messages` },
  heldMessage: { method: "GET", path: `${SERVICE}/mailbox/messages/{message}` },
  heldMessageRaw: { method: "GET", path: `${SERVICE}/mailbox/messages/{message}/raw` },
  heldAttachment: { method: "GET", path: `${SERVICE}/mailbox/messages/{message}/attachments/{index}` },
  imagesToPull: { method: "GET", path: "/api/v1/projects/{project}/images-to-pull" },
  tagsToPull: { method: "GET", path: "/api/v1/projects/{project}/images-to-pull/tags" },
  registryShares: { method: "GET", path: `${SERVICE}/registry/projects` },
  imageBuilds: { method: "GET", path: `${IMAGE}/builds` },
  startImageBuild: { method: "POST", path: `${IMAGE}/builds` },
  imageBuild: { method: "GET", path: `${IMAGE}/builds/{number}` },
  pipeline: { method: "GET", path: "/api/v1/pipeline" },
  pipelineProjects: { method: "GET", path: "/api/v1/pipeline/projects" },
  projectPipeline: { method: "GET", path: "/api/v1/projects/{project}/pipeline" },
  sandboxes: { method: "GET", path: "/api/v1/sandboxes" },
  makeSandbox: { method: "POST", path: "/api/v1/sandboxes" },
  sandbox: { method: "GET", path: "/api/v1/sandboxes/{sandbox}" },
  endSandbox: { method: "DELETE", path: "/api/v1/sandboxes/{sandbox}" },
  outsideSites: { method: "GET", path: "/api/v1/outside-sites" },
  addOutsideSite: { method: "POST", path: "/api/v1/outside-sites" },
  outsideSite: { method: "GET", path: "/api/v1/outside-sites/{site}" },
  changeOutsideSite: { method: "PUT", path: "/api/v1/outside-sites/{site}" },
  removeOutsideSite: { method: "DELETE", path: "/api/v1/outside-sites/{site}" },
  outsideReadings: { method: "GET", path: "/api/v1/outside-sites/{site}/readings" },
  askOutsideReading: { method: "POST", path: "/api/v1/outside-sites/{site}/readings" },
  outsideProgram: { method: "GET", path: "/api/v1/outside-sites/{site}/program" },
  saveOutsideProgram: { method: "PUT", path: "/api/v1/outside-sites/{site}/program" },
  removeOutsideProgram: { method: "DELETE", path: "/api/v1/outside-sites/{site}/program" },
  makeOutsideKey: { method: "POST", path: "/api/v1/outside-sites/{site}/program/key" },
  askOutsideVersion: { method: "POST", path: "/api/v1/outside-sites/{site}/program/version" },
  outsideDeliveries: { method: "GET", path: "/api/v1/outside-sites/{site}/deliveries" },
  deliverOutside: { method: "POST", path: "/api/v1/outside-sites/{site}/deliveries" },
  returnOutside: { method: "POST", path: "/api/v1/outside-sites/{site}/deliveries/{delivery}/back" },
  outsideHandoverTable: { method: "GET", path: "/api/v1/outside-handovers" },
  saveOutsideHandoverSettings: { method: "PUT", path: "/api/v1/outside-handovers/settings" },
  lookForOutsideHandovers: { method: "POST", path: "/api/v1/outside-handovers/look" },
  outsideHandovers: { method: "GET", path: "/api/v1/outside-sites/{site}/handovers" },
  writeOutsideHandover: { method: "POST", path: "/api/v1/outside-sites/{site}/handovers" },
  changeOutsideHandover: { method: "PUT", path: "/api/v1/outside-sites/{site}/handovers/{handover}" },
  handOverOutside: { method: "POST", path: "/api/v1/outside-sites/{site}/handovers/{handover}/handed" },
  removeOutsideHandover: { method: "DELETE", path: "/api/v1/outside-sites/{site}/handovers/{handover}" },
  outsideLogCounts: { method: "GET", path: "/api/v1/outside-sites/{site}/log-counts" },
  countOutsideLog: { method: "POST", path: "/api/v1/outside-sites/{site}/log-counts" },
  allSeries: { method: "GET", path: "/api/v1/series" },
  startSeries: { method: "POST", path: "/api/v1/series" },
  series: { method: "GET", path: "/api/v1/series/{series}" },
  stopSeries: { method: "POST", path: "/api/v1/series/{series}/stop" },
  resumeSeries: { method: "POST", path: "/api/v1/series/{series}/resume" },
  forgetSeries: { method: "DELETE", path: "/api/v1/series/{series}" },
  defineService: { method: "POST", path: "/api/v1/projects/{project}/services/definition" },
  deleteProject: { method: "DELETE", path: "/api/v1/projects/{project}" },
  duplicateProject: { method: "POST", path: "/api/v1/projects/{project}/duplicate" },
  movePlan: { method: "GET", path: "/api/v1/projects/{project}/move" },
  moveProject: { method: "POST", path: "/api/v1/projects/{project}/move" },
  projectNetwork: { method: "GET", path: "/api/v1/projects/{project}/private-network" },
  turnProjectNetwork: { method: "PUT", path: "/api/v1/projects/{project}/private-network" },
  privateNetwork: { method: "GET", path: "/api/v1/private-network" },
  setPrivatePort: { method: "PUT", path: "/api/v1/private-network/servers/{server}" },
  setExpiry: { method: "PUT", path: "/api/v1/projects/{project}/expiry" },
  clearExpiry: { method: "DELETE", path: "/api/v1/projects/{project}/expiry" },
  service: { method: "GET", path: SERVICE },
  destroyService: { method: "DELETE", path: SERVICE },
  deploy: { method: "POST", path: `${SERVICE}/deploy` },
  restart: { method: "POST", path: `${SERVICE}/restart` },
  start: { method: "POST", path: `${SERVICE}/start` },
  stop: { method: "POST", path: `${SERVICE}/stop` },
  logs: { method: "GET", path: `${SERVICE}/logs/search` },
  deployments: { method: "GET", path: `${SERVICE}/deployments` },
  checkedDeploys: { method: "GET", path: `${SERVICE}/checked-deploys` },
  startCheckedDeploy: { method: "POST", path: `${SERVICE}/checked-deploys` },
  checkedDeploy: { method: "GET", path: `${SERVICE}/checked-deploys/{id}` },
  revertCheckedDeploy: { method: "POST", path: `${SERVICE}/checked-deploys/{id}/revert` },
  source: { method: "GET", path: `${SERVICE}/source` },
  saveSource: { method: "PUT", path: `${SERVICE}/source` },
  uploadSource: { method: "PUT", path: `${SERVICE}/source/upload` },
  domains: { method: "GET", path: `${SERVICE}/domains` },
  addDomain: { method: "POST", path: `${SERVICE}/domains` },
  removeDomain: { method: "DELETE", path: `${SERVICE}/domains/{domain}` },
  primaryDomain: { method: "POST", path: `${SERVICE}/domains/{domain}/primary` },
  maintenance: { method: "GET", path: `${SERVICE}/maintenance` },
  saveMaintenance: { method: "PUT", path: `${SERVICE}/maintenance` },
  credentials: { method: "GET", path: `${SERVICE}/credentials` },
  revealCredential: { method: "POST", path: `${SERVICE}/credentials/reveal` },
  scripts: { method: "GET", path: `${SERVICE}/scripts` },
  addScript: { method: "POST", path: `${SERVICE}/scripts` },
  replaceScript: { method: "PUT", path: `${SERVICE}/scripts` },
  removeScript: { method: "DELETE", path: `${SERVICE}/scripts/{index}` },
  runScript: { method: "POST", path: `${SERVICE}/script-runs` },
  scriptRun: { method: "GET", path: `${SERVICE}/script-runs/{id}` },
  backups: { method: "GET", path: `${SERVICE}/backups` },
  runBackup: { method: "POST", path: `${SERVICE}/backups/configs/{config}/run` },
  databaseNames: { method: "GET", path: `${SERVICE}/backups/databases` },
  storagePlaces: { method: "GET", path: `${SERVICE}/backups/destinations` },
  importOptions: { method: "GET", path: `${SERVICE}/import` },
  uploadSql: { method: "POST", path: `${SERVICE}/import/sql/upload` },
  importSql: { method: "POST", path: `${SERVICE}/import/sql` },
  uploadFiles: { method: "POST", path: `${SERVICE}/import/files/upload` },
  importFiles: { method: "POST", path: `${SERVICE}/import/files` },
  fileSources: { method: "GET", path: `${SERVICE}/file-sources` },
  addFileSource: { method: "POST", path: `${SERVICE}/file-sources` },
  saveFileSource: { method: "PUT", path: `${SERVICE}/file-sources/{source}` },
  removeFileSource: { method: "DELETE", path: `${SERVICE}/file-sources/{source}` },
  compareFiles: { method: "POST", path: `${SERVICE}/file-sources/{source}/compare` },
  copyFiles: { method: "POST", path: `${SERVICE}/file-sources/{source}/copy` },
  vulnerabilities: { method: "GET", path: `${SERVICE}/vulnerabilities` },
  scanImage: { method: "POST", path: `${SERVICE}/vulnerabilities` },
  vulnerabilityHistory: { method: "GET", path: `${SERVICE}/vulnerabilities/history` },
  vulnerabilityDiff: { method: "GET", path: `${SERVICE}/vulnerabilities/diff` },
  vulnerabilityExceptions: { method: "GET", path: `${SERVICE}/vulnerabilities/exceptions` },
  acceptVulnerability: { method: "POST", path: `${SERVICE}/vulnerabilities/exceptions` },
  endVulnerabilityException: { method: "DELETE", path: `${SERVICE}/vulnerabilities/exceptions/{exception}` },
  executions: { method: "GET", path: "/api/v1/projects/{project}/executions" },
  execute: { method: "POST", path: "/api/v1/projects/{project}/executions" },
  execution: { method: "GET", path: "/api/v1/projects/{project}/executions/{id}" },
  decision: { method: "POST", path: "/api/v1/projects/{project}/executions/{id}/decision" },
  executionControl: { method: "POST", path: "/api/v1/projects/{project}/executions/{id}/control" },
  archiveRun: { method: "GET", path: "/api/v1/projects/{project}/executions/{id}/evidence" },
  publication: { method: "GET", path: "/api/v1/projects/{project}/publication" },
  grantPublication: { method: "PUT", path: "/api/v1/projects/{project}/publication" },
  revokePublication: { method: "DELETE", path: "/api/v1/projects/{project}/publication/{id}" },
  checks: { method: "GET", path: "/api/v1/projects/{project}/checks" },
  review: { method: "POST", path: "/api/v1/maintenance/review" },
  linkTarget: { method: "POST", path: "/api/v1/maintenance/link" },
  readiness: { method: "POST", path: "/api/v1/projects/{project}/maintenance" },
  runChecks: { method: "POST", path: "/api/v1/projects/{project}/checks" },
  eventState: { method: "GET", path: "/api/v1/projects/{project}/events" },
  subscribe: { method: "POST", path: "/api/v1/projects/{project}/events" },
  unsubscribe: { method: "DELETE", path: "/api/v1/projects/{project}/events/{id}" },
  redeliver: { method: "POST", path: "/api/v1/projects/{project}/events/deliveries/{id}/resend" },
  saveRetention: { method: "PUT", path: "/api/v1/projects/{project}/events/server-retention" },
  exportEvidence: { method: "GET", path: "/api/v1/projects/{project}/events/evidence/{category}" },
  profile: { method: "GET", path: "/api/v1/projects/{project}/profile" },
  saveProfile: { method: "PUT", path: "/api/v1/projects/{project}/profile" },
  manifest: { method: "POST", path: "/api/v1/projects/{project}/profile/manifests/{id}" },
  inventory: { method: "GET", path: "/api/v1/inventory" },
  tracked: { method: "GET", path: "/api/v1/projects/{project}/tracked-branches" },
  trackBranch: { method: "POST", path: "/api/v1/projects/{project}/tracked-branches" },
  untrackBranch: { method: "DELETE", path: "/api/v1/projects/{project}/tracked-branches/{id}" },
  auditBranch: { method: "POST", path: "/api/v1/projects/{project}/tracked-branches/{id}/audit" },
  branchHistory: { method: "GET", path: "/api/v1/projects/{project}/tracked-branches/{id}/history" },
  security: { method: "GET", path: "/api/v1/security" },
  saveSecuritySettings: { method: "PUT", path: "/api/v1/security/settings" },
  watchProject: { method: "PUT", path: "/api/v1/security/projects/{project}" },
  securityExceptions: { method: "GET", path: "/api/v1/security/exceptions" },
  projectSecurity: { method: "GET", path: "/api/v1/projects/{project}/security" },
  projectVulnerabilities: { method: "GET", path: "/api/v1/projects/{project}/vulnerabilities" },
  startSurvey: { method: "POST", path: "/api/v1/projects/{project}/security/surveys" },
  surveys: { method: "GET", path: "/api/v1/projects/{project}/security/surveys" },
  survey: { method: "GET", path: "/api/v1/projects/{project}/security/surveys/{survey}" },
  tests: { method: "GET", path: `${SERVICE}/tests` },
  saveTestSettings: { method: "PUT", path: `${SERVICE}/tests/settings` },
  testSuites: { method: "GET", path: `${SERVICE}/tests/suites` },
  uploadTestSuite: { method: "POST", path: `${SERVICE}/tests/uploads` },
  startTestRun: { method: "POST", path: `${SERVICE}/tests/runs` },
  testRun: { method: "GET", path: `${SERVICE}/tests/runs/{run}` },
  testRunFile: { method: "GET", path: `${SERVICE}/tests/runs/{run}/files/{file}` },
  loadChecks: { method: "GET", path: `${SERVICE}/load-checks` },
  startLoadCheck: { method: "POST", path: `${SERVICE}/load-checks` },
  loadCheck: { method: "GET", path: `${SERVICE}/load-checks/{check}` },
  ...BOX_ROUTES,
  ...STUDIO_ROUTES,
  ...SERVICE_ROUTES,
  ...SERVER_ROUTES,
  metrics: { method: "GET", path: `${SERVICE}/metrics` },
  releases: { method: "GET", path: `${SERVICE}/releases` },
  registryCopies: { method: "GET", path: `${SERVICE}/registry/copies` },
  rollback: { method: "POST", path: `${SERVICE}/releases/{number}/rollback` },
  serviceEnv: { method: "GET", path: `${SERVICE}/environment` },
  saveServiceEnv: { method: "PUT", path: `${SERVICE}/environment` },
  revealServiceEnv: { method: "POST", path: `${SERVICE}/environment/reveal` },
  projectEnv: { method: "GET", path: "/api/v1/projects/{project}/env" },
  saveProjectEnv: { method: "PUT", path: "/api/v1/projects/{project}/env" },
  revealProjectEnv: { method: "POST", path: "/api/v1/projects/{project}/env/reveal" },
  actions: { method: "GET", path: "/api/v1/actions" },
  action: { method: "GET", path: "/api/v1/actions/{id}" },
  cancelAction: { method: "POST", path: "/api/v1/actions/{id}/cancel" },
  openapi: { method: "GET", path: "/api/v1/openapi.json" },
  systemInfo: { method: "GET", path: "/api/v1/system/info" },
  logout: { method: "POST", path: "/api/v1/auth/logout" },
  cliLoginStart: { method: "POST", path: "/api/v1/auth/cli/start" },
  cliLoginToken: { method: "POST", path: "/api/v1/auth/cli/token" },
  sessions: { method: "GET", path: "/api/v1/me/sessions" },
  endSession: { method: "DELETE", path: "/api/v1/me/sessions/{session}" },
  users: { method: "GET", path: "/api/v1/users" },
  updateUser: { method: "PUT", path: "/api/v1/users/{user}" },
  setUserActive: { method: "POST", path: "/api/v1/users/{user}/active" },
  inviteUsers: { method: "POST", path: "/api/v1/users/invitations" },
} as const satisfies Record<string, RouteRef>;

export type RouteName = keyof typeof ROUTES;

/** Fills in a route's placeholders. Each value is one path segment, whatever it contains. */
export function fillPath(path: string, params: Record<string, string>): string {
  return path.replace(/\{(\w+)\}/g, (_placeholder, name: string) => encodeURIComponent(params[name] ?? ""));
}

export type ServiceRef = { project: string; service: string };
export type ImageRef = { project: string; image: string };

/** As long as the panel's own proxy lets one request last, which a large file on a slow line can take. */
const UPLOAD_TIMEOUT_MS = 60 * 60_000;

/** The calls people and agents make most, typed from the contract the server itself is built on. */
export function panelApi(client: PanelClient) {
  const call = <T>(
    route: RouteRef,
    params: Record<string, string> = {},
    options?: Parameters<PanelClient["request"]>[2],
  ) => client.request<T>(route.method, fillPath(route.path, params), options);

  /** The same call, sent by the panel to another server it manages: administrators only. */
  const callOn =
    (node: string): typeof call =>
    (route, params = {}, options) =>
      call(
        { method: route.method, path: route.path.replace("/api/v1/", "/api/v1/nodes/{node}/") },
        { ...params, node },
        options,
      );

  const lifecycle = (route: RouteRef, target: ServiceRef) => call<ActionEntry>(route, target);
  const service = (target: ServiceRef) => call<ServiceDetail>(ROUTES.service, target);

  return {
    identity: () => call<CallerIdentity>(ROUTES.identity),
    /** The panel's own version, for whoever may call it at all. */
    systemInfo: () => call<SystemInfo>(ROUTES.systemInfo, {}, { timeoutMs: 10_000 }),
    projects: () => call<ProjectList>(ROUTES.projects),
    /**
     * With `expiry`, an ephemeral project: the panel removes it and its services on that date. With `closedNetwork`,
     * what runs in it never reaches the outside.
     */
    createProject: (name: string, more: Omit<CreateProjectRequest, "name"> = {}) =>
      call<ProjectSummary>(
        ROUTES.createProject,
        {},
        { body: { name, ...more } satisfies CreateProjectRequest },
      ),
    project: (project: string) => call<ProjectSummary>(ROUTES.project, { project }),
    /** The servers this panel manages beside its own, among those the caller has a part in. */
    /** The accounts the panel writes DNS records with. A key isn't told: a person is. */
    dnsAccounts: () => call<DnsAccountList>(ROUTES.dnsAccounts),
    /** Every name something here answers on whose records an account holds, and where it leads. */
    dnsNames: () => call<DnsNameList>(ROUTES.dnsNames),
    dnsName: (name: string) => call<DnsNameDetail>(ROUTES.dnsName, { name }),
    pointDnsName: (name: string, request: PointDnsNameRequest) =>
      call<ActionEntry>(ROUTES.pointDnsName, { name }, { body: request }),
    dnsChanges: () => call<DnsChangeList>(ROUTES.dnsChanges),
    undoDnsChange: (id: string) => call<ActionEntry>(ROUTES.undoDnsChange, { id }),
    /** What a person was asked to approve, by this key or by anybody whose request they can answer. */
    approvals: ({ waiting }: { waiting?: true } = {}) =>
      call<ApprovalList>(ROUTES.approvals, {}, { query: { waiting } }),
    /** Asks a person for calls a key can't make. Nothing is done until one of them approves. */
    askApproval: (request: AskApprovalRequest) => call<Approval>(ROUTES.askApproval, {}, { body: request }),
    approval: (approval: string, signal?: AbortSignal) =>
      call<Approval>(ROUTES.approval, { approval }, { signal }),
    withdrawApproval: (approval: string) => call<Approval>(ROUTES.withdrawApproval, { approval }),
    /**
     * For a person at a screen, which the phone app is: the panel takes neither from a key nor from the
     * command line. `revision` is that of the request as they read it.
     */
    approveApproval: (approval: string, revision: string) =>
      call<Approval>(
        ROUTES.approveApproval,
        { approval },
        { body: { revision } satisfies ApproveApprovalRequest },
      ),
    refuseApproval: (approval: string, comment = "") =>
      call<Approval>(
        ROUTES.refuseApproval,
        { approval },
        { body: (comment === "" ? {} : { comment }) satisfies RefuseApprovalRequest },
      ),
    nodes: () => call<ManagedNodeList>(ROUTES.nodes),
    node: (node: string) => call<ManagedNode>(ROUTES.node, { node }),
    /** What is created goes on the panel's own server, unless `node` names another. */
    createService: (target: ServiceRef, node?: string) =>
      call<ServiceDetail>(
        ROUTES.createService,
        { project: target.project },
        { body: { name: target.service, type: "app", node } satisfies CreateServiceRequest },
      ),
    /** A service with its source in one request: the panel leaves nothing behind when it refuses it. */
    defineService: (target: ServiceRef, source: SaveSourceRequest, node?: string) =>
      call<ServiceDetail>(
        ROUTES.defineService,
        { project: target.project },
        { body: { name: target.service, source, node } satisfies ServiceDefinitionRequest },
      ),
    createDatabase: (target: ServiceRef, engine: CreateDatabaseRequest["engine"], node?: string) =>
      call<ServiceDetail>(
        ROUTES.createDatabase,
        { project: target.project },
        { body: { name: target.service, engine, node } },
      ),
    /** One that keeps container images. */
    createRegistry: (target: ServiceRef, node?: string) =>
      call<ServiceDetail>(
        ROUTES.createRegistry,
        { project: target.project },
        { body: { name: target.service, node } satisfies CreateRegistryRequest },
      ),
    /** The mail of a project, held instead of sent. */
    mail: {
      hold: (project: string, body: CreateMailboxRequest) =>
        call<ServiceDetail>(ROUTES.createMailbox, { project }, { body }),
      state: (target: ServiceRef) => call<MailboxState>(ROUTES.mailbox, target),
      /** In force once the mailbox is deployed. */
      answerFor: (target: ServiceRef, hosts: string[]) =>
        call<MailboxState>(ROUTES.updateMailbox, target, { body: { hosts } satisfies UpdateMailboxRequest }),
      /** When each came and how large it is, which a key that only reads is given as well. */
      arrivals: (target: ServiceRef, query: MailArrivalsQuery = {}) =>
        call<MailArrivals>(ROUTES.mailArrivals, target, { query }),
      messages: (target: ServiceRef, query: HeldMessagesQuery = {}, signal?: AbortSignal) =>
        call<HeldMessages>(ROUTES.heldMessages, target, { query, signal }),
      message: (target: ServiceRef, message: string) =>
        call<HeldMessageDetail>(ROUTES.heldMessage, { ...target, message }),
      raw: (target: ServiceRef, message: string, signal?: AbortSignal) =>
        client.download(fillPath(ROUTES.heldMessageRaw.path, { ...target, message }), { signal }),
      attachment: (target: ServiceRef, message: string, index: number, signal?: AbortSignal) =>
        client.download(fillPath(ROUTES.heldAttachment.path, { ...target, message, index: String(index) }), {
          signal,
        }),
      clear: (target: ServiceRef) => call<ClearedMailbox>(ROUTES.clearMailbox, target),
    },
    /** What a project can take from the registries of the panel with no password, the last sent first. */
    imagesToPull: (project: string, query: { search?: string; page?: number } = {}) =>
      call<ImagesToPull>(ROUTES.imagesToPull, { project }, { query }),
    tagsToPull: (project: string, query: { image: string; page?: number }) =>
      call<TagsToPull>(ROUTES.tagsToPull, { project }, { query }),
    /** The builds of the images the panel makes from their repository. */
    imageBuilds: {
      list: (image: ImageRef, query: { limit?: number; before?: number } = {}) =>
        call<ImageBuildPage>(ROUTES.imageBuilds, image, { query }),
      read: (image: ImageRef, number: number, signal?: AbortSignal) =>
        call<ImageBuild>(ROUTES.imageBuild, { ...image, number: String(number) }, { signal }),
      start: (image: ImageRef, request: StartImageBuildRequest) =>
        call<AskedImageBuild>(ROUTES.startImageBuild, image, { body: request }),
      /** What it would do. Nothing is done. */
      tryOut: (image: ImageRef, request: StartImageBuildRequest) =>
        call<DryRunAnswer>(ROUTES.startImageBuild, image, { body: { ...request, dryRun: true } }),
    },
    /** What the programs of delivery pipelines may do. It is changed in the panel, by somebody signed in there. */
    pipeline: {
      settings: () => call<PipelineSettings>(ROUTES.pipeline),
      projects: (query: PipelineProjectsQuery = {}) =>
        call<PipelineProjectList>(ROUTES.pipelineProjects, {}, { query }),
      project: (project: string) => call<ProjectPipeline>(ROUTES.projectPipeline, { project }),
    },
    /** Copies of a project made for a program to try something in. What may be copied is chosen in the panel. */
    sandboxes: {
      list: () => call<SandboxList>(ROUTES.sandboxes),
      make: (request: CreateSandboxRequest) => call<Sandbox>(ROUTES.makeSandbox, {}, { body: request }),
      read: (sandbox: string, signal?: AbortSignal) => call<Sandbox>(ROUTES.sandbox, { sandbox }, { signal }),
      end: (sandbox: string) => call<Sandbox>(ROUTES.endSandbox, { sandbox }),
    },
    /** Sites that run elsewhere, which the panel looks at as a visitor does. Only a person says which. */
    outsideSites: {
      list: () => call<OutsideSiteList>(ROUTES.outsideSites),
      add: (site: SaveOutsideSiteRequest) => call<OutsideSite>(ROUTES.addOutsideSite, {}, { body: site }),
      read: (site: string) => call<OutsideSite>(ROUTES.outsideSite, { site }),
      /** Replaces all of it. */
      change: (site: string, changes: SaveOutsideSiteRequest) =>
        call<OutsideSite>(ROUTES.changeOutsideSite, { site }, { body: changes }),
      remove: (site: string) => call<unknown>(ROUTES.removeOutsideSite, { site }),
      readings: (site: string, query: { limit?: number; before?: number } = {}) =>
        call<OutsideReadingPage>(ROUTES.outsideReadings, { site }, { query }),
      /** The answer is the Action that is reading it. */
      ask: (site: string) => call<ActionEntry>(ROUTES.askOutsideReading, { site }),
    },
    /** New versions of those sites, put online by a program on their own server. Only a person asks for one. */
    outsideDeliveries: {
      list: (site: string, query: { limit?: number } = {}) =>
        call<OutsideDeliveryList>(ROUTES.outsideDeliveries, { site }, { query }),
      deliver: (site: string, body: OutsideDeliveryRequest) =>
        call<ActionEntry>(ROUTES.deliverOutside, { site }, { body }),
      goBack: (site: string, delivery: string) => call<ActionEntry>(ROUTES.returnOutside, { site, delivery }),
      program: (site: string) => call<OutsideProgram>(ROUTES.outsideProgram, { site }),
      saveProgram: (site: string, body: SaveOutsideProgramRequest) =>
        call<OutsideProgram>(ROUTES.saveOutsideProgram, { site }, { body }),
      removeProgram: (site: string) => call<unknown>(ROUTES.removeOutsideProgram, { site }),
      /** Shown once. The key before it is worth nothing any more. */
      makeKey: (site: string) => call<OutsideProgramKey>(ROUTES.makeOutsideKey, { site }),
      /** Changes nothing: it is how the program is tried. */
      askVersion: (site: string) => call<ActionEntry>(ROUTES.askOutsideVersion, { site }),
    },
    /** What the access logs of those sites say, in numbers. They are read where they are, and nothing changes there. */
    outsideLogs: {
      list: (site: string, query: { limit?: number } = {}) =>
        call<OutsideLogCountList>(ROUTES.outsideLogCounts, { site }, { query }),
      /** The answer is the Action that is counting. */
      ask: (site: string, body: OutsideLogRequest) =>
        call<ActionEntry>(ROUTES.countOutsideLog, { site }, { body }),
    },
    /** Versions of those sites that somebody else installs: what they were given, and whether it is online. */
    outsideHandovers: {
      table: () => call<OutsideHandoverTable>(ROUTES.outsideHandoverTable),
      list: (site: string) => call<OutsideHandoverList>(ROUTES.outsideHandovers, { site }),
      write: (site: string, body: SaveOutsideHandoverRequest) =>
        call<OutsideHandover>(ROUTES.writeOutsideHandover, { site }, { body }),
      /** Replaces all of it. Once it was handed over, only its signs can change. */
      change: (site: string, handover: string, body: SaveOutsideHandoverRequest) =>
        call<OutsideHandover>(ROUTES.changeOutsideHandover, { site, handover }, { body }),
      /** Only a person says that it was given to them. */
      handOver: (site: string, handover: string, body: HandOverRequest) =>
        call<OutsideHandover>(ROUTES.handOverOutside, { site, handover }, { body }),
      remove: (site: string, handover: string) =>
        call<unknown>(ROUTES.removeOutsideHandover, { site, handover }),
      /** The answer is the Action that is looking, at one site or at all of them. */
      look: (site: string | null) =>
        call<ActionEntry>(ROUTES.lookForOutsideHandovers, {}, { body: { site } }),
    },
    /** The same checks on several projects. For administrators. */
    series: {
      list: () => call<SeriesList>(ROUTES.allSeries),
      start: (recipe: SeriesRecipe) => call<SeriesDetail>(ROUTES.startSeries, {}, { body: recipe }),
      read: (series: string, signal?: AbortSignal) =>
        call<SeriesDetail>(ROUTES.series, { series }, { signal }),
      stop: (series: string) => call<SeriesDetail>(ROUTES.stopSeries, { series }, { body: {} }),
      resume: (series: string) => call<SeriesDetail>(ROUTES.resumeSeries, { series }, { body: {} }),
      forget: (series: string) => call<void>(ROUTES.forgetSeries, { series }),
    },
    /** The projects a registry is open to. Only a person opens it to one, signed in to the panel. */
    registryShares: (target: ServiceRef) => call<RegistryShares>(ROUTES.registryShares, target),

    source: (target: ServiceRef) => call<SourceSettings>(ROUTES.source, target),
    saveSource: (target: ServiceRef, source: SaveSourceRequest) =>
      call<ServiceSource>(ROUTES.saveSource, target, { body: source }),
    /** The archive goes as it is. The panel unpacks and builds it at the next deploy. */
    uploadSource: (
      target: ServiceRef,
      archive: Uint8Array,
      query: { fileName: string; path: string },
      signal?: AbortSignal,
    ) =>
      call<ServiceSource>(ROUTES.uploadSource, target, {
        query,
        raw: { body: archive, contentType: "application/octet-stream" },
        timeoutMs: 15 * 60_000,
        signal,
      }),
    deleteProject: (project: string, confirm: string) =>
      call<ActionEntry>(ROUTES.deleteProject, { project }, { body: { confirm } satisfies DestroyRequest }),

    /** A new project with this one's services, and its data unless told otherwise. */
    duplicateProject: (project: string, request: DuplicateProjectRequest) =>
      call<ActionEntry>(ROUTES.duplicateProject, { project }, { body: request }),
    /** What moving a project, or one of its services, to another server would do. Changes nothing. */
    movePlan: (
      project: string,
      { privateNetwork, ...way }: Omit<MoveProjectRequest, "confirm">,
    ): Promise<ProjectMovePlan> =>
      call<ProjectMovePlan>(
        ROUTES.movePlan,
        { project },
        {
          query: {
            ...way,
            ...(privateNetwork === undefined ? {} : { privateNetwork: String(privateNetwork) }),
          },
        },
      ),
    moveProject: (project: string, request: MoveProjectRequest) =>
      call<ActionEntry>(ROUTES.moveProject, { project }, { body: request }),
    /** Where each service of a project answers inside it, and from which of its servers. */
    projectNetwork: (project: string) => call<ProjectNetworkState>(ROUTES.projectNetwork, { project }),
    turnProjectNetwork: (project: string, enabled: boolean) =>
      call<ProjectNetworkState>(ROUTES.turnProjectNetwork, { project }, { body: { enabled } }),
    /** How the servers of the panel meet each other. */
    privateNetwork: () => call<PrivateNetworkState>(ROUTES.privateNetwork),
    setPrivatePort: (server: string, port: number) =>
      call<PrivateNetworkState>(ROUTES.setPrivatePort, { server }, { body: { port } }),
    setExpiry: (project: string, expiry: SetProjectExpiryRequest) =>
      call<ProjectSummary>(ROUTES.setExpiry, { project }, { body: expiry }),
    clearExpiry: (project: string) => call<ProjectSummary>(ROUTES.clearExpiry, { project }),

    service,
    destroyService: (target: ServiceRef, confirm: string) =>
      call<ActionEntry>(ROUTES.destroyService, target, { body: { confirm } satisfies DestroyRequest }),
    deploy: (target: ServiceRef, request: DeployRequest) =>
      call<ActionEntry>(ROUTES.deploy, target, { body: request }),
    restart: (target: ServiceRef) => lifecycle(ROUTES.restart, target),
    start: (target: ServiceRef) => lifecycle(ROUTES.start, target),
    stop: (target: ServiceRef) => lifecycle(ROUTES.stop, target),

    logs: (target: ServiceRef, query: Partial<LogSearchQuery>, signal?: AbortSignal) =>
      call<LogSearchResult>(ROUTES.logs, target, { query, timeoutMs: 120_000, signal }),
    deployments: (target: ServiceRef, query: Partial<ListDeploymentsQuery> = {}) =>
      call<DeploymentPage>(ROUTES.deployments, target, { query }),
    /** Deployments that prove themselves: the pages before and after, and the way back when one got worse. */
    checkedDeploys: {
      list: (target: ServiceRef) => call<CheckedDeploysDocument>(ROUTES.checkedDeploys, target),
      /** What it finds is kept under the Action's id. */
      start: (target: ServiceRef, request: StartCheckedDeployRequest) =>
        call<AskedAction>(ROUTES.startCheckedDeploy, target, { body: request }),
      /** What it would do. Nothing is done. */
      tryOut: (target: ServiceRef, request: StartCheckedDeployRequest) =>
        call<DryRunAnswer>(ROUTES.startCheckedDeploy, target, { body: { ...request, dryRun: true } }),
      read: (target: ServiceRef, id: string) =>
        call<CheckedDeployDetail>(ROUTES.checkedDeploy, { ...target, id }),
      revert: (target: ServiceRef, id: string, request: RevertCheckedDeployRequest) =>
        call<AskedAction>(ROUTES.revertCheckedDeploy, { ...target, id }, { body: request }),
      /** With the key of a request that was made before, it says so. */
      tryRevert: (
        target: ServiceRef,
        id: string,
        asked: Pick<RevertCheckedDeployRequest, "requestKey"> = {},
      ) =>
        call<DryRunAnswer>(
          ROUTES.revertCheckedDeploy,
          { ...target, id },
          { body: { confirm: target.service, dryRun: true, ...asked } satisfies RevertCheckedDeployRequest },
        ),
    },
    domains: (target: ServiceRef) => call<DomainList>(ROUTES.domains, target),
    addDomain: (target: ServiceRef, domain: SaveDomainRequest) =>
      call<DomainEntry>(ROUTES.addDomain, target, { body: domain }),
    removeDomain: (target: ServiceRef, domain: string) =>
      call<{ id: string }>(ROUTES.removeDomain, { ...target, domain }),
    primaryDomain: (target: ServiceRef, domain: string) =>
      call<DomainEntry>(ROUTES.primaryDomain, { ...target, domain }),
    maintenance: (target: ServiceRef) => call<MaintenanceSettings>(ROUTES.maintenance, target),
    saveMaintenance: (target: ServiceRef, settings: MaintenanceSettingsInput) =>
      call<MaintenanceSettings>(ROUTES.saveMaintenance, target, { body: settings }),
    credentials: (target: ServiceRef) => call<DatabaseCredentials>(ROUTES.credentials, target),
    /** One secret per call, which the panel records in its activity log. */
    revealCredential: (target: ServiceRef, secret: DatabaseSecretName) =>
      call<RevealedSecret>(ROUTES.revealCredential, target, {
        body: { secret } satisfies RevealSecretRequest,
      }),
    scripts: (target: ServiceRef) => call<ScriptList>(ROUTES.scripts, target),
    addScript: (
      target: ServiceRef,
      script: {
        name: string;
        script: string;
        runAfterDeploy?: boolean;
        schedule?: { cron: string; timeZone: string };
      },
    ) => call<ScriptList>(ROUTES.addScript, target, { body: script }),
    replaceScript: (target: ServiceRef, name: string, script: string) =>
      call<ScriptList>(ROUTES.replaceScript, target, { body: { name, script } }),
    removeScript: (target: ServiceRef, index: number) =>
      call<ScriptList>(ROUTES.removeScript, { ...target, index: String(index) }),
    runScript: (target: ServiceRef, script: string) =>
      call<ActionEntry & { run: ScriptRun }>(ROUTES.runScript, target, {
        body: { script } satisfies StartScriptRunRequest,
      }),
    scriptRun: (target: ServiceRef, id: string, signal?: AbortSignal) =>
      call<ScriptRunDetail>(ROUTES.scriptRun, { ...target, id }, { signal }),
    backups: (target: ServiceRef) => call<BackupsDocument>(ROUTES.backups, target),
    runBackup: (target: ServiceRef, config: string) =>
      call<ActionEntry>(ROUTES.runBackup, { ...target, config }, { body: {} }),
    /** The databases the running server holds. */
    databaseNames: (target: ServiceRef) => call<DatabaseNameList>(ROUTES.databaseNames, target),
    /** The connected storage providers, by name. */
    storagePlaces: (target: ServiceRef) => call<StorageProviderOptions>(ROUTES.storagePlaces, target),

    importOptions: (target: ServiceRef) => call<ImportOptions>(ROUTES.importOptions, target),
    /** The file goes as it is: SQL text, plain or compressed with gzip. */
    uploadSql: (target: ServiceRef, file: Uint8Array | Blob, query: UploadSqlQuery, signal?: AbortSignal) =>
      call<ActionEntry>(ROUTES.uploadSql, target, {
        query,
        raw: { body: file, contentType: "application/octet-stream" },
        timeoutMs: UPLOAD_TIMEOUT_MS,
        signal,
      }),
    /** The same with a file already at a storage provider: administrators only. */
    importSql: (target: ServiceRef, request: ImportSqlRequest) =>
      call<ActionEntry>(ROUTES.importSql, target, { body: request }),
    uploadFiles: (
      target: ServiceRef,
      archive: Uint8Array | Blob,
      query: UploadFilesQuery,
      signal?: AbortSignal,
    ) =>
      call<ActionEntry>(ROUTES.uploadFiles, target, {
        query,
        raw: { body: archive, contentType: "application/octet-stream" },
        timeoutMs: UPLOAD_TIMEOUT_MS,
        signal,
      }),
    importFiles: (target: ServiceRef, request: ImportFilesRequest) =>
      call<ActionEntry>(ROUTES.importFiles, target, { body: request }),
    /** Folders of other servers, and the volumes that take their files from them. */
    fileSources: {
      list: (target: ServiceRef) => call<FileSourceList>(ROUTES.fileSources, target),
      add: (target: ServiceRef, body: SaveFileSourceRequest) =>
        call<FileSource>(ROUTES.addFileSource, target, { body }),
      save: (target: ServiceRef, source: string, body: SaveFileSourceRequest) =>
        call<FileSource>(ROUTES.saveFileSource, { ...target, source }, { body }),
      remove: (target: ServiceRef, source: string) =>
        call<void>(ROUTES.removeFileSource, { ...target, source }),
      compare: (target: ServiceRef, source: string) =>
        call<ActionEntry>(ROUTES.compareFiles, { ...target, source }),
      copy: (target: ServiceRef, source: string, body: CopyFilesRequest) =>
        call<ActionEntry>(ROUTES.copyFiles, { ...target, source }, { body }),
    },

    vulnerabilities: (target: ServiceRef) => call<ServiceVulnerabilities>(ROUTES.vulnerabilities, target),
    scanImage: (target: ServiceRef) => call<ActionEntry>(ROUTES.scanImage, target),

    /** The security watch: what each scan and check found over time, and the gap between two. */
    executions: {
      list: (project: string) => call<{ items: ScenarioRun[] }>(ROUTES.executions, { project }),
      start: (project: string, body: ScenarioInput) =>
        call<ScenarioRun>(ROUTES.execute, { project }, { body }),
      get: (project: string, id: string) => call<ScenarioRun>(ROUTES.execution, { project, id }),
      decide: (project: string, id: string, approve: boolean, comment: string) =>
        call<ScenarioRun>(ROUTES.decision, { project, id }, { body: { approve, comment } }),
      control: (project: string, id: string, mode: "resume" | "abandon") =>
        call<ScenarioRun>(ROUTES.executionControl, { project, id }, { body: { mode } }),
      archive: (project: string, id: string) => call<ScenarioArchive>(ROUTES.archiveRun, { project, id }),
    },
    publication: {
      get: (project: string) => call<PublicationState>(ROUTES.publication, { project }),
      grant: (project: string, body: GrantRequest) =>
        call<PublicationState>(ROUTES.grantPublication, { project }, { body }),
      revoke: (project: string, id: string) =>
        call<PublicationState>(ROUTES.revokePublication, { project, id }),
    },
    review: (body: ReviewRequest) => call<ReviewReport>(ROUTES.review, {}, { body }),
    linkTarget: (body: LinkRequest) => call<ReviewRow>(ROUTES.linkTarget, {}, { body }),
    readiness: (project: string, body: MaintenanceRequest) =>
      call<MaintenanceReport>(ROUTES.readiness, { project }, { body }),
    checks: {
      list: (project: string, reference?: string) =>
        call<{ items: CheckReport[] }>(ROUTES.checks, { project }, { query: { reference } }),
      run: (project: string, body: CheckRequest) =>
        call<ActionEntry>(ROUTES.runChecks, { project }, { body }),
    },
    events: {
      list: (project: string) => call<EventState>(ROUTES.eventState, { project }),
      add: (project: string, body: SubscriptionInput) =>
        call<EventState>(ROUTES.subscribe, { project }, { body }),
      remove: (project: string, id: string) => call<EventState>(ROUTES.unsubscribe, { project, id }),
      resend: (project: string, id: string) => call<EventState>(ROUTES.redeliver, { project, id }),
      retain: (project: string, body: EvidenceRetention) =>
        call<EventState>(ROUTES.saveRetention, { project }, { body }),
      export: (project: string, category: EvidenceCategory, after: number) =>
        call<EvidencePage>(ROUTES.exportEvidence, { project, category }, { query: { after } }),
    },
    profile: {
      get: (project: string) => call<ProfileDocument>(ROUTES.profile, { project }),
      set: (project: string, body: PanelProfile) =>
        call<ProfileDocument>(ROUTES.saveProfile, { project }, { body }),
      validate: (project: string, id: string) => call<ValidatedManifest>(ROUTES.manifest, { project, id }),
    },
    inventory: {
      find: (name: string, range?: string, commit?: string) =>
        call<{ items: InventoryMatch[] }>(ROUTES.inventory, {}, { query: { name, range, commit } }),
      list: (project: string) => call<{ items: TrackedBranch[] }>(ROUTES.tracked, { project }),
      add: (project: string, request: TrackBranchRequest) =>
        call<TrackedBranch>(ROUTES.trackBranch, { project }, { body: request }),
      remove: (project: string, id: string) => call<void>(ROUTES.untrackBranch, { project, id }),
      audit: (project: string, id: string) => call<ActionEntry>(ROUTES.auditBranch, { project, id }),
      history: (project: string, id: string, reference?: string) =>
        call<{ items: BranchAudit[] }>(ROUTES.branchHistory, { project, id }, { query: { reference } }),
    },
    watch: {
      history: (target: ServiceRef, query: { source?: WatchSource; limit?: number; before?: string } = {}) =>
        call<WatchHistory>(ROUTES.vulnerabilityHistory, target, { query }),
      diff: (target: ServiceRef, query: { source?: WatchSource; from?: string; to?: string } = {}) =>
        call<WatchDiff>(ROUTES.vulnerabilityDiff, target, { query }),
      exceptions: (target: ServiceRef) => call<WatchExceptionList>(ROUTES.vulnerabilityExceptions, target),
      /** One exception per vulnerability of the service that matches, each until its end date. */
      accept: (target: ServiceRef, request: CreateWatchExceptionRequest) =>
        call<WatchExceptionList>(ROUTES.acceptVulnerability, target, { body: request }),
      endException: (target: ServiceRef, exception: string) =>
        call<WatchException>(ROUTES.endVulnerabilityException, { ...target, exception }),
      /** Every project, for an administrator. */
      overview: () => call<SecurityOverview>(ROUTES.security),
      saveSettings: (settings: WatchSettings) =>
        call<SecurityOverview>(ROUTES.saveSecuritySettings, {}, { body: settings }),
      setWatched: (project: string, watched: boolean) =>
        call<ProjectWatch>(ROUTES.watchProject, { project }, { body: { watched } }),
      allExceptions: (state: "active" | "all" = "active") =>
        call<WatchExceptionList>(ROUTES.securityExceptions, {}, { query: { state } }),
      project: (project: string) => call<ProjectWatch>(ROUTES.projectSecurity, { project }),
      /** What every service of a project has now, whatever server it runs on. */
      vulnerabilities: (project: string, query: { severity?: VulnerabilitySeverity } = {}) =>
        call<ProjectVulnerabilities>(ROUTES.projectVulnerabilities, { project }, { query }),
      /** Surveys the project now; a survey of it already under way is returned instead. */
      survey: (project: string) => call<StartedWatchSurvey>(ROUTES.startSurvey, { project }),
      surveys: (project: string, query: { limit?: number; before?: string } = {}) =>
        call<WatchSurveyList>(ROUTES.surveys, { project }, { query }),
      surveyDetail: (project: string, survey: string) =>
        call<WatchSurvey>(ROUTES.survey, { project, survey }),
    },

    /** What a service's checks look at, and the runs that are kept, the newest in full. */
    tests: {
      read: (target: ServiceRef) => call<ServiceTests>(ROUTES.tests, target),
      saveSettings: (target: ServiceRef, settings: SiteTestSettings) =>
        call<SiteTestSettings>(ROUTES.saveTestSettings, target, { body: settings }),
      /** The folders of a running box's workspace with a Playwright configuration. */
      suites: (target: ServiceRef) =>
        call<WorkspaceSuites>(ROUTES.testSuites, target, { timeoutMs: 120_000 }),
      /** The suite's folder, packed, for the one run that will name it. */
      upload: (target: ServiceRef, archive: Uint8Array | Blob, signal?: AbortSignal) =>
        call<UploadedSuite>(ROUTES.uploadTestSuite, target, {
          raw: { body: archive, contentType: "application/octet-stream" },
          timeoutMs: UPLOAD_TIMEOUT_MS,
          signal,
        }),
      /** The run this leaves has the Action's id. */
      start: (target: ServiceRef, request: StartTestRunRequest) =>
        call<ActionEntry>(ROUTES.startTestRun, target, { body: request }),
      run: (target: ServiceRef, run: string) => call<TestRunDetail>(ROUTES.testRun, { ...target, run }),
      /** A picture of a run, or its report. */
      file: (target: ServiceRef, run: string, file: string, signal?: AbortSignal) =>
        client.download(fillPath(ROUTES.testRunFile.path, { ...target, run, file }), {
          timeoutMs: UPLOAD_TIMEOUT_MS,
          signal,
        }),
      /** The measures of an app under load that are kept, and whether it can be measured. */
      loads: (target: ServiceRef) => call<ServiceLoadChecks>(ROUTES.loadChecks, target),
      /** The measure this leaves has the Action's id. */
      measure: (target: ServiceRef, request: StartLoadCheckRequest) =>
        call<ActionEntry>(ROUTES.startLoadCheck, target, { body: request }),
      load: (target: ServiceRef, check: string) => call<LoadCheck>(ROUTES.loadCheck, { ...target, check }),
    },

    /** Everything about a box: what it contains, its packages, its repository and its editor. */
    box: boxApi(call, service),

    /** The Studio: its projects, their conversations with the agent, their preview and their remarks. */
    studio: studioApi(call, (route, params, signal) =>
      client.download(fillPath(route.path, params), { signal }),
    ),

    /** What a service's own pages show and change beside the calls above. */
    pages: serviceApi(call),
    /** The server as a whole: its figures, its backup, its watches, its updates. */
    server: serverApi(call, callOn),

    metrics: (target: ServiceRef) => call<ServiceMetrics>(ROUTES.metrics, target),
    releases: (target: ServiceRef) => call<ReleaseList>(ROUTES.releases, target),
    /** A registry and its copies, asked of any of them. */
    registryCopies: (target: ServiceRef) => call<RegistryCopies>(ROUTES.registryCopies, target),
    rollback: (target: ServiceRef, number: number, confirm: string) =>
      call<ActionEntry>(
        ROUTES.rollback,
        { ...target, number: String(number) },
        { body: { confirm } satisfies RollbackRequest },
      ),

    /** Names only. The values come from the reveal calls, which the panel records in its activity log. */
    serviceEnv: (target: ServiceRef) => call<ServiceEnvironment>(ROUTES.serviceEnv, target),
    saveServiceEnv: (target: ServiceRef, env: string) =>
      call<ServiceEnvironment>(ROUTES.saveServiceEnv, target, { body: { env } satisfies EnvDocument }),
    revealServiceEnv: (target: ServiceRef) => call<EnvDocument>(ROUTES.revealServiceEnv, target),
    projectEnv: (project: string) => call<EnvSummary>(ROUTES.projectEnv, { project }),
    saveProjectEnv: (project: string, env: string) =>
      call<EnvSummary>(ROUTES.saveProjectEnv, { project }, { body: { env } satisfies EnvDocument }),
    revealProjectEnv: (project: string) => call<EnvDocument>(ROUTES.revealProjectEnv, { project }),

    actions: (query: Partial<ListActionsQuery> = {}) => call<ActionPage>(ROUTES.actions, {}, { query }),
    /** `lines`: only the last of its output. */
    action: (id: string, signal?: AbortSignal, query: Partial<ReadActionQuery> = {}) =>
      call<ActionDetail>(ROUTES.action, { id }, { query, signal }),
    cancelAction: (id: string) => call<ActionEntry>(ROUTES.cancelAction, { id }),

    /** Ends the session the call is made with: a person's session from `opsifier login --web`. */
    logout: () => call<unknown>(ROUTES.logout),
    /**
     * Unauthenticated: asks to sign the command line in as a person, approved in a browser. The
     * Opsifier app asks with `kind: "mobile"`, which a panel from before it refuses with 400.
     */
    startCliLogin: (client: string, kind?: CliLoginKind) =>
      call<CliLoginStarted>(
        ROUTES.cliLoginStart,
        {},
        { body: (kind === undefined ? { client } : { client, kind }) satisfies CliLoginStart },
      ),
    /** Unauthenticated: the session once approved, `{ status: "pending" }` until then. */
    collectCliLogin: (deviceCode: string) =>
      call<CliLoginSession | { status: "pending" }>(
        ROUTES.cliLoginToken,
        {},
        { body: { deviceCode } satisfies CliLoginCollect },
      ),

    /** Where the account is signed in: a person's session only, never an API key. */
    sessions: () => call<AccountSessionList>(ROUTES.sessions),
    /** Signs one of the account's other sessions out: a lost phone, say. */
    endSession: (session: string) => call<unknown>(ROUTES.endSession, { session }),

    /** Accounts: a person's session only, never an API key. */
    users: () => call<UserList>(ROUTES.users),
    updateUser: (user: string, body: UpdateUserRequest) =>
      call<PanelUser>(ROUTES.updateUser, { user }, { body }),
    setUserActive: (user: string, active: boolean) =>
      call<PanelUser>(ROUTES.setUserActive, { user }, { body: { active } }),
    inviteUsers: (body: CreateInvitationsRequest) =>
      call<CreatedInvitations>(ROUTES.inviteUsers, {}, { body }),
  };
}

export type PanelApi = ReturnType<typeof panelApi>;
