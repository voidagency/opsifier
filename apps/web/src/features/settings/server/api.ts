import {
  type ActionEntry,
  actionEntry,
  apiKeyList,
  type CreateApiKeyRequest,
  type CreateUserRequest,
  certificateCheck,
  certificateList,
  cleanupPreview,
  createdApiKey,
  type DockerCleanupKind,
  diskUsageListing,
  dockerUpdateCheck,
  type ImportCertificateRequest,
  importedCertificate,
  letsEncryptEmail,
  type MonitoringSettings,
  monitoringOverview,
  notificationChannel,
  notificationChannelList,
  notificationDeliveryList,
  panelDomainSettings,
  panelUser,
  proxyCustomConfig,
  proxyDashboard,
  proxyDashboardStatus,
  proxyEnvironment,
  proxyEnvironmentSummary,
  type RevealServerBackupKeyRequest,
  type SaveNotificationChannelRequest,
  type SavePanelDomainRequest,
  type SaveServerBackupRequest,
  type SaveServiceDomainRequest,
  serverBackupKey,
  serverBackupSaved,
  serverBackupSnapshots,
  serverBackupState,
  serverOverview,
  serviceDomainSettings,
  type TestNotificationRequest,
  type TrustedProxiesSettings,
  type TwoFactorPolicy,
  testNotificationResult,
  trustedProxiesSettings,
  twoFactorPolicyState,
  type UpdateUserRequest,
  userList,
} from "@opsifier/contract";
import { queryOptions } from "@tanstack/react-query";
import { api } from "../../../lib/api";
import { keyOn, pathOn } from "../../nodes/chosen";

export const serverKey = ["server"] as const;

/** What is about one server takes the node it is, or null for the panel's own. */
type Server = string | null;

export const serverOverviewQuery = (node: Server) =>
  queryOptions({
    queryKey: keyOn(node, ["server", "overview"]),
    queryFn: ({ signal }) => api.get(pathOn(node, "/server/overview"), { schema: serverOverview, signal }),
    refetchInterval: 30_000,
  });

export const panelDomainQuery = queryOptions({
  queryKey: ["server", "panel-domain"] as const,
  queryFn: ({ signal }) => api.get("/server/panel-domain", { schema: panelDomainSettings, signal }),
});

export const serviceDomainQuery = (node: Server) =>
  queryOptions({
    queryKey: keyOn(node, ["server", "service-domain"]),
    queryFn: ({ signal }) =>
      api.get(pathOn(node, "/server/service-domain"), { schema: serviceDomainSettings, signal }),
  });

export const letsEncryptQuery = queryOptions({
  queryKey: ["server", "letsencrypt"] as const,
  queryFn: ({ signal }) => api.get("/server/letsencrypt-email", { schema: letsEncryptEmail, signal }),
});

export const trustedProxiesQuery = (node: Server) =>
  queryOptions({
    queryKey: keyOn(node, ["server", "trusted"]),
    queryFn: ({ signal }) =>
      api.get(pathOn(node, "/server/proxy/trusted-proxies"), { schema: trustedProxiesSettings, signal }),
  });

export const customConfigQuery = (node: Server) =>
  queryOptions({
    queryKey: keyOn(node, ["server", "custom-config"]),
    queryFn: ({ signal }) =>
      api.get(pathOn(node, "/server/proxy/custom-config"), { schema: proxyCustomConfig, signal }),
  });

export const proxyEnvQuery = (node: Server) =>
  queryOptions({
    queryKey: keyOn(node, ["server", "proxy-env"]),
    queryFn: ({ signal }) =>
      api.get(pathOn(node, "/server/proxy/environment"), { schema: proxyEnvironmentSummary, signal }),
  });

export const dashboardQuery = (node: Server) =>
  queryOptions({
    queryKey: keyOn(node, ["server", "dashboard"]),
    queryFn: ({ signal }) =>
      api.get(pathOn(node, "/server/proxy/dashboard"), { schema: proxyDashboardStatus, signal }),
  });

export const dockerUpdateQuery = (node: Server) =>
  queryOptions({
    queryKey: keyOn(node, ["server", "docker-update"]),
    queryFn: ({ signal }) =>
      api.get(pathOn(node, "/server/docker/update"), { schema: dockerUpdateCheck, signal }),
    retry: false,
    staleTime: 0,
  });

export const cleanupPreviewQuery = (node: Server, kind: DockerCleanupKind) =>
  queryOptions({
    queryKey: keyOn(node, ["server", "cleanup", kind]),
    queryFn: ({ signal }) =>
      api.get(pathOn(node, `/server/docker/cleanup/${kind}`), { schema: cleanupPreview, signal }),
    retry: false,
    staleTime: 0,
  });

export const diskQuery = (node: Server, path: string) =>
  queryOptions({
    queryKey: keyOn(node, ["server", "disk", path]),
    queryFn: ({ signal }) =>
      api.get(pathOn(node, "/server/disk"), { schema: diskUsageListing, query: { path }, signal }),
    retry: false,
    staleTime: 10_000,
  });

/** What only the panel itself has: its address, its name for its own server, and its restart. */
export const panelApi = {
  savePanelDomain: (body: SavePanelDomainRequest) =>
    api.put("/server/panel-domain", { body, schema: panelDomainSettings }),
  saveEmail: (email: string) => api.put("/server/letsencrypt-email", { body: { email } }),
  restart: (confirm: string): Promise<ActionEntry> =>
    api.post("/server/panel/restart", { body: { confirm }, schema: actionEntry }),
  refreshIp: (): Promise<ActionEntry> => api.post("/server/panel/refresh-ip", { schema: actionEntry }),
  setIp: (ip: string): Promise<ActionEntry> =>
    api.put("/server/panel/ip", { body: { ip }, schema: actionEntry }),
};

export const serverApi = (node: Server) => {
  const on = (path: string) => pathOn(node, `/server${path}`);
  return {
    setDailyCleanup: (enabled: boolean) => api.put(on("/daily-cleanup"), { body: { enabled } }),
    setReleasesKept: (keep: number) => api.put(on("/releases-kept"), { body: { keep } }),
    saveServiceDomain: (body: SaveServiceDomainRequest) =>
      api.put(on("/service-domain"), { body, schema: serviceDomainSettings }),
    reboot: (confirm: string): Promise<ActionEntry> =>
      api.post(on("/reboot"), { body: { confirm }, schema: actionEntry }),
    saveTrusted: (body: TrustedProxiesSettings): Promise<ActionEntry> =>
      api.put(on("/proxy/trusted-proxies"), { body, schema: actionEntry }),
    saveCustomConfig: (yaml: string) => api.put(on("/proxy/custom-config"), { body: { yaml } }),
    saveProxyEnv: (env: string) => api.put(on("/proxy/environment"), { body: { env } }),
    revealProxyEnv: () => api.post(on("/proxy/environment/reveal"), { schema: proxyEnvironment }),
    restartProxy: (confirm: string): Promise<ActionEntry> =>
      api.post(on("/proxy/restart"), { body: { confirm }, schema: actionEntry }),
    openDashboard: () => api.post(on("/proxy/dashboard"), { schema: proxyDashboard }),
    closeDashboard: () => api.delete(on("/proxy/dashboard")),
    runCleanup: (kind: DockerCleanupKind, confirm: string, items: string[]): Promise<ActionEntry> =>
      api.post(on(`/docker/cleanup/${kind}`), { body: { confirm, items }, schema: actionEntry }),
  };
};

export const usersQuery = queryOptions({
  queryKey: ["users"] as const,
  queryFn: ({ signal }) => api.get("/users", { schema: userList, signal }),
});

/** Under "users", so refreshing the accounts also refreshes how many still lack two-factor sign-in. */
export const twoFactorPolicyQuery = queryOptions({
  queryKey: ["users", "two-factor-policy"] as const,
  queryFn: ({ signal }) => api.get("/settings/two-factor", { schema: twoFactorPolicyState, signal }),
});

export const myKeysQuery = queryOptions({
  queryKey: ["api-keys", "me"] as const,
  queryFn: ({ signal }) => api.get("/me/api-keys", { schema: apiKeyList, signal }),
});

export const userKeysQuery = (user: string) =>
  queryOptions({
    queryKey: ["api-keys", user] as const,
    queryFn: ({ signal }) => api.get(`/users/${user}/api-keys`, { schema: apiKeyList, signal }),
  });

export const accessApi = {
  createUser: (body: CreateUserRequest) => api.post("/users", { body, schema: panelUser }),
  updateUser: (id: string, body: UpdateUserRequest) => api.put(`/users/${id}`, { body, schema: panelUser }),
  deleteUser: (id: string, confirm: string) => api.delete(`/users/${id}`, { body: { confirm } }),
  setUserActive: (id: string, active: boolean) =>
    api.post(`/users/${id}/active`, { body: { active }, schema: panelUser }),
  createKey: (body: CreateApiKeyRequest) => api.post("/me/api-keys", { body, schema: createdApiKey }),
  revokeMyKey: (id: string) => api.delete(`/me/api-keys/${id}`),
  revokeUserKey: (user: string, id: string) => api.delete(`/users/${user}/api-keys/${id}`),
  saveTwoFactorPolicy: (body: TwoFactorPolicy) =>
    api.put("/settings/two-factor", { body, schema: twoFactorPolicyState }),
};

export const channelsQuery = queryOptions({
  queryKey: ["notifications", "channels"] as const,
  queryFn: ({ signal }) => api.get("/notifications/channels", { schema: notificationChannelList, signal }),
});

export const deliveriesQuery = queryOptions({
  queryKey: ["notifications", "deliveries"] as const,
  queryFn: ({ signal }) => api.get("/notifications/deliveries", { schema: notificationDeliveryList, signal }),
  refetchInterval: 15_000,
});

export const notificationsApi = {
  create: (body: SaveNotificationChannelRequest) =>
    api.post("/notifications/channels", { body, schema: notificationChannel }),
  update: (id: string, body: SaveNotificationChannelRequest) =>
    api.put(`/notifications/channels/${id}`, { body, schema: notificationChannel }),
  remove: (id: string) => api.delete(`/notifications/channels/${id}`),
  test: (body: TestNotificationRequest) =>
    api.post("/notifications/test", { body, schema: testNotificationResult }),
  setAllowPrivate: (allowPrivateDestinations: boolean) =>
    api.put("/notifications/settings", { body: { allowPrivateDestinations } }),
};

export const certificatesQuery = (node: Server) =>
  queryOptions({
    queryKey: keyOn(node, ["certificates"]),
    queryFn: ({ signal }) => api.get(pathOn(node, "/certificates"), { schema: certificateList, signal }),
  });

export const removeCertificate = (node: Server, id: string, confirm: string): Promise<ActionEntry> =>
  api.delete(pathOn(node, `/certificates/${id}`), { body: { confirm }, schema: actionEntry });

export const checkCertificate = (node: Server, body: ImportCertificateRequest) =>
  api.post(pathOn(node, "/certificates/check"), { body, schema: certificateCheck });

export const importCertificate = (node: Server, body: ImportCertificateRequest) =>
  api.post(pathOn(node, "/certificates"), { body, schema: importedCertificate });

export const saveMonitoringSettings = (node: Server, body: MonitoringSettings) =>
  api.put(pathOn(node, "/settings/monitoring"), { body, schema: monitoringOverview });

export const serverBackupQuery = (node: Server) =>
  queryOptions({
    queryKey: keyOn(node, ["server", "backup"]),
    queryFn: () => api.get(pathOn(node, "/server/backup"), { schema: serverBackupState }),
  });

export const serverBackupApi = (node: Server) => {
  const base = pathOn(node, "/server/backup");
  return {
    save: (body: SaveServerBackupRequest) => api.put(base, { body, schema: serverBackupSaved }),
    run: () => api.post(`${base}/run`, { schema: actionEntry }),
    snapshots: () => api.get(`${base}/snapshots`, { schema: serverBackupSnapshots }),
    revealKey: (body: RevealServerBackupKeyRequest) =>
      api.post(`${base}/key`, { body, schema: serverBackupKey }),
  };
};
