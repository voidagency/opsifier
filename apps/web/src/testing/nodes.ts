import type { ManagedNode, ServiceDetail, ServiceSummary } from "@opsifier/contract";

/** A node as the panel tells of it: connected and up to date, unless it is said otherwise. */
export const managedNode = (overrides: Partial<ManagedNode> = {}): ManagedNode => ({
  id: "n1",
  name: "edge",
  place: null,
  closed: false,
  status: "connected",
  since: "2026-01-01T00:00:00.000Z",
  lastSeenAt: "2026-01-01T00:00:00.000Z",
  services: 1,
  version: "0.0.0-test",
  current: true,
  details: {
    problem: null,
    address: "203.0.113.7",
    port: 22,
    hostKeys: [{ keyType: "ssh-ed25519", fingerprint: "SHA256:abc" }],
    system: null,
    update: null,
    strays: [],
    credentials: { github: null, destinations: [] },
    visitors: "direct",
    commandExpiresAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  },
  ...overrides,
});

export const serviceOn = (
  node: string | null,
  name: string,
  overrides: Partial<ServiceSummary> = {},
): ServiceSummary => ({
  projectName: "shop",
  name,
  type: "app",
  status: "running",
  replicas: { running: 1, desired: 1 },
  activeAction: null,
  runtimeUncertain: null,
  wake: ["succeeded"],
  lastDeployedAt: "2026-01-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z",
  node,
  ...overrides,
});

export const detailOn = (
  node: string | null,
  name: string,
  overrides: Partial<ServiceDetail> = {},
): ServiceDetail => ({
  ...serviceOn(node, name),
  source: { type: "image", image: "nginx:alpine", username: null, hasPassword: false },
  notes: "",
  notesHidden: false,
  stopped: false,
  primaryUrl: null,
  pendingChanges: false,
  answering: true,
  ...overrides,
});

/** The project `shop`, with its back on the panel's own server and its front on `edge`. */
export const splitProject = (services = [serviceOn(null, "back"), serviceOn("edge", "front")]) => {
  const project = { name: "shop", createdAt: "2026-01-01T00:00:00.000Z", services };
  return {
    "GET /projects": { projects: [project], viewer: { admin: true, canCreate: true } },
    "GET /projects/shop": project,
  };
};
