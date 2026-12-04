import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type {
  ActionEntry,
  ActionPage,
  StudioModelCheck,
  StudioModelDone,
  StudioModelSetting,
  StudioModelSettingList,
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
import { MODEL_SCRIPT, readModelAnswer } from "./model-settings";

type Raw = Record<string, unknown>;

const hasPython = spawnSync("python3", ["--version"]).status === 0;
const AGENT_KEY = "agent-server-key-0123456789";
const QWEN_KEY = "sk-qwen-secret-1234";
const GATEWAY_KEY = "sk-gateway-secret-abcdef";

/** How the agent server hands a secret over to its own interface: encrypted, as a Fernet token. */
const encrypt = (value: string) => `gAAAAA${Buffer.from(value).toString("base64")}`;
const decrypt = (value: unknown) =>
  typeof value === "string" && value.startsWith("gAAAAA")
    ? Buffer.from(value.slice(6), "base64").toString()
    : value;

/**
 * Plays the agent server's model profiles, as its API serves them on 127.0.0.1 in its container,
 * after the agent server 1.62.0 that Agent Canvas 1.40.0 runs.
 */
class StandIn {
  readonly profiles = new Map<string, Raw>();
  active: string | null = null;
  /** What each save and each check was sent, with the secrets as the agent server reads them. */
  readonly saved: Raw[] = [];
  readonly checked: Raw[] = [];
  /** An agent server without OH_SECRET_KEY: it cannot hand a secret over encrypted. */
  noCipher = false;
  /** An agent server that hands no key over at all. */
  handsNoKey = false;
  /** The agent profiles, by name: each names the model it works with, which then cannot be removed. */
  readonly agentProfiles = new Map<string, Raw>();
  activeAgent: string | null = null;
  /** Models whose provider refuses the key. */
  readonly refused = new Set<string>();
  private server: Server | undefined;
  url = "";

  async start(): Promise<void> {
    this.server = createServer((request, response) => {
      let text = "";
      request.on("data", (chunk) => {
        text += chunk;
      });
      request.on("end", () => {
        const [status, body] =
          request.headers["x-session-api-key"] === AGENT_KEY
            ? this.answer(
                request.method ?? "GET",
                new URL(request.url ?? "/", "http://127.0.0.1"),
                request.headers["x-expose-secrets"] as string | undefined,
                text === "" ? null : (JSON.parse(text) as Raw),
              )
            : [401, { detail: "Unauthorized" }];
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(JSON.stringify(body));
      });
    });
    await new Promise<void>((resolve) => this.server?.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  close(): void {
    this.server?.close();
  }

  private answer(method: string, url: URL, expose: string | undefined, body: Raw | null): [number, unknown] {
    const [api, section, encoded, action] = url.pathname.split("/").filter(Boolean);
    if (api === "api" && section === "agent-profiles") {
      return this.agentAnswer(method, encoded === undefined ? undefined : decodeURIComponent(encoded), body);
    }
    if (api !== "api" || section !== "profiles") {
      return [404, { detail: "Not Found" }];
    }
    if (encoded === undefined) {
      return [
        200,
        {
          active_profile: this.active,
          profiles: [...this.profiles].map(([name, llm]) => ({
            name,
            model: llm.model ?? null,
            base_url: llm.base_url ?? null,
            provider_connection_id: llm.provider_connection_id ?? null,
            provider_connection_broken: false,
            api_key_set: Boolean(llm.api_key) || Boolean(llm.provider_connection_id),
          })),
        },
      ];
    }
    const name = decodeURIComponent(encoded);
    const stored = this.profiles.get(name);
    const llmOf = () => {
      const llm = { ...(body?.llm as Raw) };
      llm.api_key = decrypt(llm.api_key) ?? null;
      return llm;
    };
    if (method === "GET" && action === undefined) {
      if (stored === undefined) {
        return [404, { detail: `Profile '${name}' not found` }];
      }
      if (expose === "encrypted" && this.noCipher) {
        return [503, { detail: "Encryption not available: OH_SECRET_KEY is not configured." }];
      }
      const key =
        this.handsNoKey || expose === undefined || typeof stored.api_key !== "string"
          ? null
          : expose === "encrypted"
            ? encrypt(stored.api_key)
            : stored.api_key;
      return [
        200,
        {
          name,
          // A computed field comes with it, which the agent server ignores when it is sent back.
          config: { ...stored, api_key: key, is_subscription: false },
          api_key_set: Boolean(stored.api_key) || Boolean(stored.provider_connection_id),
        },
      ];
    }
    if (method === "POST" && action === undefined) {
      const llm = llmOf();
      this.saved.push({ ...llm });
      if (llm.provider_connection_id) {
        llm.api_key = null;
        llm.base_url = null;
      }
      delete llm.is_subscription;
      this.profiles.set(name, llm);
      return [201, { name, message: `Profile '${name}' saved` }];
    }
    if (method === "POST" && action === "validate") {
      const llm = llmOf();
      this.checked.push(llm);
      return this.refused.has(String(llm.model))
        ? [
            200,
            {
              valid: false,
              error: {
                type: "AuthenticationError",
                message: `Incorrect API key provided: ${String(llm.api_key)}`,
              },
            },
          ]
        : [200, { valid: true, error: null }];
    }
    if (method === "POST" && action === "activate") {
      if (stored === undefined) {
        return [404, { detail: `Profile '${name}' not found` }];
      }
      this.active = name;
      return [200, { name, message: `Profile '${name}' activated`, llm_applied: true }];
    }
    if (method === "DELETE" && action === undefined) {
      const referrers = [...this.agentProfiles.values()].filter(
        (profile) => profile.llm_profile_ref === name,
      );
      if (referrers.length > 0) {
        const names = referrers.map((profile) => String(profile.name)).join(", ");
        return [409, { detail: `LLM profile '${name}' is referenced by agent profile(s): ${names}` }];
      }
      this.profiles.delete(name);
      if (this.active === name) {
        this.active = null;
      }
      return [200, { name, message: `Profile '${name}' deleted` }];
    }
    return [405, { detail: "Method Not Allowed" }];
  }

  private agentAnswer(method: string, name: string | undefined, body: Raw | null): [number, unknown] {
    if (name === undefined && method === "GET") {
      return [
        200,
        {
          active_agent_profile_id: this.activeAgent,
          profiles: [...this.agentProfiles.values()].map((profile) => ({
            id: profile.id,
            name: profile.name,
            agent_kind: profile.agent_kind,
            revision: profile.revision,
            llm_profile_ref: profile.llm_profile_ref ?? null,
            mcp_server_refs: null,
          })),
        },
      ];
    }
    const stored = name === undefined ? undefined : this.agentProfiles.get(name);
    if (name === undefined || stored === undefined) {
      return [404, { detail: `Agent profile '${name}' not found` }];
    }
    if (method === "GET") {
      return [200, { name, profile: stored }];
    }
    if (method === "POST") {
      // The name and the id stay the agent server's, and the revision moves on.
      this.agentProfiles.set(name, { ...body, name, id: stored.id, revision: Number(stored.revision) + 1 });
      return [201, { name, message: `Agent profile '${name}' saved` }];
    }
    return [405, { detail: "Method Not Allowed" }];
  }
}

/** Runs the real script, as the agent server's container would, against the stand-in. */
function runScript(input: string, agentKey = AGENT_KEY): Promise<{ output: string; exitCode: number }> {
  return new Promise((resolve) => {
    const run = spawn("python3", ["-c", MODEL_SCRIPT], {
      env: { ...process.env, SESSION_API_KEY: agentKey },
    });
    let output = "";
    run.stdout.on("data", (chunk) => {
      output += chunk;
    });
    run.on("close", (code) => resolve({ output, exitCode: code ?? 1 }));
    run.stdin.end(input);
  });
}

let standIn: StandIn;

function seed(): void {
  standIn.profiles.set("qwen", {
    model: "openai/Qwen/Qwen3.6-27B",
    base_url: "http://100.89.0.1:8000/v1",
    api_key: QWEN_KEY,
    timeout: 900,
    num_retries: 1,
    max_input_tokens: 262_144,
    temperature: 0.2,
    reasoning_effort: "none",
  });
  standIn.profiles.set("cloud", {
    model: "openai/Qwen/Qwen3.6-35B-A3B",
    base_url: "https://ai-gateway.example.com/v1",
    api_key: GATEWAY_KEY,
    timeout: 300,
    num_retries: 5,
    max_input_tokens: null,
  });
  standIn.profiles.set("linked", {
    model: "anthropic/claude-sonnet-4-5",
    base_url: null,
    api_key: null,
    provider_connection_id: "connection-1",
    timeout: 300,
    num_retries: 5,
  });
  standIn.active = "qwen";
  standIn.agentProfiles.set("default", {
    schema_version: 1,
    agent_kind: "openhands",
    id: "8f0e7c55-0000-4000-8000-000000000001",
    name: "default",
    revision: 1,
    llm_profile_ref: "qwen",
    agent: "CodeActAgent",
    enable_classify_and_switch_llm_tool: false,
  });
  standIn.activeAgent = "8f0e7c55-0000-4000-8000-000000000001";
}

beforeEach(async () => {
  standIn = new StandIn();
  await standIn.start();
  seed();
});

afterEach(() => {
  standIn.close();
});

describe.skipIf(!hasPython)("the script that manages the agent server's models", () => {
  const script = async (request: Raw, agentKey = AGENT_KEY) => {
    const { output } = await runScript(
      JSON.stringify({ url: standIn.url, keyFile: null, ...request }),
      agentKey,
    );
    return { output, answer: readModelAnswer(output) };
  };
  const secrets = [QWEN_KEY, GATEWAY_KEY, encrypt(QWEN_KEY), encrypt(GATEWAY_KEY)];

  it("lists each model's settings, and never a key", async () => {
    const { output, answer } = await script({ action: "list" });

    expect(answer?.models).toEqual([
      {
        name: "qwen",
        model: "openai/Qwen/Qwen3.6-27B",
        base_url: "http://100.89.0.1:8000/v1",
        timeout: 900,
        num_retries: 1,
        max_input_tokens: 262_144,
        connection: false,
        api_key_set: true,
        default: true,
      },
      {
        name: "cloud",
        model: "openai/Qwen/Qwen3.6-35B-A3B",
        base_url: "https://ai-gateway.example.com/v1",
        timeout: 300,
        num_retries: 5,
        max_input_tokens: null,
        connection: false,
        api_key_set: true,
        default: false,
      },
      {
        name: "linked",
        model: "anthropic/claude-sonnet-4-5",
        base_url: null,
        timeout: 300,
        num_retries: 5,
        max_input_tokens: null,
        connection: true,
        api_key_set: true,
        default: false,
      },
    ]);
    for (const secret of secrets) {
      expect(output).not.toContain(secret);
    }
  });

  it("changes what it is asked to, and keeps the key and every setting it does not manage", async () => {
    const { output, answer } = await script({
      action: "save",
      name: "qwen",
      fields: { model: "openai/Qwen/Qwen3.6-35B-A3B", timeout: 600, num_retries: 2, max_input_tokens: null },
      check: false,
    });

    expect(answer?.created).toBe(false);
    expect(answer?.saved).toMatchObject({ name: "qwen", timeout: 600, api_key_set: true, default: true });
    expect(standIn.profiles.get("qwen")).toEqual({
      model: "openai/Qwen/Qwen3.6-35B-A3B",
      base_url: "http://100.89.0.1:8000/v1",
      api_key: QWEN_KEY,
      timeout: 600,
      num_retries: 2,
      max_input_tokens: null,
      temperature: 0.2,
      reasoning_effort: "none",
    });
    for (const secret of secrets) {
      expect(output).not.toContain(secret);
    }
  });

  it("gives a new model its key and makes it the default, printing the key nowhere", async () => {
    const key = "sk-new-model-key-0000";

    const { output, answer } = await script({
      action: "save",
      name: "gateway",
      fields: { model: "openai/Qwen/Qwen3.6-35B-A3B", base_url: "https://ai-gateway.example.com/v1" },
      apiKey: key,
      check: false,
      makeDefault: true,
    });

    expect(answer?.created).toBe(true);
    expect(answer?.saved).toMatchObject({ name: "gateway", api_key_set: true, default: true });
    expect(standIn.profiles.get("gateway")?.api_key).toBe(key);
    expect(standIn.active).toBe("gateway");
    expect(output).not.toContain(key);
  });

  it("reads the settings as they are stored when the agent server encrypts nothing", async () => {
    standIn.noCipher = true;

    const { answer } = await script({
      action: "save",
      name: "qwen",
      fields: { timeout: 1200 },
      check: false,
    });

    expect(answer?.failed).toBeUndefined();
    expect(standIn.profiles.get("qwen")).toMatchObject({ api_key: QWEN_KEY, timeout: 1200 });
  });

  it("writes nothing back when the agent server does not hand the model's key over", async () => {
    standIn.handsNoKey = true;

    const { answer } = await script({
      action: "save",
      name: "qwen",
      fields: { timeout: 1200 },
      check: false,
    });

    expect(answer?.failed).toMatchObject({ step: "key" });
    expect(standIn.saved).toEqual([]);
    expect(standIn.profiles.get("qwen")?.api_key).toBe(QWEN_KEY);
  });

  it("leaves the key and address of a provider connection alone", async () => {
    const refused = await script({
      action: "save",
      name: "linked",
      fields: { base_url: "https://elsewhere.example.com/v1" },
      check: false,
    });
    const allowed = await script({ action: "save", name: "linked", fields: { timeout: 900 }, check: false });

    expect(refused.answer?.failed).toMatchObject({ step: "connection" });
    expect(allowed.answer?.failed).toBeUndefined();
    expect(standIn.profiles.get("linked")).toMatchObject({
      provider_connection_id: "connection-1",
      timeout: 900,
    });
  });

  it("checks the draft with the stored key, and keeps a new key out of the provider's message", async () => {
    const stored = await script({ action: "check", name: "cloud", fields: { timeout: 60 }, check: true });
    standIn.refused.add("openai/wrong");
    const wrong = "sk-wrong-key-9999";
    const refused = await script({
      action: "check",
      name: "cloud",
      fields: { model: "openai/wrong" },
      apiKey: wrong,
      check: true,
    });

    expect(stored.answer?.valid).toBe(true);
    expect(standIn.checked[0]).toMatchObject({ api_key: GATEWAY_KEY, timeout: 60 });
    expect(refused.answer?.invalid?.message).toBe("Incorrect API key provided: ***");
    expect(refused.output).not.toContain(wrong);
    expect(standIn.saved).toEqual([]);
  });

  it("makes a model the default for the active agent profile too, unless it runs another agent", async () => {
    const made = await script({ action: "default", name: "cloud" });
    const agent = standIn.agentProfiles.get("default");
    if (agent !== undefined) {
      agent.agent_kind = "acp";
    }
    const acp = await script({ action: "default", name: "linked" });

    expect(made.answer?.done).toBe(true);
    expect(standIn.active).toBe("linked");
    expect(standIn.agentProfiles.get("default")).toMatchObject({
      llm_profile_ref: "cloud",
      revision: 2,
      agent: "CodeActAgent",
      enable_classify_and_switch_llm_tool: false,
    });
    expect(acp.answer?.done).toBe(true);
  });

  it("passes on what the agent server refused, and a refused key for the agent server itself", async () => {
    const inUse = await script({ action: "remove", name: "qwen" });
    const wrongKey = await script({ action: "list" }, "not-the-key");
    const missing = await script({ action: "default", name: "nope" });

    expect(inUse.answer?.failed).toEqual({
      step: "remove",
      status: 409,
      detail: "LLM profile 'qwen' is referenced by agent profile(s): default",
    });
    expect(wrongKey.answer?.failed).toMatchObject({ step: "list", status: 401 });
    expect(missing.answer?.failed).toMatchObject({ step: "default", status: 404 });
  });
});

describe.skipIf(!hasPython)("Settings, Studio, Models", () => {
  let context: TestContext;
  let cookie: string;
  /** What the script was given, each time it ran. */
  let inputs: string[];

  const api = <T = unknown>(path: string, method = "GET", body?: unknown, as = cookie) =>
    call<T>(context.app, `/api/v1${path}`, { method, body, cookie: as, origin: TEST_ORIGIN });

  beforeEach(async () => {
    context = await createTestContext();
    cookie = await setupAdmin(context.app);
    await api("/projects", "POST", { name: "lovable" });
    await api("/projects/lovable/services", "POST", { name: "openhands" });
    await api("/projects/lovable/services/openhands/source", "PUT", {
      image: "ghcr.io/openhands/agent-canvas:1.40.0",
    });
    const deploy = await api<ActionEntry>("/projects/lovable/services/openhands/deploy", "POST");
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      const { body: action } = await api<ActionEntry>(`/actions/${deploy.body.id}`);
      if (action.status !== "queued" && action.status !== "running") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await api("/settings/studio", "PUT", {
      enabled: true,
      agent: {
        project: "lovable",
        service: "openhands",
        url: standIn.url,
        keyFile: "/home/openhands/.openhands/agent-canvas/api-key.txt",
        projectsDir: null,
      },
    });
    inputs = [];
    context.docker.execHandler = (options) => {
      if (options.service !== "lovable_openhands" || options.command[2] !== MODEL_SCRIPT) {
        return undefined;
      }
      return (input) => {
        inputs.push(input);
        return runScript(input);
      };
    };
  });

  afterEach(async () => {
    await context.close();
  });

  it("are for the server's administrators at a browser", async () => {
    const member = await signInMember(context.app, cookie, "op@example.com", [
      { project: "lovable", role: "operator" },
    ]);

    expect((await api("/settings/studio/models", "GET", undefined, member)).status).toBe(403);
    expect((await api("/settings/studio/models/qwen", "DELETE", undefined, member)).status).toBe(403);
    expect(standIn.profiles.has("qwen")).toBe(true);
  });

  it("list the agent server's models, each with whether it keeps to private addresses", async () => {
    const listed = await api<StudioModelSettingList>("/settings/studio/models");

    expect(listed.status).toBe(200);
    expect(listed.body.models.map((model) => [model.name, model.host, model.private, model.default])).toEqual(
      [
        ["cloud", "ai-gateway.example.com", false, false],
        ["linked", null, false, false],
        ["qwen", "100.89.0.1", true, true],
      ],
    );
    expect(listed.body.models[2]).toEqual({
      name: "qwen",
      model: "openai/Qwen/Qwen3.6-27B",
      baseUrl: "http://100.89.0.1:8000/v1",
      host: "100.89.0.1",
      private: true,
      apiKeySet: true,
      timeout: 900,
      numRetries: 1,
      maxInputTokens: 262_144,
      connection: false,
      default: true,
    });
    expect(JSON.stringify(listed.body)).not.toContain(QWEN_KEY);
  });

  it("add a model with its key, which only the agent server keeps, then change it without the key", async () => {
    const key = "sk-hamza-gateway-0123456789";

    const added = await api<StudioModelSetting>("/settings/studio/models/qwen-35b", "PUT", {
      model: "openai/Qwen/Qwen3.6-35B-A3B",
      baseUrl: "https://ai-gateway.example.com/v1",
      apiKey: key,
      timeout: 900,
      numRetries: 1,
      maxInputTokens: 262_144,
      makeDefault: true,
    });
    const changed = await api<StudioModelSetting>("/settings/studio/models/qwen-35b", "PUT", {
      model: "openai/Qwen/Qwen3.6-35B-A3B",
      baseUrl: "https://ai-gateway.example.com/v1",
      timeout: 600,
      numRetries: 2,
      maxInputTokens: null,
    });

    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({ name: "qwen-35b", apiKeySet: true, default: true, private: false });
    expect(JSON.stringify(added.body)).not.toContain(key);
    expect(changed.body).toMatchObject({
      timeout: 600,
      numRetries: 2,
      maxInputTokens: null,
      apiKeySet: true,
    });
    expect(standIn.profiles.get("qwen-35b")?.api_key).toBe(key);
    expect(standIn.active).toBe("qwen-35b");
    // The key reached the script once, for the first save.
    expect(inputs.filter((input) => input.includes(key))).toHaveLength(1);
    const actions = await api<ActionPage>("/actions?limit=20");
    expect(
      actions.body.items.filter((action) => action.type === "studio.model").map((action) => action.title),
    ).toEqual(["Change the Studio model qwen-35b", "Add the Studio model qwen-35b"]);
  });

  it("refuse a name or a model the agent server would not take", async () => {
    const body = { model: "openai/Qwen/Qwen3.6-35B-A3B", timeout: 900, numRetries: 1, maxInputTokens: null };

    expect((await api("/settings/studio/models/.hidden", "PUT", body)).status).toBe(400);
    expect((await api("/settings/studio/models/ok", "PUT", { ...body, model: "has a space" })).status).toBe(
      400,
    );
    expect((await api("/settings/studio/models/ok", "PUT", { ...body, temperature: 2 })).status).toBe(400);
    expect(
      (await api("/settings/studio/models/ok", "PUT", { ...body, baseUrl: "ftp://x.example.com" })).status,
    ).toBe(400);
    expect(inputs).toEqual([]);
  });

  it("check a draft before it is saved, and a model as it is", async () => {
    standIn.refused.add("openai/wrong");

    const refused = await api<StudioModelCheck>("/settings/studio/models/cloud/check", "POST", {
      model: "openai/wrong",
      apiKey: "sk-wrong-key-9999",
    });
    const asItIs = await api<StudioModelCheck>("/settings/studio/models/qwen/check", "POST", {});
    const missing = await api("/settings/studio/models/nope/check", "POST", {});

    expect(refused.body).toEqual({ ok: false, message: "Incorrect API key provided: ***" });
    expect(asItIs.body).toEqual({ ok: true, message: null });
    expect(missing.status).toBe(404);
    expect(standIn.saved).toEqual([]);
  });

  it("remove a model once another one is the default", async () => {
    const inUse = await api("/settings/studio/models/qwen", "DELETE");
    const made = await api<StudioModelDone>("/settings/studio/models/cloud/default", "POST");
    const removed = await api<StudioModelDone>("/settings/studio/models/qwen", "DELETE");
    const listed = await api<StudioModelSettingList>("/settings/studio/models");

    expect(inUse.status).toBe(409);
    expect(apiErrorOf(inUse)).toMatchObject({
      code: "studio_model_in_use",
      params: { detail: "LLM profile 'qwen' is referenced by agent profile(s): default" },
    });
    expect(made.body).toEqual({ name: "cloud" });
    expect(standIn.active).toBe("cloud");
    expect(standIn.agentProfiles.get("default")?.llm_profile_ref).toBe("cloud");
    expect(removed.body).toEqual({ name: "qwen" });
    expect(listed.body.models.map((model) => [model.name, model.default])).toEqual([
      ["cloud", true],
      ["linked", false],
    ]);
  });

  it("leave the key and address of a provider connection to the agent server's interface", async () => {
    const refused = await api("/settings/studio/models/linked", "PUT", {
      model: "anthropic/claude-sonnet-4-5",
      apiKey: "sk-another-key-0000",
      timeout: 900,
      numRetries: 1,
      maxInputTokens: null,
    });

    expect(refused.status).toBe(409);
    expect(apiErrorOf(refused).code).toBe("studio_model_connection");
  });

  it("say when the Studio is off", async () => {
    await api("/settings/studio", "PUT", { enabled: false, agent: null });

    const listed = await api("/settings/studio/models");

    expect(listed.status).toBe(409);
    expect(apiErrorOf(listed).code).toBe("studio_disabled");
  });
});
