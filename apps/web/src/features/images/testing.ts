import type {
  ImageBuild,
  ImageBuilder,
  ImageDestination,
  ImageEntry,
  ImageList,
  ImageSettings,
  ImageTag,
  ImageTrouble,
} from "@opsifier/contract";

/** Images and builds as the server answers them, for the tests of these pages. */

export const LONG_AGO = "2026-01-01T00:00:00.000Z";
export const COMMIT = "0123456789abcdef0123456789abcdef01234567";
export const HUB = "docker.io/team/app";

export const buildOf = (more: Partial<ImageBuild> = {}): ImageBuild => ({
  projectName: "shop",
  imageName: "app",
  number: 7,
  status: "succeeded",
  wait: null,
  trigger: "watch",
  actorEmail: null,
  origin: "system",
  originDetail: null,
  requestKey: null,
  repository: "team/app",
  ref: { kind: "tag", name: "v1.2.3" },
  commit: COMMIT,
  recipe: { dockerfile: "docker/Dockerfile", context: "/", stage: "" },
  fresh: false,
  names: [
    { name: "1.2.3", moves: false, outcomes: { [HUB]: "done" } },
    { name: "latest", moves: true, outcomes: { [HUB]: "done" } },
  ],
  chosen: false,
  repositories: [HUB],
  server: "main",
  platform: "linux/amd64",
  digest: `sha256:${"a".repeat(64)}`,
  sizeBytes: 250_000_000,
  sizeBefore: null,
  reusedBuild: null,
  problem: null,
  actionId: "act7",
  returns: 0,
  requestedAt: LONG_AGO,
  startedAt: LONG_AGO,
  finishedAt: "2026-01-01T00:03:00.000Z",
  ...more,
});

export const tagOf = (more: Partial<ImageTag> = {}): ImageTag => ({
  name: "1.2.3",
  moves: false,
  build: 7,
  digest: `sha256:${"a".repeat(64)}`,
  actorEmail: null,
  movedTo: null,
  updatedAt: LONG_AGO,
  ...more,
});

export const entryOf = (more: Partial<ImageEntry> = {}): ImageEntry => ({
  projectName: "shop",
  name: "app",
  repository: "team/app",
  platform: "linux/amd64",
  server: "main",
  lostServer: null,
  repositories: [HUB],
  rules: [{ on: "tag", pattern: "{version}" }],
  watch: true,
  followed: true,
  watchedAt: LONG_AGO,
  repositoryProblem: null,
  troubles: [],
  lastBuild: buildOf(),
  waiting: 0,
  tags: [tagOf()],
  createdAt: LONG_AGO,
  ...more,
});

export const listOf = (more: Partial<ImageList> = {}): ImageList => ({
  items: [],
  troubles: [],
  queue: [],
  canCreate: true,
  ready: { server: true, destination: true },
  ...more,
});

export const GITHUB_REFUSED: ImageTrouble = {
  id: "host:github.com",
  kind: "host",
  name: "github.com",
  problem: {
    code: "github_refused",
    message: "GitHub no longer accepts the panel's account.",
    params: { reason: "Bad credentials" },
  },
  since: LONG_AGO,
  images: 2,
};

export const settingsOf = (more: Partial<ImageSettings> = {}): ImageSettings => ({
  projectName: "shop",
  name: "app",
  source: { type: "github", repository: "team/app" },
  deployKey: null,
  dockerfile: "docker/Dockerfile",
  context: "/",
  stage: "",
  arguments: ["APP_ENV"],
  secrets: [],
  platform: "linux/amd64",
  server: null,
  lostServer: null,
  targets: [{ destination: { id: "d1", name: "Docker Hub", address: "docker.io" }, repository: "team/app" }],
  reads: [],
  rules: [
    {
      id: "r1",
      on: "tag",
      pattern: "v{version}",
      tags: ["{version}", "latest"],
      dockerfile: null,
      context: null,
      stage: null,
      arguments: [],
    },
  ],
  watch: true,
  signal: null,
  githubConfigured: false,
  ...more,
});

export const registryOf = (more: Partial<ImageDestination> = {}): ImageDestination => ({
  id: "d1",
  name: "Docker Hub",
  kind: "external",
  address: "docker.io",
  username: "team",
  images: 3,
  lastCheckAt: LONG_AGO,
  problem: null,
  createdAt: LONG_AGO,
  ...more,
});

export const builderOf = (more: Partial<ImageBuilder> = {}): ImageBuilder => ({
  server: "main",
  cpus: 2,
  memoryMb: 4096,
  atOnce: 1,
  cacheGb: 20,
  isDefault: true,
  mirror: null,
  status: "ready",
  problem: null,
  engine: "v0.35.2",
  platforms: [
    { platform: "linux/arm64", way: "own", ownMs: 900, kernelMs: null, bundledMs: null },
    { platform: "linux/amd64", way: "kernel", ownMs: null, kernelMs: 3500, bundledMs: 10_900 },
  ],
  preparedAt: LONG_AGO,
  images: 0,
  running: 0,
  waiting: 0,
  heir: null,
  ...more,
});

const asMember = (role: "maintainer" | "operator" | "viewer") => ({
  "GET /auth/session": {
    status: "signed-in",
    user: {
      id: "u2",
      email: "member@example.com",
      role: "member",
      twoFactorEnabled: false,
      hostAdmin: false,
    },
  },
  "GET /auth/identity": {
    user: { id: "u2", email: "member@example.com", role: "member" },
    credential: { kind: "session" },
    projects: [{ name: "shop", role }],
    allProjects: null,
    operations: [],
  },
  "GET /studio": {
    enabled: false,
    agentConfigured: false,
    canAddProjects: false,
    agentPerProject: false,
    apps: [],
  },
});

export const AS_MAINTAINER = asMember("maintainer");
export const AS_OPERATOR = asMember("operator");
export const AS_VIEWER = asMember("viewer");
