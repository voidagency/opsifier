import type {
  ActionEntry,
  AllowlistState,
  ApplyPanelUpdateRequest,
  AttackWatch,
  AttackWatchRequest,
  CapacityGateSettings,
  CapacityGateState,
  CertificateList,
  DeployTemplateRequest,
  DomainsOverview,
  GithubBranchList,
  GithubRepositoryList,
  InstallTemplateRequest,
  ManagedNode,
  MetricsHistory,
  MetricsHistoryQuery,
  NotificationChannel,
  NotificationChannelList,
  NotificationDeliveryList,
  PanelUpdateStatus,
  ProjectMemberList,
  RevealedTemplateSecret,
  RevealTemplateSecretRequest,
  SaveNotificationChannelRequest,
  ServerBackupSnapshots,
  ServerBackupState,
  ServerOverview,
  ServerPurposeState,
  ServicesTrends,
  SetProjectMemberRequest,
  StorageReport,
  SystemMetrics,
  TemplateCatalogue,
  TemplateInstall,
  TemplateInstallList,
  TestNotificationRequest,
  TestNotificationResult,
} from "@opsifier/contract";
import type { RouteRef } from "./api";
import type { RequestOptions } from "./http";

/** What the pages about a server use, listed with the others in `ROUTES`. */
export const SERVER_ROUTES = {
  system: { method: "GET", path: "/api/v1/monitor/system" },
  systemHistory: { method: "GET", path: "/api/v1/monitor/system/history" },
  servicesTrends: { method: "GET", path: "/api/v1/monitor/services/trends" },
  storageReport: { method: "GET", path: "/api/v1/monitor/storage" },
  serverOverview: { method: "GET", path: "/api/v1/server/overview" },
  serverPurpose: { method: "GET", path: "/api/v1/server-purpose" },
  exemptions: { method: "GET", path: "/api/v1/server-purpose/allowlist" },
  capacityGate: { method: "GET", path: "/api/v1/server/capacity-gate" },
  saveCapacityGate: { method: "PUT", path: "/api/v1/server/capacity-gate" },
  serverBackup: { method: "GET", path: "/api/v1/server/backup" },
  runServerBackup: { method: "POST", path: "/api/v1/server/backup/run" },
  serverBackupCopies: { method: "GET", path: "/api/v1/server/backup/snapshots" },
  attackWatch: { method: "GET", path: "/api/v1/attack-watch" },
  setAttackWatch: { method: "PUT", path: "/api/v1/attack-watch" },
  notifications: { method: "GET", path: "/api/v1/notifications/channels" },
  saveNotificationChannel: { method: "PUT", path: "/api/v1/notifications/channels/{channel}" },
  testNotification: { method: "POST", path: "/api/v1/notifications/test" },
  notificationDeliveries: { method: "GET", path: "/api/v1/notifications/deliveries" },
  certificates: { method: "GET", path: "/api/v1/certificates" },
  allDomains: { method: "GET", path: "/api/v1/domains" },
  panelUpdate: { method: "GET", path: "/api/v1/system/update" },
  checkPanelUpdate: { method: "POST", path: "/api/v1/system/update/check" },
  applyPanelUpdate: { method: "POST", path: "/api/v1/system/update" },
  updateNode: { method: "POST", path: "/api/v1/nodes/{node}/update" },
  reconnectNode: { method: "POST", path: "/api/v1/nodes/{node}/reconnect" },
  projectMembers: { method: "GET", path: "/api/v1/projects/{project}/members" },
  setProjectMember: { method: "PUT", path: "/api/v1/projects/{project}/members/{user}" },
  templates: { method: "GET", path: "/api/v1/templates" },
  installTemplate: { method: "POST", path: "/api/v1/projects/{project}/templates" },
  deployTemplate: { method: "POST", path: "/api/v1/projects/{project}/templates/{install}/deploy" },
  templateInstalls: { method: "GET", path: "/api/v1/projects/{project}/templates" },
  revealTemplateSecret: {
    method: "POST",
    path: "/api/v1/projects/{project}/templates/{install}/secrets/reveal",
  },
  githubRepositories: { method: "GET", path: "/api/v1/github/repositories" },
  githubBranches: { method: "GET", path: "/api/v1/github/repositories/{owner}/{repo}/branches" },
} as const satisfies Record<string, RouteRef>;

type Call = <T>(route: RouteRef, params?: Record<string, string>, options?: RequestOptions) => Promise<T>;

/** What one server says about itself: its figures, its disk, its backup, its watch, its certificates. */
function oneServerApi(ask: Call) {
  return {
    system: () => ask<SystemMetrics>(SERVER_ROUTES.system),
    history: (query: Partial<MetricsHistoryQuery> = {}, signal?: AbortSignal) =>
      ask<MetricsHistory>(SERVER_ROUTES.systemHistory, {}, { query, signal }),
    /** The processor use of every service over the last hours, for the small curves of a list. */
    trends: () => ask<ServicesTrends>(SERVER_ROUTES.servicesTrends),
    storage: () => ask<StorageReport>(SERVER_ROUTES.storageReport),
    overview: () => ask<ServerOverview>(SERVER_ROUTES.serverOverview),
    purpose: () => ask<ServerPurposeState>(SERVER_ROUTES.serverPurpose),
    /** What is open without its password. */
    exemptions: () => ask<AllowlistState>(SERVER_ROUTES.exemptions),
    /** The load past which it holds ephemeral projects back: a person's session only. */
    capacityGate: () => ask<CapacityGateState>(SERVER_ROUTES.capacityGate),
    saveCapacityGate: (settings: CapacityGateSettings) =>
      ask<CapacityGateState>(SERVER_ROUTES.saveCapacityGate, {}, { body: settings }),
    backup: {
      state: () => ask<ServerBackupState>(SERVER_ROUTES.serverBackup),
      run: () => ask<ActionEntry>(SERVER_ROUTES.runServerBackup),
      copies: () => ask<ServerBackupSnapshots>(SERVER_ROUTES.serverBackupCopies, {}, { timeoutMs: 120_000 }),
    },
    /** What visitors sent that looks like an attack. It is watched, never blocked. */
    attacks: {
      read: (days: number) => ask<AttackWatch>(SERVER_ROUTES.attackWatch, {}, { query: { days } }),
      turn: (enabled: boolean) =>
        ask<ActionEntry>(
          SERVER_ROUTES.setAttackWatch,
          {},
          { body: { enabled } satisfies AttackWatchRequest },
        ),
    },
    certificates: () => ask<CertificateList>(SERVER_ROUTES.certificates),
  };
}

/** The calls about the panel as a whole, and about each server it manages. */
export function serverApi(ask: Call, askOn: (node: string) => Call) {
  return {
    ...oneServerApi(ask),
    /** The same calls answered by another server of the panel, to an administrator. */
    on: (node: string) => oneServerApi(askOn(node)),
    notifications: {
      list: () => ask<NotificationChannelList>(SERVER_ROUTES.notifications),
      save: (channel: string, request: SaveNotificationChannelRequest) =>
        ask<NotificationChannel>(SERVER_ROUTES.saveNotificationChannel, { channel }, { body: request }),
      test: (request: TestNotificationRequest) =>
        ask<TestNotificationResult>(SERVER_ROUTES.testNotification, {}, { body: request, timeoutMs: 60_000 }),
      deliveries: () => ask<NotificationDeliveryList>(SERVER_ROUTES.notificationDeliveries),
    },
    domains: () => ask<DomainsOverview>(SERVER_ROUTES.allDomains),
    /** The panel's own version, and the one that could replace it. */
    update: {
      status: () => ask<PanelUpdateStatus>(SERVER_ROUTES.panelUpdate),
      check: () => ask<PanelUpdateStatus>(SERVER_ROUTES.checkPanelUpdate, {}, { timeoutMs: 60_000 }),
      apply: (request: ApplyPanelUpdateRequest) =>
        ask<ActionEntry>(SERVER_ROUTES.applyPanelUpdate, {}, { body: request }),
    },
    /** A server the panel manages beside its own. */
    updateNode: (node: string) => ask<ActionEntry>(SERVER_ROUTES.updateNode, { node }),
    reconnectNode: (node: string) =>
      ask<ManagedNode>(SERVER_ROUTES.reconnectNode, { node }, { timeoutMs: 60_000 }),
    members: (project: string) => ask<ProjectMemberList>(SERVER_ROUTES.projectMembers, { project }),
    /** `null` takes the account's own part in the project back. */
    setMember: (project: string, user: string, role: SetProjectMemberRequest["role"]) =>
      ask<ProjectMemberList>(
        SERVER_ROUTES.setProjectMember,
        { project, user },
        { body: { role } satisfies SetProjectMemberRequest },
      ),
    templates: () => ask<TemplateCatalogue>(SERVER_ROUTES.templates),
    installTemplate: (project: string, request: InstallTemplateRequest) =>
      ask<TemplateInstall>(SERVER_ROUTES.installTemplate, { project }, { body: request }),
    /** Starts what was installed, each part after those it needs. */
    deployTemplate: (project: string, install: string) =>
      ask<ActionEntry>(
        SERVER_ROUTES.deployTemplate,
        { project, install },
        { body: { scope: "pending" } satisfies DeployTemplateRequest },
      ),
    /** What was created from templates in a project, with what to do next and the names of its secrets. */
    templateInstalls: (project: string) =>
      ask<TemplateInstallList>(SERVER_ROUTES.templateInstalls, { project }),
    /** One of the secrets made up for an install. The panel writes in its journal who read it. */
    revealTemplateSecret: (project: string, install: string, secret: RevealTemplateSecretRequest) =>
      ask<RevealedTemplateSecret>(SERVER_ROUTES.revealTemplateSecret, { project, install }, { body: secret }),
    github: {
      /** Those the panel's GitHub token opens, whose name holds `q` when it is given. */
      repositories: (q?: string, signal?: AbortSignal) =>
        ask<GithubRepositoryList>(SERVER_ROUTES.githubRepositories, {}, { query: { q }, signal }),
      branches: (owner: string, repo: string, q?: string, signal?: AbortSignal) =>
        ask<GithubBranchList>(SERVER_ROUTES.githubBranches, { owner, repo }, { query: { q }, signal }),
    },
  };
}
