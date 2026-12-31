import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_KEY_PLACEHOLDER, AGENT_SCRIPT, readAnswer } from "./agent";

const lines = (answer: unknown, size: number) => {
  const encoded = Buffer.from(JSON.stringify(answer)).toString("base64");
  return (encoded.match(new RegExp(`.{1,${size}}`, "g")) ?? []).map((piece) => `opsifier-studio ${piece}`);
};

describe("readAnswer", () => {
  it("puts back together an answer longer than a line of Docker's output, whatever else is printed", () => {
    const answer = { keyFound: true, answers: [{ status: 200, text: "x".repeat(200_000) }] };

    const output = ["a warning on stdout", ...lines(answer, 30_000), "opsifier-ok"].join("\n");

    expect(readAnswer(output)).toEqual({ keyFound: true, replies: answer.answers });
  });

  it("gives nothing for an answer that never came, or came broken", () => {
    expect(readAnswer("Traceback (most recent call last):\nopsifier-ok")).toBeNull();
    expect(readAnswer("opsifier-studio not-base64-json")).toBeNull();
  });
});

const hasPython = spawnSync("python3", ["--version"]).status === 0;

describe.skipIf(!hasPython)("the script that calls the agent server", () => {
  const KEY = "agent-server-key-0123456789";
  let server: Server | undefined;

  afterEach(() => {
    server?.close();
    server = undefined;
  });

  interface Received {
    method: string | undefined;
    path: string | undefined;
    /** How the agent server is asked to hand over the secrets of what is read. */
    expose: string | string[] | undefined;
    body: unknown;
  }

  /** Runs the real script against a stand-in agent server, and gives back what it received and what came back. */
  async function run(calls: unknown[], answer: (received: Received) => { status: number; body: unknown }) {
    const received: Received[] = [];
    server = createServer((request, response) => {
      let text = "";
      request.on("data", (chunk) => {
        text += chunk;
      });
      request.on("end", () => {
        const one = {
          method: request.method,
          path: request.url,
          expose: request.headers["x-expose-secrets"],
          body: text === "" ? null : JSON.parse(text),
        };
        received.push(one);
        const { status, body } = answer(one);
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(JSON.stringify(body));
      });
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const script = spawn("python3", ["-c", AGENT_SCRIPT], { env: { ...process.env, SESSION_API_KEY: KEY } });
    let output = "";
    script.stdout.on("data", (chunk) => {
      output += chunk;
    });
    script.stdin.end(
      JSON.stringify({ url: `http://127.0.0.1:${port}`, placeholder: AGENT_KEY_PLACEHOLDER, calls }),
    );
    await new Promise((resolve) => script.on("close", resolve));
    expect(output).toContain("opsifier-ok");
    return { received, replies: readAnswer(output)?.replies };
  }

  it("puts the agent server's key in the secrets' headers, and nowhere a person wrote", async () => {
    const asked = {
      initial_message: {
        content: [{ type: "text", text: `Put this in the footer: ${AGENT_KEY_PLACEHOLDER}` }],
      },
      secrets: {
        GITHUB_TOKEN: { kind: "LookupSecret", headers: { "X-Session-API-Key": AGENT_KEY_PLACEHOLDER } },
      },
    };
    const { received } = await run([{ method: "POST", path: "/api/conversations", body: asked }], () => ({
      status: 201,
      body: { id: "c0ffee00", title: null },
    }));
    const body = received[0]?.body;

    expect(body).toEqual({
      initial_message: {
        content: [{ type: "text", text: `Put this in the footer: ${AGENT_KEY_PLACEHOLDER}` }],
      },
      secrets: { GITHUB_TOKEN: { kind: "LookupSecret", headers: { "X-Session-API-Key": KEY } } },
    });
    expect(JSON.stringify(body).split(KEY)).toHaveLength(2);
  });

  it("keeps of a conversation's model what names it, and not its key", async () => {
    const llm = { model: "openai/qwen", base_url: "http://models:8000/v1", usage_id: "profile:qwen rtx" };

    const { replies } = await run(
      [{ method: "GET", path: "/api/conversations/c0ffee00", shape: "conversation" }],
      () => ({
        status: 200,
        body: {
          id: "c0ffee00",
          execution_status: "idle",
          agent: { llm: { ...llm, api_key: "model-key-0123456789" }, tools: [] },
        },
      }),
    );

    expect(JSON.parse(replies?.[0]?.text ?? "")).toEqual({ id: "c0ffee00", execution_status: "idle", llm });
  });

  describe("a saved model it hands on", () => {
    const MODEL_KEY = "model-key-0123456789";
    const SAVED = {
      model: "openai/qwen",
      base_url: "http://models:8000/v1",
      api_key: MODEL_KEY,
      stream: false,
    };
    const call = { method: "POST", path: "/api/conversations/c0ffee00/switch_llm", profile: "qwen rtx" };

    it("goes with its key and its settings of the day, and nothing of it comes back", async () => {
      const { received, replies } = await run([call], ({ method }) =>
        method === "GET"
          ? { status: 200, body: { name: "qwen rtx", config: SAVED, api_key_set: true } }
          : { status: 200, body: { success: true, llm: SAVED } },
      );

      expect(received).toEqual([
        { method: "GET", path: "/api/profiles/qwen%20rtx", expose: "encrypted", body: null },
        {
          method: "POST",
          path: "/api/conversations/c0ffee00/switch_llm",
          expose: undefined,
          body: { llm: { ...SAVED, usage_id: "profile:qwen rtx", stream: true } },
        },
      ]);
      expect(replies).toEqual([{ status: 200, text: "{}" }]);
    });

    it("keeps its key inside when the agent server repeats what it refuses", async () => {
      // Without an encryption key, an agent server only hands its secrets over as they are.
      const { received, replies } = await run([call], ({ method, expose, body }) => {
        if (method !== "GET") {
          return { status: 422, body: { detail: [{ msg: "not a model", input: body }] } };
        }
        return expose === "encrypted"
          ? { status: 503, body: { detail: "No encryption key" } }
          : { status: 200, body: { name: "qwen rtx", config: SAVED, api_key_set: true } };
      });

      expect(received.map(({ expose }) => expose)).toEqual(["encrypted", "plaintext", undefined]);
      expect(replies).toEqual([{ status: 422, text: "{}" }]);
    });

    it.each([
      ["is at work", { status: 200, body: { id: "c0ffee00", execution_status: "running" } }, 423],
      ["is done", { status: 200, body: { id: "c0ffee00", execution_status: "finished" } }, 200],
      // It may well be at work: its agent server is too busy to say, or says something else.
      ["can't be read", { status: 500, body: { detail: "Internal Server Error" } }, 0],
      ["does not say", { status: 200, body: { id: "c0ffee00" } }, 0],
    ])("goes to a conversation that %s only when it is idle for sure", async (_, said, status) => {
      const conversation = "/api/conversations/c0ffee00";
      const { received, replies } = await run([{ ...call, whenIdle: conversation }], ({ method, path }) => {
        if (method !== "GET") {
          return { status: 200, body: { success: true } };
        }
        return path === conversation
          ? said
          : { status: 200, body: { name: "qwen rtx", config: SAVED, api_key_set: true } };
      });

      // Asked last, right before the model goes.
      expect(received.map(({ method, path }) => `${method} ${path}`)).toEqual([
        "GET /api/profiles/qwen%20rtx",
        `GET ${conversation}`,
        ...(status === 200 ? [`POST ${conversation}/switch_llm`] : []),
      ]);
      expect(replies).toEqual([{ status, text: "{}" }]);
    });

    it.each([
      ["is not there", { status: 404, body: { detail: "Profile not found" } }, 404],
      [
        "comes without the key it has",
        { status: 200, body: { config: { ...SAVED, api_key: null }, api_key_set: true } },
        409,
      ],
      ["can't be read", { status: 200, body: { config: null } }, 502],
    ])("is not handed on when it %s", async (_, answer, status) => {
      const { received, replies } = await run([call], () => answer);

      expect(received.map(({ method }) => method)).toEqual(["GET"]);
      expect(replies).toEqual([{ status, text: "{}" }]);
    });
  });
});
