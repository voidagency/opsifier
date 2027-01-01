import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ActionEntry,
  ActionPage,
  StudioAppDetail,
  StudioCheck,
  StudioConversation,
  StudioEventPage,
  StudioModels,
  StudioOverview,
  StudioSettings,
  StudioSync,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  apiErrorOf,
  call,
  createTestContext,
  setupAdmin,
  signInMember,
  TEST_ORIGIN,
  type TestContext,
} from "../../testing/harness";
import { AlertBook } from "../alerts/book";
import { watch } from "../alerts/service";
import { previewDockerfile } from "./preview";
import { DROP_SCRIPT } from "./repository-copy";
import { lookAtTurns } from "./turns";

let context: TestContext;
let cookie: string;

const api = <T = unknown>(path: string, method = "GET", body?: unknown, as = cookie) =>
  call<T>(context.app, `/api/v1${path}`, { method, body, cookie: as, origin: TEST_ORIGIN });

const PREVIEW = "/projects/lovable/services/sample-studio-preview";
const AGENT = {
  project: "lovable",
  service: "openhands",
  url: "http://127.0.0.1:18000",
  keyFile: "/home/openhands/.openhands/agent-canvas/api-key.txt",
  projectsDir: null as string | null,
};

type Raw = Record<string, unknown>;
interface AgentCall {
  method: string;
  path: string;
  body?: unknown;
  /** The saved model the script sends with it. */
  profile?: string;
  /** The conversation the script asks first whether it is at work. */
  whenIdle?: string;
}
interface FakeConversation {
  id: string;
  title: string | null;
  status: string;
  events: Raw[];
  started: Raw;
  sent: unknown[];
  /** How the Studio stopped it, if it did. */
  stoppedBy?: "interrupt" | "pause";
  /** The model it works with, a copy of its own. */
  llm: Profile | undefined;
  /** The model profile it was given on the way, if it was. */
  switchedTo?: string;
}

interface Profile {
  name: string;
  model: string;
  base_url: string | null;
  /** Where a conversation says it reaches it, when the saved model names a connection and no address. */
  reached_at?: string;
}
const PROFILES: Profile[] = [
  { name: "qwen-rtx", model: "openai/Qwen/Qwen3.6-27B", base_url: "http://100.89.0.1:8000/v1" },
  { name: "cloud", model: "anthropic/claude-sonnet-4-5", base_url: null },
];

let sequence = 0;
const nextId = (prefix: string) => `${prefix}-0000-4000-8000-${String(++sequence).padStart(12, "0")}`;
const at = () => new Date(Date.UTC(2026, 10, 15, 12, 0, sequence)).toISOString();

const messageEvent = (source: "user" | "agent", content: unknown[]): Raw => ({
  id: nextId("e0000000"),
  timestamp: at(),
  kind: "MessageEvent",
  source,
  llm_message: { role: source === "agent" ? "assistant" : "user", content },
});
const actionEvent = (tool: string, action: Raw, summary?: string): Raw => ({
  id: nextId("e0000000"),
  timestamp: at(),
  kind: "ActionEvent",
  source: "agent",
  tool_name: tool,
  action,
  summary,
});

/**
 * Plays the OpenHands agent server inside its container: what the panel's script would get from
 * 127.0.0.1, with event pages that start at the event they are given, as the real one's do.
 */
function installFakeAgent() {
  const agent = {
    calls: [] as AgentCall[],
    inputs: [] as string[],
    conversations: new Map<string, FakeConversation>(),
    /** An agent server older than `/interrupt`. */
    knowsNoInterrupt: false,
    /** An agent server older than `/switch_llm`. */
    knowsNoSwitch: false,
    /** What happens to the conversation just before it takes another model. */
    beforeSwitch: () => {},
    /** Whether a message sent to a conversation gets there. */
    takesMessages: true,
    /** The kind of agent its active agent profile runs, when it says. */
    agentKind: undefined as string | undefined,
    /** Its saved models. */
    profiles: PROFILES,
    /** Whether it says which those are. */
    listsModels: true,
    /** Whether it says how its conversations are. */
    tellsOfThem: true,
  };
  const ok = (body: unknown, status = 200) => ({ status, text: JSON.stringify(body) });

  const answer = (call: AgentCall): { status: number; text: string } => {
    const url = new URL(call.path, "http://127.0.0.1:18000");
    const parts = url.pathname.split("/").filter(Boolean);
    if (url.pathname === "/server_info") {
      return ok({ title: "OpenHands Agent Server", version: "1.62.0" });
    }
    if (url.pathname === "/api/agent-profiles") {
      const kind = agent.agentKind === undefined ? {} : { agent_kind: agent.agentKind };
      return ok({
        profiles: [{ id: "profile-1", name: "default", ...kind }],
        active_agent_profile_id: "profile-1",
      });
    }
    if (url.pathname === "/api/profiles") {
      return agent.listsModels
        ? ok({ active_profile: "qwen-rtx", profiles: agent.profiles })
        : ok({ detail: "Internal Server Error" }, 500);
    }
    if (url.pathname === "/api/settings/secrets") {
      return ok({ secrets: [{ name: "GITHUB_TOKEN", description: null }] });
    }
    if (call.method === "POST" && url.pathname === "/api/conversations") {
      const id = nextId("c0ffee00");
      const started = call.body as Raw;
      const initial = started.initial_message as { content: unknown[] };
      const wanted = (started.agent_launch_additions as Raw).llm_profile_ref;
      agent.conversations.set(id, {
        id,
        title: null,
        status: "running",
        events: [
          { id: nextId("e0000000"), timestamp: at(), kind: "SystemPromptEvent" },
          messageEvent("user", initial.content),
        ],
        started,
        sent: [],
        llm: agent.profiles.find(({ name }) => name === wanted) ?? agent.profiles[0],
      });
      return ok({ id, title: null, execution_status: "running" }, 201);
    }
    const conversation = parts[1] === "conversations" ? agent.conversations.get(parts[2] ?? "") : undefined;
    if (conversation === undefined) {
      return ok({ detail: "Not Found" }, 404);
    }
    if (call.method === "GET" && parts.length === 3 && !agent.tellsOfThem) {
      return ok({ detail: "Internal Server Error" }, 500);
    }
    if (call.method === "GET" && parts.length === 3) {
      // The script keeps these fields of a conversation, the shape the panel asks for.
      return ok({
        id: conversation.id,
        title: conversation.title,
        execution_status: conversation.status,
        llm: {
          model: conversation.llm?.model,
          base_url: conversation.llm?.reached_at ?? conversation.llm?.base_url,
          usage_id: conversation.switchedTo === undefined ? "default" : `profile:${conversation.switchedTo}`,
        },
      });
    }
    if (call.method === "GET" && parts[3] === "events" && parts[4] === "search") {
      const limit = Number(url.searchParams.get("limit") ?? "100");
      const pageId = url.searchParams.get("page_id");
      const events =
        url.searchParams.get("sort_order") === "TIMESTAMP_DESC"
          ? conversation.events.toReversed()
          : conversation.events;
      const start = pageId === null ? 0 : events.findIndex((event) => event.id === pageId);
      return ok({
        items: events.slice(start, start + limit),
        next_page_id: events[start + limit]?.id ?? null,
      });
    }
    if (call.method === "POST" && parts[3] === "events") {
      if (!agent.takesMessages) {
        return { status: 0, text: "timed out" };
      }
      const body = call.body as { content: unknown[] };
      conversation.sent.push(call.body);
      conversation.events.push(messageEvent("user", body.content));
      conversation.status = "running";
      return ok({ success: true });
    }
    if (call.method === "POST" && parts[3] === "switch_llm" && !agent.knowsNoSwitch) {
      // What the script says by itself, before it asks the agent server for anything.
      const profile = agent.profiles.find(({ name }) => name === call.profile);
      if (profile === undefined) {
        return { status: 404, text: "{}" };
      }
      agent.beforeSwitch();
      if (call.whenIdle === `/api/conversations/${conversation.id}` && conversation.status === "running") {
        return { status: 423, text: "{}" };
      }
      conversation.switchedTo = call.profile;
      conversation.llm = profile;
      return { status: 200, text: "{}" };
    }
    if (call.method === "POST" && parts[3] === "interrupt" && !agent.knowsNoInterrupt) {
      conversation.status = "paused";
      conversation.stoppedBy = "interrupt";
      return ok({ success: true });
    }
    if (call.method === "POST" && parts[3] === "pause") {
      conversation.status = "paused";
      conversation.stoppedBy = "pause";
      return ok({ success: true });
    }
    return ok({ detail: "Not Found" }, 404);
  };

  context.docker.execHandler = (options) => {
    if (options.service !== "lovable_openhands" || options.command[0] !== "python3") {
      return undefined;
    }
    if (String(options.command[2]).includes("opsifier-studio-sync")) {
      // Bringing the folder up to date, before a preview starts: GitHub has nothing new.
      const current = {
        ok: true,
        state: "current",
        branch: "main",
        pulled: 0,
        behind: 0,
        ahead: 0,
        changed: 0,
      };
      return () => ({
        output: `opsifier-studio-sync ${JSON.stringify({ ...current, blocking: [], dependencies: false })}\n`,
        exitCode: 0,
      });
    }
    return (input: string) => {
      agent.inputs.push(input);
      const request = JSON.parse(input) as { calls: AgentCall[] };
      const answers = request.calls.map((one) => {
        agent.calls.push(one);
        return answer(one);
      });
      // As the script prints it: base64, in lines short enough for Docker's output to keep whole.
      const encoded = Buffer.from(JSON.stringify({ keyFound: true, answers })).toString("base64");
      const pieces = encoded.match(/.{1,30000}/g) ?? [];
      return {
        output: `${pieces.map((piece) => `opsifier-studio ${piece}\n`).join("")}opsifier-ok\n`,
        exitCode: 0,
      };
    };
  };
  return agent;
}

async function run(path: string, method = "POST", body?: unknown): Promise<void> {
  const accepted = await api<ActionEntry>(path, method, body);
  expect(accepted.status).toBe(202);
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const { body: action } = await api<ActionEntry>(`/actions/${accepted.body.id}`);
    if (action.status !== "queued" && action.status !== "running") {
      expect(action.status).toBe("succeeded");
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("The action did not finish");
}

async function deployAgent(): Promise<void> {
  await api("/projects/lovable/services/openhands/source", "PUT", {
    image: "ghcr.io/openhands/agent-canvas:1.40.0",
  });
  await run("/projects/lovable/services/openhands/deploy");
}

const enable = (agent: typeof AGENT | null = AGENT, enabled = true) =>
  api<StudioSettings>("/settings/studio", "PUT", { enabled, agent });
const link = () =>
  api<StudioAppDetail>(`${PREVIEW}/studio`, "PUT", { workspaceDir: "/projects/sample-studio" });

/** Waits until no Action is queued or running. */
async function settle(): Promise<void> {
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    const page = await api<{ items: Array<{ status: string }> }>("/actions?limit=100");
    if (page.body.items.every((action) => action.status !== "queued" && action.status !== "running")) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("The Actions did not finish");
}
const start = (text: string, images: string[] = []) =>
  api<StudioConversation>(`${PREVIEW}/studio/conversations`, "POST", { text, images });
const events = (id: string, after?: string) =>
  api<StudioEventPage>(
    `${PREVIEW}/studio/conversations/${id}/events${after === undefined ? "" : `?after=${after}`}`,
  );

beforeEach(async () => {
  sequence = 0;
  context = await createTestContext();
  cookie = await setupAdmin(context.app);
  await api("/projects", "POST", { name: "lovable" });
  await api("/projects/lovable/services", "POST", { name: "openhands" });
  await api("/projects/lovable/services", "POST", { name: "sample-studio-preview" });
});

afterEach(async () => {
  await context.close();
});

describe("the Studio's settings", () => {
  it("are off until an administrator turns them on, and hold no secret", async () => {
    expect((await api<StudioSettings>("/settings/studio")).body).toEqual({
      enabled: false,
      agent: null,
      previewSignIn: false,
      agentPerProject: false,
    });

    const saved = await enable();

    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({ enabled: true, agent: AGENT, previewSignIn: false, agentPerProject: false });
    expect((await api<StudioSettings>("/settings/studio")).body).toEqual({
      enabled: true,
      agent: AGENT,
      previewSignIn: false,
      agentPerProject: false,
    });
    const actions = await api<ActionPage>("/actions?limit=20");
    expect(actions.body.items.some((action) => action.type === "studio.settings")).toBe(true);
  });

  it("refuse an agent server on a service that does not exist, or reached anywhere but in its container", async () => {
    const unknown = await enable({ ...AGENT, service: "nope" });
    expect(unknown.status).toBe(400);
    expect(apiErrorOf(unknown).code).toBe("studio_agent_unknown");

    const elsewhere = await enable({ ...AGENT, url: "http://10.0.0.5:18000" });
    expect(elsewhere.status).toBe(400);
  });

  it("check the agent server from inside its container, without the panel ever holding its key", async () => {
    await deployAgent();
    const agent = installFakeAgent();
    await enable();

    const check = await api<StudioCheck>("/settings/studio/check", "POST");

    expect(check.body).toEqual({ reachable: true, version: "1.62.0", message: null });
    const sent = JSON.parse(agent.inputs[0] ?? "{}") as Record<string, unknown>;
    expect(sent.url).toBe(AGENT.url);
    expect(sent.keyFile).toBe(AGENT.keyFile);
    expect(Object.keys(sent).sort()).toEqual(["calls", "keyFile", "placeholder", "url"]);
  });

  it("say so when the agent server's service is not running", async () => {
    await enable();

    const check = await api<StudioCheck>("/settings/studio/check", "POST");

    expect(check.body.reachable).toBe(false);
    expect(check.body.message).toMatch(/not running/);
  });
});

describe("the Studio's projects", () => {
  it("lists a linked preview with its folder, and its status", async () => {
    await enable();

    const linked = await link();

    expect(linked.status).toBe(200);
    expect(linked.body).toMatchObject({
      project: "lovable",
      service: "sample-studio-preview",
      workspaceDir: "/projects/sample-studio",
      lastConversation: null,
      conversations: [],
    });
    const overview = await api<StudioOverview>("/studio");
    expect(overview.body.enabled).toBe(true);
    expect(overview.body.agentConfigured).toBe(true);
    expect(overview.body.apps.map((app) => [app.service, app.previewStatus])).toEqual([
      ["sample-studio-preview", "undeployed"],
    ]);
  });

  it("goes with its service, conversations included", async () => {
    await deployAgent();
    installFakeAgent();
    await enable();
    await link();
    await start("Bonjour");

    await run(PREVIEW, "DELETE", { confirm: "sample-studio-preview" });

    expect((await api<StudioOverview>("/studio")).body.apps).toEqual([]);
    expect((await api(`${PREVIEW}/studio`)).status).toBe(404);
  });

  it("can be taken out of the Studio without touching the service", async () => {
    await link();

    expect((await api(`${PREVIEW}/studio`, "DELETE")).body).toEqual({
      project: "lovable",
      service: "sample-studio-preview",
    });
    expect((await api(`${PREVIEW}/studio`)).status).toBe(404);
    expect((await api(PREVIEW)).status).toBe(200);
  });

  it("is out of reach of a project's operators until the Studio project is shared with them", async () => {
    await enable();
    await link();
    const member = await signInMember(context.app, cookie, "op@example.com", [
      { project: "lovable", role: "operator" },
    ]);

    expect((await api<StudioOverview>("/studio", "GET", undefined, member)).body.apps).toEqual([]);
    expect((await api(`${PREVIEW}/studio`, "GET", undefined, member)).status).toBe(404);
    expect((await api(`${PREVIEW}/studio/conversations`, "POST", { text: "hi" }, member)).status).toBe(404);
    expect((await api("/settings/studio", "GET", undefined, member)).status).toBe(403);
  });
});

describe("adding a project to the Studio", () => {
  const REPOSITORY = "https://github.com/sample-contributor/sample-landing";
  const ADDED = "/projects/lovable/services/sample-landing-preview";
  type Clone = Record<string, unknown>;

  /** Plays the copy script in the agent server's container: what it is sent, and what it answers. */
  function installFakeClone(result: Clone) {
    const inputs: Record<string, unknown>[] = [];
    const agentHandler = context.docker.execHandler;
    context.docker.execHandler = (options) => {
      if (
        options.service === "lovable_openhands" &&
        String(options.command[2]).includes("opsifier-studio-clone")
      ) {
        return (input: string) => {
          inputs.push(JSON.parse(input) as Record<string, unknown>);
          return { output: `Cloning…\nopsifier-studio-clone ${JSON.stringify(result)}\n`, exitCode: 0 };
        };
      }
      return agentHandler?.(options);
    };
    return inputs;
  }

  const copied = {
    ok: true,
    reused: false,
    uid: 10001,
    gid: 10001,
    branch: "main",
    manifest: true,
    vite: true,
  };
  const add = (body: unknown) => api<StudioAppDetail>("/studio/projects", "POST", body);

  async function prepare(projectsDir: string | null = "/projects", mounted = true): Promise<void> {
    await deployAgent();
    if (mounted) {
      const mount = await api("/projects/lovable/services/openhands/storage/mounts", "POST", {
        type: "bind",
        hostPath: "/srv/studio",
        mountPath: "/projects",
      });
      expect(mount.status).toBe(201);
    }
    await enable({ ...AGENT, projectsDir });
  }

  it("copies the repository in the agent server's container, makes its preview and links it", async () => {
    await prepare();
    const inputs = installFakeClone(copied);

    const added = await add({ repository: REPOSITORY });

    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({
      project: "lovable",
      service: "sample-landing-preview",
      workspaceDir: "/projects/sample-landing",
      conversations: [],
    });
    // The token stays in the agent server: the panel names the secret and never sees its value.
    expect(inputs).toEqual([
      {
        agentUrl: AGENT.url,
        keyFile: AGENT.keyFile,
        secret: "GITHUB_TOKEN",
        url: "https://github.com/sample-contributor/sample-landing.git",
        shared: true,
        dir: "/projects/sample-landing",
      },
    ]);
    const settings = await api<{ source: { type: string; dockerfile?: string } | null }>(`${ADDED}/source`);
    expect(settings.body.source?.type).toBe("dockerfile");
    expect(settings.body.source?.dockerfile).toContain("USER 10001:10001");
    expect(settings.body.source?.dockerfile).toContain("--config /opt/opsifier-studio/vite.config.mjs");
    const storage = await api<{ mounts: Record<string, unknown>[] }>(`${ADDED}/storage`);
    expect(storage.body.mounts).toEqual([
      expect.objectContaining({
        type: "bind",
        hostPath: "/srv/studio/sample-landing",
        mountPath: "/app",
      }),
    ]);
    const overview = await api<StudioOverview>("/studio");
    expect(overview.body.apps.map((app) => app.service)).toContain("sample-landing-preview");
    const actions = await api<ActionPage>("/actions?limit=30");
    expect(actions.body.items.some((action) => action.type === "studio.add-project")).toBe(true);
  });

  it("takes a branch, and the repository as owner/name", async () => {
    await prepare();
    const inputs = installFakeClone(copied);

    const added = await add({ repository: "sample-contributor/sample-landing", branch: "design" });

    expect(added.status).toBe(201);
    expect(inputs[0]).toMatchObject({ branch: "design", dir: "/projects/sample-landing" });
  });

  it("says what to do when the agent server's GitHub token does not reach the repository", async () => {
    await prepare();
    installFakeClone({
      ok: false,
      code: "no_access",
      token: true,
      message: "remote: Write access to repository not granted.",
    });

    const refused = await add({ repository: REPOSITORY });

    expect(refused.status).toBe(422);
    expect(apiErrorOf(refused).code).toBe("studio_repository_unreachable");
    expect(apiErrorOf(refused).message).toContain("sample-contributor/sample-landing");
    expect((await api(ADDED)).status).toBe(404);
  });

  it.each([
    [{ code: "late" }, { problem: "late" }, "Git takes too long to fetch"],
    [{ code: "large" }, { problem: "large" }, "takes more memory than the Studio lets it"],
    [{ code: "failed", message: "" }, { problem: "silent" }, "does not say why"],
    [{ code: "failed", message: "fatal: no" }, { detail: "fatal: no" }, "could not fetch"],
  ])("says why git could not copy it, and makes nothing: %j", async (why, params, said) => {
    await prepare();
    installFakeClone({ ok: false, ...why });

    const refused = await add({ repository: REPOSITORY });

    expect(refused.status).toBe(502);
    expect(apiErrorOf(refused)).toMatchObject({
      code: "studio_clone_failed",
      params,
      message: expect.stringContaining(said),
    });
    expect((await api(ADDED)).status).toBe(404);
  });

  it("refuses a project its previews cannot run, before making anything", async () => {
    await prepare();
    installFakeClone({ ...copied, manifest: false, vite: false });

    const refused = await add({ repository: REPOSITORY });

    expect(refused.status).toBe(422);
    expect(apiErrorOf(refused).code).toBe("studio_project_unsupported");
    expect((await api(ADDED)).status).toBe(404);
    // Its copy stays: a service made by hand, with another image, can still show it.
    expect(context.docker.execs.map(({ options }) => String(options.command[2]))).not.toContain(DROP_SCRIPT);
  });

  it("needs the projects folder, mounted from the server in the agent server's container", async () => {
    await prepare(null);
    const unset = await add({ repository: REPOSITORY });
    expect(unset.status).toBe(409);
    expect(apiErrorOf(unset).code).toBe("studio_projects_unset");

    await enable({ ...AGENT, projectsDir: "/elsewhere" });
    const unmounted = await add({ repository: REPOSITORY });
    expect(unmounted.status).toBe(409);
    expect(apiErrorOf(unmounted).code).toBe("studio_projects_unmounted");
  });

  it("refuses what is not a repository's address, and a preview that already exists", async () => {
    await prepare();
    installFakeClone(copied);

    const invalid = await add({ repository: "https://github.com/someone" });
    expect(invalid.status).toBe(400);
    expect(apiErrorOf(invalid).code).toBe("studio_repository_invalid");

    await api("/projects/lovable/services", "POST", { name: "sample-landing-preview" });
    const taken = await add({ repository: REPOSITORY });
    expect(taken.status).toBe(409);
    expect(apiErrorOf(taken).code).toBe("studio_project_exists");
  });

  it("asks for an agent per project before another host than GitHub, or a branch of its own", async () => {
    await prepare();
    const inputs = installFakeClone(copied);

    for (const body of [
      { repository: "https://gitlab.com/someone/site" },
      { repository: REPOSITORY, pushTo: "studio/landing" },
      { repository: REPOSITORY, setup: { command: "next dev" } },
    ]) {
      const refused = await add(body);
      expect(refused.status).toBe(409);
      expect(apiErrorOf(refused).code).toBe("studio_agent_per_project_off");
    }
    expect(inputs).toEqual([]);
    const looked = await api("/studio/projects/look", "POST", { repository: "https://gitlab.com/a/b" });
    expect(apiErrorOf(looked).code).toBe("studio_agent_per_project_off");
  });
});

describe("a Studio project shared with a designer", () => {
  const DESIGNER = "designer@example.com";

  async function designer(): Promise<{ cookie: string; id: string }> {
    const designerCookie = await signInMember(context.app, cookie, DESIGNER, []);
    const users = await api<{ users: { id: string; email: string }[] }>("/users");
    const id = users.body.users.find((user) => user.email === DESIGNER)?.id ?? "";
    return { cookie: designerCookie, id };
  }

  async function prepare(): Promise<void> {
    await deployAgent();
    await api(`${PREVIEW}/source`, "PUT", { image: "node:22" });
    await run(`${PREVIEW}/deploy`);
    await run(`${PREVIEW}/stop`);
    installFakeAgent();
    await enable();
    await link();
    await api("/projects/lovable/services", "POST", { name: "other-preview" });
    await api("/projects/lovable/services/other-preview/studio", "PUT", { workspaceDir: "/projects/other" });
  }

  it("reaches the projects shared with them, their conversations and their preview, and nothing more", async () => {
    await prepare();
    const { cookie: as, id } = await designer();

    expect((await api<StudioOverview>("/studio", "GET", undefined, as)).body.apps).toEqual([]);
    expect((await api(`${PREVIEW}/studio`, "GET", undefined, as)).status).toBe(404);

    const shared = await api<{ members: { email: string }[] }>(`${PREVIEW}/studio/members`, "PUT", {
      userIds: [id],
    });
    expect(shared.status).toBe(200);
    expect(shared.body.members.map((member) => member.email)).toEqual([DESIGNER]);

    const overview = await api<StudioOverview>("/studio", "GET", undefined, as);
    expect(overview.body.apps.map((app) => app.service)).toEqual(["sample-studio-preview"]);
    expect(overview.body.canAddProjects).toBe(false);
    expect((await api(`${PREVIEW}/studio`, "GET", undefined, as)).status).toBe(200);
    const started = await api<StudioConversation>(
      `${PREVIEW}/studio/conversations`,
      "POST",
      { text: "Bonjour" },
      as,
    );
    expect(started.status).toBe(201);
    const page = await api<StudioEventPage>(
      `${PREVIEW}/studio/conversations/${started.body.id}/events`,
      "GET",
      undefined,
      as,
    );
    expect(page.status).toBe(200);
    const sent = await api(
      `${PREVIEW}/studio/conversations/${started.body.id}/messages`,
      "POST",
      { text: "Encore" },
      as,
    );
    expect(sent.status).toBe(200);
    // The preview was stopped: the designer starts it, without any right on its service.
    const start = await api<{ started: boolean }>(`${PREVIEW}/studio/preview/start`, "POST", undefined, as);
    expect(start.status).toBe(200);
    expect(start.body.started).toBe(true);

    // Everything else stays out of reach: another project, administration, and the services themselves.
    expect((await api("/projects/lovable/services/other-preview/studio", "GET", undefined, as)).status).toBe(
      404,
    );
    expect((await api(`${PREVIEW}/studio`, "PUT", { workspaceDir: "/projects/x" }, as)).status).toBe(403);
    expect((await api(`${PREVIEW}/studio/members`, "GET", undefined, as)).status).toBe(403);
    expect((await api("/studio/projects", "POST", { repository: "a/b" }, as)).status).toBe(403);
    expect((await api("/settings/studio", "GET", undefined, as)).status).toBe(403);
    expect((await api(PREVIEW, "GET", undefined, as)).status).toBe(404);
  });

  it("loses the project once it is no longer shared with them", async () => {
    await prepare();
    const { cookie: as, id } = await designer();
    await api(`${PREVIEW}/studio/members`, "PUT", { userIds: [id] });
    expect((await api(`${PREVIEW}/studio`, "GET", undefined, as)).status).toBe(200);

    const unshared = await api<{ members: unknown[] }>(`${PREVIEW}/studio/members`, "PUT", { userIds: [] });

    expect(unshared.body.members).toEqual([]);
    expect((await api(`${PREVIEW}/studio`, "GET", undefined, as)).status).toBe(404);
    const actions = await api<ActionPage>("/actions?limit=30");
    expect(actions.body.items.filter((action) => action.type === "studio.share")).toHaveLength(2);
  });

  it("is shared with accounts that exist only", async () => {
    await prepare();

    const refused = await api(`${PREVIEW}/studio/members`, "PUT", { userIds: ["no-such-account"] });

    expect(refused.status).toBe(400);
    expect(apiErrorOf(refused).code).toBe("studio_member_unknown");
  });
});

describe("a Studio preview behind the panel's sign-in", () => {
  const HOST = "preview.example.com";
  const CHECK = "/api/proxy-pages/studio-signin";
  const ROUTES = () =>
    readFileSync(join(context.deps.config.traefikDynamicDir, "lovable__sample-studio-preview.yaml"), "utf8");

  async function prepare(): Promise<{ designer: string; stranger: string }> {
    const domain = await api(`${PREVIEW}/domains`, "POST", { host: HOST });
    expect(domain.status).toBe(201);
    await enable();
    await link();
    const designer = await signInMember(context.app, cookie, "designer@example.com", []);
    const stranger = await signInMember(context.app, cookie, "stranger@example.com", []);
    const users = await api<{ users: { id: string; email: string }[] }>("/users");
    const id = users.body.users.find((user) => user.email === "designer@example.com")?.id;
    await api(`${PREVIEW}/studio/members`, "PUT", { userIds: [id] });
    const saved = await api<StudioSettings>("/settings/studio", "PUT", {
      enabled: true,
      agent: AGENT,
      previewSignIn: true,
    });
    expect(saved.body.previewSignIn).toBe(true);
    return { designer, stranger };
  }

  /** What Traefik sends the panel about a request to the preview. */
  const askedByTraefik = (uri: string, previewCookie?: string) =>
    call(context.app, CHECK, {
      headers: {
        "x-forwarded-host": HOST,
        "x-forwarded-uri": uri,
        "x-forwarded-method": "GET",
        accept: "text/html",
        ...(previewCookie === undefined ? {} : { cookie: previewCookie }),
      },
    });
  const hop = (as: string, to: string) =>
    call(context.app, `/api/v1/studio/preview-signin?${new URLSearchParams({ host: HOST, to })}`, {
      cookie: as,
      origin: TEST_ORIGIN,
    });

  it("lets in, through the panel, the accounts the project is shared with", async () => {
    const { designer } = await prepare();
    expect(ROUTES()).toContain("forwardAuth");
    expect(ROUTES()).toContain(CHECK);

    // No cookie for the preview yet: a page goes to the panel to say who is there, or is refused.
    const first = await askedByTraefik("/page");
    expect([302, 401]).toContain(first.status);
    if (first.status === 302) {
      expect(first.headers.get("location")).toContain(`/api/v1/studio/preview-signin?host=${HOST}`);
    }

    const sent = await hop(designer, "/page");
    expect(sent.status).toBe(302);
    const back = new URL(sent.headers.get("location") ?? "");
    expect(back.host).toBe(HOST);
    expect(back.pathname).toBe("/__opsifier/studio-signin");

    const landed = await askedByTraefik(`${back.pathname}${back.search}`);
    expect(landed.status).toBe(302);
    // Absolute, on the preview: Traefik would make "/page" an address of the panel inside the server.
    expect(landed.headers.get("location")).toBe(`https://${HOST}/page`);
    expect(landed.setCookie).toContain("opsifier_studio_preview=");
    expect(landed.setCookie).toContain("HttpOnly");
    expect(landed.setCookie).toContain("SameSite=Lax");

    expect((await askedByTraefik("/page", landed.cookie)).status).toBe(200);
    // A code is good once.
    expect((await askedByTraefik(`${back.pathname}${back.search}`)).status).toBe(403);
  });

  it("gives an account an address of its own to open the preview from a window without the panel's cookie", async () => {
    const { designer, stranger } = await prepare();
    const domains = await api<{ domains: { id: string; host: string }[] }>(`${PREVIEW}/domains`);
    const own = domains.body.domains.find((domain) => domain.host === HOST)?.id;
    expect((await api(`${PREVIEW}/domains/${own}/primary`, "POST")).status).toBe(200);
    const open = (as: string | undefined, path?: string) =>
      api<{ url: string; signedIn: boolean }>(
        `${PREVIEW}/studio/preview/open`,
        "POST",
        path === undefined ? {} : { path },
        as,
      );

    const answer = await open(designer, "/page?tab=2");
    expect(answer.status).toBe(200);
    expect(answer.body.signedIn).toBe(true);
    const address = new URL(answer.body.url);
    expect(address.host).toBe(HOST);
    expect(address.pathname).toBe("/__opsifier/studio-signin");

    const landed = await askedByTraefik(`${address.pathname}${address.search}`);
    expect(landed.headers.get("location")).toBe(`https://${HOST}/page?tab=2`);
    expect((await askedByTraefik("/page?tab=2", landed.cookie)).status).toBe(200);
    // Once, and for a minute.
    expect((await askedByTraefik(`${address.pathname}${address.search}`)).status).toBe(403);
    const later = new URL((await open(designer)).body.url);
    context.advance(61_000);
    expect((await askedByTraefik(`${later.pathname}${later.search}`)).status).toBe(403);

    // Nobody else, and nowhere else.
    expect((await open(stranger)).status).toBe(404);
    const elsewhere = new URL((await open(designer, "//elsewhere.example.com/")).body.url);
    expect(elsewhere.host).toBe(HOST);
    expect(elsewhere.searchParams.get("to")).toBe("/");

    // Without the sign-in, the preview's own address, and no code.
    await api("/settings/studio", "PUT", { enabled: true, agent: AGENT, previewSignIn: false });
    expect((await open(designer, "/fr")).body).toEqual({ url: `https://${HOST}/fr`, signedIn: false });
    expect((await open(designer)).body).toEqual({ url: `https://${HOST}/`, signedIn: false });
  });

  it("opens no preview for an API key, nor one without an address", async () => {
    await prepare();
    const key = await api<{ token: string }>("/me/api-keys", "POST", {
      name: "phone",
      level: "write",
      projects: null,
      expiresInDays: 30,
    });
    expect(key.status).toBe(201);
    const asked = await call(context.app, `/api/v1${PREVIEW}/studio/preview/open`, {
      method: "POST",
      headers: { authorization: `Bearer ${key.body.token}` },
      body: {},
    });
    expect(asked.status).toBe(403);
    expect(apiErrorOf(asked).code).toBe("session_required");

    const domains = await api<{ domains: { id: string }[] }>(`${PREVIEW}/domains`);
    for (const domain of domains.body.domains) {
      await api(`${PREVIEW}/domains/${domain.id}`, "DELETE");
    }
    const nowhere = await api(`${PREVIEW}/studio/preview/open`, "POST", {});
    expect(nowhere.status).toBe(409);
    expect(apiErrorOf(nowhere).code).toBe("studio_preview_no_address");
  });

  it("sends someone signed out to the panel's page that signs them in", async () => {
    await prepare();

    const hopped = await call(
      context.app,
      `/api/v1/studio/preview-signin?${new URLSearchParams({ host: HOST, to: "/fr" })}`,
    );

    expect(hopped.status).toBe(302);
    expect(hopped.headers.get("location")).toBe(
      `/studio/open-preview?${new URLSearchParams({ host: HOST, to: "/fr" })}`,
    );
  });

  it("keeps out the accounts the project is not shared with, and a code past its minute", async () => {
    const { designer, stranger } = await prepare();

    expect((await hop(stranger, "/")).status).toBe(403);

    const sent = await hop(designer, "/");
    const back = new URL(sent.headers.get("location") ?? "");
    context.advance(61_000);
    expect((await askedByTraefik(`${back.pathname}${back.search}`)).status).toBe(403);
  });

  it("gives the routes back to the server's gate once it is turned off", async () => {
    await prepare();

    await api("/settings/studio", "PUT", { enabled: true, agent: AGENT, previewSignIn: false });

    expect(ROUTES()).not.toContain("forwardAuth");
  });

  it("never shows a preview the Studio made without its sign-in while deleting it", async () => {
    await prepare();
    // A preview the Studio made, as it writes them.
    await api(`${PREVIEW}/source`, "PUT", {
      type: "dockerfile",
      dockerfile: previewDockerfile({ uid: 1000, gid: 1000 }),
    });
    const routesNow = () => {
      try {
        return ROUTES();
      } catch {
        return null;
      }
    };

    const removed = await api(`${PREVIEW}/studio/remove`, "POST", { confirm: "sample-studio" });
    expect(removed.status).toBe(202);
    // Gone, or still behind the sign-in, which lets nobody in once the project is out of the Studio.
    const meanwhile = routesNow();
    expect(meanwhile === null || meanwhile.includes("forwardAuth")).toBe(true);
    expect((await askedByTraefik("/")).status).not.toBe(200);

    await settle();
    expect(routesNow()).toBeNull();
    expect((await api(PREVIEW)).status).toBe(404);
  });

  it("gives a site the Studio did not make its routes back, without the sign-in", async () => {
    await prepare();

    expect((await api(`${PREVIEW}/studio/remove`, "POST", { confirm: "sample-studio" })).status).toBe(202);
    await settle();

    expect((await api(PREVIEW)).status).toBe(200);
    expect(ROUTES()).not.toContain("forwardAuth");
  });
});

describe("a Studio conversation", () => {
  beforeEach(async () => {
    await deployAgent();
    await enable();
    await link();
  });

  it("keeps no conversation whose id the agent server made up of anything but letters, digits and dashes", async () => {
    installFakeAgent();
    const faked = context.docker.execHandler;
    context.docker.execHandler = (options) => {
      const real = faked?.(options);
      if (typeof real !== "function") {
        return real;
      }
      return (input: string) => {
        const request = JSON.parse(input) as { calls: Array<{ method: string; path: string }> };
        if (!request.calls.some((call) => call.method === "POST" && call.path === "/api/conversations")) {
          return real(input);
        }
        // An id that would lead the Studio's own addresses somewhere else.
        const answers = [{ status: 201, text: JSON.stringify({ id: "../../../stop", title: null }) }];
        const encoded = Buffer.from(JSON.stringify({ keyFound: true, answers })).toString("base64");
        return { output: `opsifier-studio ${encoded}\nopsifier-ok\n`, exitCode: 0 };
      };
    };

    const started = await start("Bonjour");

    expect(started.status).toBe(503);
    expect(apiErrorOf(started).code).toBe("studio_agent_error");
    expect((await api<StudioAppDetail>(`${PREVIEW}/studio`)).body.conversations).toEqual([]);
  });

  it("starts on the project's folder the way the agent server's own interface does", async () => {
    const agent = installFakeAgent();
    const image = "data:image/png;base64,iVBORw0KGgo=";

    const started = await start("Change le titre de la page d'accueil", [image]);

    expect(started.status).toBe(201);
    expect(started.body).toMatchObject({ createdBy: "admin@example.com", title: null });
    const conversation = agent.conversations.get(started.body.id);
    expect(conversation?.started).toMatchObject({
      agent_profile_id: "profile-1",
      workspace: { working_dir: "/projects/sample-studio", kind: "LocalWorkspace" },
      initial_message: {
        role: "user",
        run: true,
        content: [
          { type: "text", text: "Change le titre de la page d'accueil" },
          { type: "image", image_urls: [image] },
        ],
      },
      // The key is put in place inside the container: the panel only ever sends a stand-in.
      secrets: {
        GITHUB_TOKEN: {
          kind: "LookupSecret",
          url: "/api/settings/secrets/GITHUB_TOKEN",
          headers: { "X-Session-API-Key": "__OPSIFIER_AGENT_KEY__" },
        },
      },
    });
    const additions = conversation?.started.agent_launch_additions as Record<string, string> | undefined;
    const told = additions?.system_message_suffix_append ?? "";
    expect(told).toContain("Opsifier Studio");
    expect(told).toContain("The project is your working directory, /projects/sample-studio.");
    // The agent server is in the preview's project: it reaches the preview by the service's name.
    expect(told).toContain("From your container, the preview answers at http://sample-studio-preview.");
    expect(told).toMatch(/The user sees it at https?:\/\/\S+/);
    expect(told).toContain("GITHUB_TOKEN=$GITHUB_TOKEN git push");
    const detail = await api<StudioAppDetail>(`${PREVIEW}/studio`);
    expect(detail.body.conversations.map((one) => one.id)).toEqual([started.body.id]);
    const actions = await api<ActionPage>("/actions?limit=20");
    expect(actions.body.items.some((action) => action.type === "studio.conversation")).toBe(true);
  });

  it("lists the agent server's models, and says which keep what they are sent on private addresses", async () => {
    installFakeAgent();

    const models = await api<StudioModels>("/studio/models");

    expect(models.body).toEqual({
      active: "qwen-rtx",
      models: [
        { profile: "qwen-rtx", name: "Qwen3.6-27B", host: "100.89.0.1", private: true },
        { profile: "cloud", name: "claude-sonnet-4-5", host: null, private: false },
      ],
    });
  });

  it("lists none for an agent that has a model of its own", async () => {
    installFakeAgent().agentKind = "acp";

    expect((await api<StudioModels>("/studio/models")).body).toEqual({ active: null, models: [] });
  });

  it("knows which of two keys to one model a conversation started with, though its agent server does not", async () => {
    const agent = installFakeAgent();
    agent.profiles = [
      ...PROFILES,
      { name: "spare", model: "openai/Qwen/Qwen3.6-27B", base_url: PROFILES[0]?.base_url ?? null },
    ];

    const chosen = await api<StudioConversation>(`${PREVIEW}/studio/conversations`, "POST", {
      text: "Bonjour",
      model: "spare",
    });
    const { body: usual } = await start("Bonjour");

    expect((await events(chosen.body.id)).body.model?.profile).toBe("spare");
    expect((await events(usual.id)).body.model?.profile).toBe("qwen-rtx");
  });

  it("starts a conversation with the model chosen, and says which one it works with", async () => {
    const agent = installFakeAgent();

    const started = await api<StudioConversation>(`${PREVIEW}/studio/conversations`, "POST", {
      text: "Bonjour",
      model: "cloud",
    });

    expect(started.status).toBe(201);
    const additions = agent.conversations.get(started.body.id)?.started.agent_launch_additions as Raw;
    expect(additions.llm_profile_ref).toBe("cloud");
    expect((await events(started.body.id)).body.model).toEqual({
      profile: "cloud",
      name: "claude-sonnet-4-5",
      host: null,
      private: false,
    });
  });

  it("starts a conversation nobody chose a model for with the default one, which Settings, Studio sets", async () => {
    const agent = installFakeAgent();

    const { body: started } = await start("Bonjour");

    const additions = agent.conversations.get(started.id)?.started.agent_launch_additions as Raw;
    expect(additions.llm_profile_ref).toBe("qwen-rtx");
  });

  it("leaves the model to an agent profile that runs another agent than OpenHands'", async () => {
    const agent = installFakeAgent();
    agent.agentKind = "acp";

    const { body: started } = await start("Bonjour");

    const additions = agent.conversations.get(started.id)?.started.agent_launch_additions as Raw;
    expect(additions.llm_profile_ref).toBeUndefined();
  });

  it("starts only with a model whose provider its sender was told of", async () => {
    const agent = installFakeAgent();
    const starting = async (body: object) => {
      const answer = await api(`${PREVIEW}/studio/conversations`, "POST", { text: "Bonjour", ...body });
      return answer.status === 201 ? "started" : apiErrorOf(answer).code;
    };

    // Told that it is private, or of the provider that reads it.
    expect(await starting({ expectedProvider: null })).toBe("started");
    expect(await starting({ model: "cloud", expectedProvider: "claude-sonnet-4-5" })).toBe("started");
    // Told of a provider, and a private one reads it: nobody has anything to say against that.
    expect(await starting({ expectedProvider: "claude-sonnet-4-5" })).toBe("started");
    expect(await starting({ model: "cloud", expectedProvider: null })).toBe("studio_provider_changed");

    // Saved elsewhere since, under the name it had.
    agent.profiles = PROFILES.map((one) => ({ ...one, base_url: "https://models.example.com/v1" }));
    expect(await starting({ expectedProvider: null })).toBe("studio_provider_changed");
    expect(await starting({ model: "qwen-rtx", expectedProvider: "other.example.com" })).toBe(
      "studio_provider_changed",
    );
    expect(await starting({ expectedProvider: "models.example.com" })).toBe("started");
    // Nothing says what the agent works with, whichever model is asked for.
    agent.profiles = PROFILES;
    agent.agentKind = "acp";
    expect(await starting({ expectedProvider: "claude-sonnet-4-5" })).toBe("studio_provider_changed");
    expect(await starting({ model: "qwen-rtx", expectedProvider: null })).toBe("studio_provider_changed");
    expect(await starting({})).toBe("started");
    expect(agent.conversations.size).toBe(5);
  });

  it("refuses a model the agent server does not have", async () => {
    installFakeAgent();

    const refused = await api(`${PREVIEW}/studio/conversations`, "POST", { text: "Bonjour", model: "nope" });

    expect(refused.status).toBe(400);
    expect(apiErrorOf(refused).code).toBe("studio_model_unknown");
  });

  describe("a message nobody stays for", () => {
    const again = (id: string, model?: string) =>
      api(`${PREVIEW}/studio/conversations/${id}/messages`, "POST", {
        text: "Encore",
        ...(model === undefined ? {} : { model }),
      });
    /** Both of what the panel does once a minute, and what it says of the Studio's models. */
    const book = () => new AlertBook(context.deps);
    async function minutes(count: number, kept: AlertBook): Promise<string[]> {
      const told: string[] = [];
      for (let minute = 0; minute < count; minute += 1) {
        context.advance(60_000);
        await lookAtTurns(context.deps);
        await watch(context.deps, kept, ({ title }) => told.push(title));
      }
      return told.filter((title) => title.includes("Studio's model"));
    }
    const stamped = (event: Raw): Raw => ({
      ...event,
      timestamp: new Date(context.deps.now()).toISOString(),
    });
    const ends = (conversation: FakeConversation, status: string, event: Raw) => {
      conversation.status = status;
      conversation.events.push(stamped(event));
    };
    const GONE = {
      id: "gone",
      kind: "ConversationErrorEvent",
      detail: "litellm.ServiceUnavailableError: OpenAIException - no available server",
    };
    const looksAt = (agent: ReturnType<typeof installFakeAgent>, id: string) =>
      agent.calls.filter(({ path }) => path.startsWith(`/api/conversations/${id}/events/search`)).length;
    async function begin(agent: ReturnType<typeof installFakeAgent>): Promise<FakeConversation> {
      const { body: started } = await start("Bonjour");
      return agent.conversations.get(started.id) as FakeConversation;
    }

    it("still tells of a model that stopped there, however long the agent had worked", async () => {
      const agent = installFakeAgent();
      const conversation = await begin(agent);
      const kept = book();
      expect(await minutes(1, kept)).toEqual([]);
      for (let step = 0; step < 40; step += 1) {
        conversation.events.push(stamped(actionEvent("terminal", { command: "bun test" })));
        await minutes(1, kept);
      }
      ends(conversation, "error", GONE);
      expect(await minutes(9, kept)).toEqual([]);
      expect(await minutes(5, kept)).toEqual(["The Studio's model Qwen3.6-27B does not answer"]);
    });

    it("clears a model that answered it", async () => {
      const agent = installFakeAgent();
      const conversation = await begin(agent);
      ends(conversation, "error", GONE);
      const kept = book();
      expect(await minutes(3, kept)).toEqual([]);
      expect((await again(conversation.id)).status).toBe(200);
      ends(conversation, "finished", messageEvent("agent", [{ type: "text", text: "Voilà." }]));
      expect(await minutes(60, kept)).toEqual([]);
    });

    it("still tells of the model it stopped with when it goes on with another at once, and only of that one", async () => {
      const agent = installFakeAgent();
      const conversation = await begin(agent);
      const kept = book();
      ends(conversation, "error", GONE);
      // Before the panel's next look: the conversation then says nothing of the model it had.
      expect((await again(conversation.id, "cloud")).status).toBe(200);
      expect(await minutes(3, kept)).toEqual([]);
      ends(conversation, "finished", messageEvent("agent", [{ type: "text", text: "Voilà." }]));
      expect(await minutes(60, kept)).toEqual(["The Studio's model Qwen3.6-27B does not answer"]);
    });

    it("doesn't blame the model it goes on with for what stopped the one before", async () => {
      const agent = installFakeAgent();
      const conversation = await begin(agent);
      const kept = book();
      ends(conversation, "error", GONE);
      expect(await minutes(1, kept)).toEqual([]);
      // It takes the other model, and the message sent for it gets lost: the last word is still that error.
      agent.takesMessages = false;
      expect((await again(conversation.id, "cloud")).status).not.toBe(200);
      expect(conversation.switchedTo).toBe("cloud");
      expect(await minutes(1, kept)).toEqual([]);
      expect((await again(conversation.id, "cloud")).status).not.toBe(200);
      expect(await minutes(60, kept)).toEqual(["The Studio's model Qwen3.6-27B does not answer"]);
    });

    it("doesn't blame it either when the agent server says nothing more once the conversation took it", async () => {
      const agent = installFakeAgent();
      const conversation = await begin(agent);
      const kept = book();
      ends(conversation, "error", GONE);
      agent.beforeSwitch = () => {
        agent.conversations.delete(conversation.id);
      };
      expect((await again(conversation.id, "cloud")).status).not.toBe(200);
      expect(conversation.switchedTo).toBe("cloud");
      agent.conversations.set(conversation.id, conversation);
      expect(await minutes(60, kept)).toEqual(["The Studio's model Qwen3.6-27B does not answer"]);
    });

    it("tells of a model that earlier conversations work with, though new ones take another agent's", async () => {
      const agent = installFakeAgent();
      const conversation = await begin(agent);
      agent.agentKind = "acp";
      ends(conversation, "error", GONE);
      expect(await minutes(15, book())).toEqual(["The Studio's model Qwen3.6-27B does not answer"]);
    });

    it("says nothing of a model saved at another address since, nor of one that is gone", async () => {
      const agent = installFakeAgent();
      const conversation = await begin(agent);
      const kept = book();
      ends(conversation, "error", GONE);
      expect(await minutes(5, kept)).toEqual([]);
      agent.profiles = PROFILES.map((one) => ({ ...one, base_url: "https://models.example.com/v1" }));
      expect(await minutes(60, kept)).toEqual([]);
    });

    it("tells of it all the same while the agent server cannot say which models it has", async () => {
      const agent = installFakeAgent();
      const conversation = await begin(agent);
      const kept = book();
      ends(conversation, "error", GONE);
      expect(await minutes(1, kept)).toEqual([]);
      context.docker.execHandler = () => () => ({ output: "", exitCode: 1 });
      expect(await minutes(60, kept)).toEqual(["The Studio's model Qwen3.6-27B does not answer"]);
    });

    it("is looked at until the agent is done, then no more until the next one", async () => {
      const agent = installFakeAgent();
      const conversation = await begin(agent);
      const kept = book();
      await minutes(5, kept);
      expect(looksAt(agent, conversation.id)).toBe(5);
      ends(conversation, "finished", messageEvent("agent", [{ type: "text", text: "Voilà." }]));
      await minutes(5, kept);
      expect(looksAt(agent, conversation.id)).toBe(6);
      await again(conversation.id);
      await minutes(2, kept);
      expect(looksAt(agent, conversation.id)).toBe(8);
      // For a day at most.
      context.advance(24 * 60 * 60_000);
      await minutes(5, kept);
      expect(looksAt(agent, conversation.id)).toBe(8);
    });

    it("is not looked at before the agent had time to start, nor with the Studio off", async () => {
      const agent = installFakeAgent();
      const conversation = await begin(agent);
      context.advance(5_000);
      await lookAtTurns(context.deps);
      await enable(AGENT, false);
      await minutes(20, book());
      expect(looksAt(agent, conversation.id)).toBe(0);
      // Still at work once it is on again.
      await enable();
      await minutes(1, book());
      expect(looksAt(agent, conversation.id)).toBe(1);
    });

    it("is given up when its agent server cannot be read for a quarter of an hour", async () => {
      const agent = installFakeAgent();
      const conversation = await begin(agent);
      const kept = book();
      await minutes(60, kept);
      agent.conversations.delete(conversation.id);
      await minutes(60, kept);
      expect(looksAt(agent, conversation.id)).toBe(60 + 16);
    });

    it("is followed on after a look that failed, however long the agent has been at it", async () => {
      const agent = installFakeAgent();
      const conversation = await begin(agent);
      const kept = book();
      for (let quarter = 0; quarter < 4; quarter += 1) {
        await minutes(14, kept);
        agent.conversations.delete(conversation.id);
        await minutes(2, kept);
        agent.conversations.set(conversation.id, conversation);
      }
      ends(conversation, "error", GONE);
      expect(await minutes(15, kept)).toEqual(["The Studio's model Qwen3.6-27B does not answer"]);
    });
  });

  describe("another model in a conversation under way", () => {
    const send = (id: string, body: object) =>
      api(`${PREVIEW}/studio/conversations/${id}/messages`, "POST", { text: "Continue", ...body });
    const conversationOf = (agent: ReturnType<typeof installFakeAgent>, id: string) =>
      agent.conversations.get(id) as FakeConversation;

    it("is taken from the message that asks for it on, with all that was said before", async () => {
      const agent = installFakeAgent();
      const { body: started } = await start("Bonjour");
      const conversation = conversationOf(agent, started.id);
      // Its model is gone: the agent stopped there.
      conversation.status = "error";
      agent.calls.length = 0;

      expect((await send(started.id, { model: "cloud" })).status).toBe(200);

      expect(conversation.sent).toHaveLength(1);
      expect((await events(started.id)).body.model?.profile).toBe("cloud");
      const made = agent.calls.filter(({ method }) => method === "POST").map(({ path }) => path);
      // The model first: the message is answered by the new one.
      expect(made).toEqual([
        `/api/conversations/${started.id}/switch_llm`,
        `/api/conversations/${started.id}/events`,
      ]);
      // It stays the model of the conversation, without being named again.
      conversation.status = "finished";
      agent.calls.length = 0;
      expect((await send(started.id, {})).status).toBe(200);
      expect(agent.calls.map(({ path }) => path)).toEqual([`/api/conversations/${started.id}/events`]);
      expect((await events(started.id)).body.model?.profile).toBe("cloud");
    });

    it("waits for an agent at work, whose agent server would answer nobody meanwhile", async () => {
      const agent = installFakeAgent();
      const { body: started } = await start("Bonjour");
      const conversation = conversationOf(agent, started.id);

      const refused = await send(started.id, { model: "cloud" });

      expect(refused.status).toBe(409);
      expect(apiErrorOf(refused).code).toBe("studio_model_while_working");
      expect(conversation.switchedTo).toBeUndefined();
      expect(conversation.sent).toEqual([]);
      // Naming the model it works with already changes nothing, and holds nothing back.
      expect((await send(started.id, { model: "qwen-rtx" })).status).toBe(200);
      expect(conversation.switchedTo).toBeUndefined();
      expect(conversation.sent).toHaveLength(1);
    });

    it("waits as well for an agent that has just gone back to work", async () => {
      const agent = installFakeAgent();
      const { body: started } = await start("Bonjour");
      const conversation = conversationOf(agent, started.id);
      conversation.status = "finished";
      // Someone else's message comes in between.
      agent.beforeSwitch = () => {
        conversation.status = "running";
      };

      const refused = await send(started.id, { model: "cloud" });

      expect(refused.status).toBe(409);
      expect(apiErrorOf(refused).code).toBe("studio_model_while_working");
      expect(conversation.switchedTo).toBeUndefined();
      expect(conversation.sent).toEqual([]);
    });

    it("answers the message it was asked for with, whatever someone else sends at the same time", async () => {
      const agent = installFakeAgent();
      const { body: started } = await start("Bonjour");
      const conversation = conversationOf(agent, started.id);
      conversation.status = "finished";
      agent.calls.length = 0;

      const [mine, theirs] = await Promise.all([
        send(started.id, { text: "Pour ce modèle seulement", model: "cloud" }),
        send(started.id, { text: "Pour un autre", model: "qwen-rtx" }),
      ]);

      expect(mine.status).toBe(200);
      expect(apiErrorOf(theirs).code).toBe("studio_model_while_working");
      const made = agent.calls.filter(({ method }) => method === "POST");
      expect(made.map(({ path, profile }) => [path.split("/").at(-1), profile])).toEqual([
        ["switch_llm", "cloud"],
        ["events", undefined],
      ]);
      expect(conversation.sent).toHaveLength(1);
    });

    it("holds up no message sent after one that was refused", async () => {
      const agent = installFakeAgent();
      const { body: started } = await start("Bonjour");
      const conversation = conversationOf(agent, started.id);
      conversation.status = "finished";

      const [refused, sent] = await Promise.all([send(started.id, { model: "nope" }), send(started.id, {})]);

      expect(refused.status).toBe(400);
      expect(sent.status).toBe(200);
      expect(conversation.sent).toHaveLength(1);
    });

    it("reads no message whose sender was told of another provider", async () => {
      const agent = installFakeAgent();
      const { body: started } = await start("Bonjour");
      const conversation = conversationOf(agent, started.id);
      conversation.status = "finished";
      expect((await send(started.id, { expectedProvider: null })).status).toBe(200);
      conversation.status = "finished";
      // Somebody else gives it a model at a provider, after this person read which one it had.
      expect((await send(started.id, { model: "cloud" })).status).toBe(200);
      conversation.status = "finished";
      expect(conversation.sent).toHaveLength(2);

      const refused = await send(started.id, { expectedProvider: null });

      expect(refused.status).toBe(409);
      expect(apiErrorOf(refused).code).toBe("studio_provider_changed");
      expect(conversation.sent).toHaveLength(2);
      expect((await send(started.id, { expectedProvider: "claude-sonnet-4-5" })).status).toBe(200);
      // Nor does it while the agent is at work, when the message waits for it.
      expect(apiErrorOf(await send(started.id, { expectedProvider: null })).code).toBe(
        "studio_provider_changed",
      );
      expect(conversation.sent).toHaveLength(3);
    });

    it("reads nothing either when it was saved elsewhere since its name was chosen", async () => {
      const agent = installFakeAgent();
      const { body: started } = await start("Bonjour");
      const conversation = conversationOf(agent, started.id);
      conversation.status = "finished";
      agent.profiles = PROFILES.map((one) => ({ ...one, base_url: "https://models.example.com/v1" }));
      // Without being named, the conversation goes on with its own copy.
      expect((await send(started.id, { expectedProvider: null })).status).toBe(200);
      conversation.status = "finished";

      const refused = await send(started.id, { model: "qwen-rtx", expectedProvider: null });

      expect(apiErrorOf(refused).code).toBe("studio_provider_changed");
      expect(conversation.sent).toHaveLength(1);
      // Refused, the conversation still works with the copy it had.
      expect(conversation.switchedTo).toBeUndefined();
      expect((await send(started.id, { expectedProvider: null })).status).toBe(200);
      conversation.status = "finished";
      expect(
        (await send(started.id, { model: "qwen-rtx", expectedProvider: "models.example.com" })).status,
      ).toBe(200);
      expect(conversation.sent).toHaveLength(3);
    });

    it("reads nothing when it is saved elsewhere right before the conversation takes it", async () => {
      const agent = installFakeAgent();
      const { body: started } = await start("Bonjour");
      const conversation = conversationOf(agent, started.id);
      conversation.status = "finished";
      agent.beforeSwitch = () => {
        agent.profiles = PROFILES.map((one) => ({ ...one, base_url: "https://models.example.com/v1" }));
      };

      const refused = await send(started.id, { model: "qwen-rtx", expectedProvider: null });

      expect(apiErrorOf(refused).code).toBe("studio_provider_changed");
      expect(conversation.sent).toEqual([]);
    });

    it("is the one its sender was told of, wherever the conversation says it reaches it", async () => {
      const agent = installFakeAgent();
      agent.profiles = PROFILES.map((one) =>
        one.name === "cloud" ? { ...one, reached_at: "https://api.example.com/v1" } : one,
      );
      const { body: started } = await start("Bonjour");
      const conversation = conversationOf(agent, started.id);
      conversation.status = "finished";

      // The list of models has no address for it, and names it instead.
      expect((await send(started.id, { model: "cloud", expectedProvider: "claude-sonnet-4-5" })).status).toBe(
        200,
      );

      conversation.status = "finished";
      const { model } = (await events(started.id)).body;
      expect(model?.host).toBe("api.example.com");
      expect((await send(started.id, { expectedProvider: "api.example.com" })).status).toBe(200);
      expect(conversation.sent).toHaveLength(2);
    });

    it("answers the message all the same when the conversation can't say it took it", async () => {
      const agent = installFakeAgent();
      const { body: started } = await start("Bonjour");
      const conversation = conversationOf(agent, started.id);
      conversation.status = "finished";
      agent.beforeSwitch = () => {
        agent.tellsOfThem = false;
      };

      const sent = await send(started.id, { model: "cloud", expectedProvider: "claude-sonnet-4-5" });

      expect(sent.status).toBe(200);
      expect(conversation.sent).toHaveLength(1);
      agent.tellsOfThem = true;
      expect((await events(started.id)).body.model?.profile).toBe("cloud");
    });

    it("holds nothing back as long as the conversation says which it is, without the list of models", async () => {
      const agent = installFakeAgent();
      const { body: started } = await start("Bonjour");
      const conversation = conversationOf(agent, started.id);
      conversation.status = "finished";
      agent.listsModels = false;

      expect((await send(started.id, { expectedProvider: null })).status).toBe(200);
      expect(conversation.sent).toHaveLength(1);
      // Named, nothing says any more what that name stands for.
      conversation.status = "finished";
      expect((await send(started.id, { model: "cloud", expectedProvider: null })).status).toBe(503);
      expect(conversation.switchedTo).toBeUndefined();
      expect(conversation.sent).toHaveLength(1);
    });

    it("can be its own again, as it is set today", async () => {
      const agent = installFakeAgent();
      const { body: started } = await start("Bonjour");
      const conversation = conversationOf(agent, started.id);
      conversation.status = "error";

      expect((await send(started.id, { model: "qwen-rtx" })).status).toBe(200);

      expect(conversation.switchedTo).toBe("qwen-rtx");
      expect(conversation.sent).toHaveLength(1);
    });

    it("is refused, and the message with it, when the agent server does not have it", async () => {
      const agent = installFakeAgent();
      const { body: started } = await start("Bonjour");
      const conversation = conversationOf(agent, started.id);
      conversation.status = "finished";

      const refused = await send(started.id, { model: "nope" });

      expect(refused.status).toBe(400);
      expect(apiErrorOf(refused).code).toBe("studio_model_unknown");
      expect(conversation.sent).toEqual([]);
    });

    it("takes a new conversation with an agent server that keeps each on its model", async () => {
      const agent = installFakeAgent();
      agent.knowsNoSwitch = true;
      const { body: started } = await start("Bonjour");
      const conversation = conversationOf(agent, started.id);
      conversation.status = "error";

      const refused = await send(started.id, { model: "cloud" });

      expect(refused.status).toBe(409);
      expect(apiErrorOf(refused).code).toBe("studio_model_fixed");
      expect(conversation.sent).toEqual([]);
    });
  });

  it("shows what a person reads, and picks up after the last event it gave", async () => {
    const agent = installFakeAgent();
    const { body: started } = await start("Change le titre");
    const conversation = agent.conversations.get(started.id) as FakeConversation;
    conversation.events.push(
      actionEvent(
        "terminal",
        { kind: "TerminalAction", command: "grep -rn 'Accueil' src" },
        "Cherche le titre",
      ),
      {
        id: nextId("e0000000"),
        timestamp: at(),
        kind: "ObservationEvent",
        observation: { content: "src/routes/index.tsx" },
      },
      actionEvent("file_editor", {
        kind: "FileEditorAction",
        command: "str_replace",
        path: "/projects/sample-studio/src/routes/index.tsx",
      }),
    );
    conversation.title = "Titre de la page d'accueil";

    const first = await events(started.id);

    expect(first.body.items.map((item) => [item.kind, "text" in item ? item.text : item.summary])).toEqual([
      ["message", "Change le titre"],
      ["action", "Cherche le titre"],
      ["action", "Edited a file"],
    ]);
    expect(first.body.status).toBe("running");
    expect(first.body.title).toBe("Titre de la page d'accueil");
    expect(first.body.model).toEqual({
      profile: "qwen-rtx",
      name: "Qwen3.6-27B",
      host: "100.89.0.1",
      private: true,
    });
    expect(first.body.items[2]).toMatchObject({
      verb: "edit",
      described: false,
      detail: "src/routes/index.tsx",
    });
    expect(first.body.cursor).toBe(conversation.events.at(-1)?.id);

    conversation.events.push(
      actionEvent("finish", { kind: "FinishAction", message: "C'est fait : le titre est changé." }),
    );
    conversation.status = "finished";
    const next = await events(started.id, first.body.cursor ?? undefined);

    expect(next.body.items).toEqual([
      expect.objectContaining({ kind: "message", role: "agent", text: "C'est fait : le titre est changé." }),
    ]);
    expect(next.body.status).toBe("finished");
    const idle = await events(started.id, next.body.cursor ?? undefined);
    expect(idle.body.items).toEqual([]);
    expect(idle.body.cursor).toBe(next.body.cursor);
    const detail = await api<StudioAppDetail>(`${PREVIEW}/studio`);
    expect(detail.body.conversations[0]?.title).toBe("Titre de la page d'accueil");
  });

  it("says when more events are waiting, so that a long conversation reopens at once", async () => {
    const agent = installFakeAgent();
    const { body: started } = await start("Bonjour");
    const conversation = agent.conversations.get(started.id) as FakeConversation;
    for (let index = 0; index < 120; index += 1) {
      conversation.events.push(actionEvent("terminal", { command: `echo ${index}` }));
    }

    const first = await events(started.id);
    const second = await events(started.id, first.body.cursor ?? undefined);

    expect(first.body.more).toBe(true);
    expect(second.body.more).toBe(false);
    expect(first.body.items.length + second.body.items.length).toBe(121);
  });

  it("sends messages and stops the agent where it is", async () => {
    const agent = installFakeAgent();
    const { body: started } = await start("Bonjour");

    const sent = await api<StudioConversation>(
      `${PREVIEW}/studio/conversations/${started.id}/messages`,
      "POST",
      {
        text: "Et le pied de page ?",
      },
    );
    const stopped = await api<StudioConversation>(
      `${PREVIEW}/studio/conversations/${started.id}/stop`,
      "POST",
    );

    expect(sent.status).toBe(200);
    expect(stopped.status).toBe(200);
    const conversation = agent.conversations.get(started.id);
    expect(conversation?.sent).toEqual([
      { role: "user", content: [{ type: "text", text: "Et le pied de page ?" }], run: true },
    ]);
    expect(conversation?.status).toBe("paused");
    // At once, without waiting for the model's answer under way.
    expect(conversation?.stoppedBy).toBe("interrupt");
    expect((await events(started.id)).body.status).toBe("paused");
  });

  it("pauses the conversation on an agent server that cannot interrupt it yet", async () => {
    const agent = installFakeAgent();
    agent.knowsNoInterrupt = true;
    const { body: started } = await start("Bonjour");

    const stopped = await api<StudioConversation>(
      `${PREVIEW}/studio/conversations/${started.id}/stop`,
      "POST",
    );

    expect(stopped.status).toBe(200);
    expect(agent.conversations.get(started.id)?.stoppedBy).toBe("pause");
  });

  it("answers 404 for a conversation of another project or one it never started", async () => {
    installFakeAgent();
    await api("/projects/lovable/services", "POST", { name: "other-preview" });
    await api("/projects/lovable/services/other-preview/studio", "PUT", { workspaceDir: "/projects/other" });
    const { body: started } = await start("Bonjour");

    expect(
      (await api(`/projects/lovable/services/other-preview/studio/conversations/${started.id}/events`))
        .status,
    ).toBe(404);
    expect((await events("c0ffee00-0000-4000-8000-999999999999")).status).toBe(404);
  });

  it("refuses an empty message, and anything that is not an image", async () => {
    installFakeAgent();

    expect((await start("   ")).status).toBe(400);
    expect((await start("", ["data:text/html;base64,PGgxPg=="])).status).toBe(400);
  });

  it("refuses to start while the Studio is off", async () => {
    installFakeAgent();
    await enable(AGENT, false);

    const refused = await start("Bonjour");

    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused).code).toBe("studio_disabled");
  });
});

describe("bringing a Studio project up to date with GitHub", () => {
  /** Every update script run in the agent server's container. */
  function watchSyncs() {
    const runs: string[] = [];
    const before = context.docker.execHandler;
    context.docker.execHandler = (options) => {
      if (String(options.command[2]).includes("opsifier-studio-sync")) {
        runs.push(options.service);
      }
      return before?.(options);
    };
    return runs;
  }

  const sync = (as = cookie) => api<StudioSync>(`${PREVIEW}/studio/sync`, "POST", undefined, as);

  async function prepare(running = true): Promise<void> {
    await deployAgent();
    await api(`${PREVIEW}/source`, "PUT", { image: "node:22" });
    await run(`${PREVIEW}/deploy`);
    if (!running) {
      await run(`${PREVIEW}/stop`);
    }
    await enable();
    await link();
  }

  it("leaves a project on the shared agent server to that agent, and runs nothing in its container", async () => {
    await prepare(false);
    const runs = watchSyncs();

    expect((await sync()).body).toEqual({
      state: "unavailable",
      branch: null,
      pulled: 0,
      behind: 0,
      ahead: 0,
      changed: 0,
      blocking: [],
      previewRestarted: false,
      reason: "no_agent",
    });
    expect((await api<{ started: boolean }>(`${PREVIEW}/studio/preview/start`, "POST")).body.started).toBe(
      true,
    );
    // The shared server's container holds its GitHub token and every project's folder.
    expect(runs).toEqual([]);
  });

  it("is open to the accounts the project is shared with, and to no one else", async () => {
    await prepare();
    const designer = await signInMember(context.app, cookie, "designer@example.com", []);

    expect((await sync(designer)).status).toBe(404);

    const users = await api<{ users: { id: string; email: string }[] }>("/users");
    const id = users.body.users.find((user) => user.email === "designer@example.com")?.id ?? "";
    await api(`${PREVIEW}/studio/members`, "PUT", { userIds: [id] });
    expect((await sync(designer)).status).toBe(200);
  });
});
