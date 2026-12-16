import { describe, expect, it } from "vitest";
import type { WorkspaceRun } from "../../box/workspace-run";
import { despiteTheNetwork, networkFailureIn } from "./network";

describe("recognising a network that failed", () => {
  it.each([
    "npm error errno EAI_AGAIN",
    "npm error network request to https://registry.npmjs.org/acme failed, reason: connect ETIMEDOUT 104.16.0.1:443",
    'error An unexpected error occurred: "https://registry.yarnpkg.com/acme: ESOCKETTIMEDOUT".',
    "Error: read ECONNRESET",
    "cause: ConnectTimeoutError: Connect Timeout Error (UND_ERR_CONNECT_TIMEOUT)",
    "curl error 28 while downloading https://repo.packagist.org/packages.json: Operation timed out",
    "curl: (6) Could not resolve host: registry.npmjs.org",
    "php_network_getaddresses: getaddrinfo failed: Temporary failure in name resolution",
    "Failed to open stream: php_network_getaddresses: getaddrinfo for patches.example.com failed: Try again",
  ])("in %j", (line) => {
    expect(networkFailureIn(["Installing", line, "Done"])).toBe(line);
  });

  it.each([
    "npm error 404 Not Found - GET https://registry.npmjs.org/acme - Not found",
    "npm error code E401",
    "npm error code ENOTFOUND",
    "php_network_getaddresses: getaddrinfo for patches.invalid failed: Name does not resolve",
    "curl error 22 while downloading https://repo.packagist.org/acme.json: 503",
    "curl error 60: SSL certificate problem",
    "acme-timeout@1.0.0 deprecated",
  ])("but not in %j, which a new try does not change", (line) => {
    expect(networkFailureIn([line])).toBeNull();
  });

  it("where pnpm folded its sentence", () => {
    expect(
      networkFailureIn(["  ├─▶ request to https://registry.npmjs.org/acme: operation", "  │   timed out"]),
    ).toBe("request to https://registry.npmjs.org/acme: operation timed out");
  });
});

describe("trying again after the network failed", () => {
  const run = (exitCode: number, tail: string[], stdout = ""): WorkspaceRun => ({
    exitCode,
    tail,
    stdout: Buffer.from(stdout),
    truncated: false,
  });
  const DOWN = run(1, ["Error: connect ETIMEDOUT"]);

  /** Answers with each of these in turn. */
  async function trying(answers: readonly WorkspaceRun[], signal = new AbortController().signal) {
    const log: string[] = [];
    let starts = 0;
    const last = await despiteTheNetwork(
      async () => answers[starts++] as WorkspaceRun,
      { signal, log: (line) => log.push(line) },
      [1, 2],
    );
    return { last, starts, log };
  }

  it("gives the answer of the try that worked, and says that it tried", async () => {
    const worked = run(0, ["added 1 package"]);
    expect(await trying([DOWN, worked])).toEqual({
      last: worked,
      starts: 2,
      log: ["  The network failed: Error: connect ETIMEDOUT", "  Trying again in 0.001 seconds"],
    });
  });

  it("gives up after a few, with the last answer", async () => {
    const { last, starts } = await trying([DOWN, DOWN, DOWN, run(0, [])]);
    expect([last, starts]).toEqual([DOWN, 3]);
  });

  it("reads the error a program answers in place of a report, and not a report that worked", async () => {
    const said =
      '{"error":{"code":"EAI_AGAIN","summary":"request to https://registry.npmjs.org/acme failed"}}';
    expect((await trying([run(1, [], said), run(0, [])])).starts).toBe(2);
    expect((await trying([run(0, [], said)])).starts).toBe(1);
    // Other people's words: an advisory about a timeout is no timeout.
    expect((await trying([run(1, [], `${said}${" ".repeat(5000)}`)])).starts).toBe(1);
  });

  it("doesn't try again what failed for another reason", async () => {
    expect((await trying([run(1, ["npm error code E404"])])).starts).toBe(1);
  });

  it("stops waiting when the Action is cancelled", async () => {
    const controller = new AbortController();
    const tried = trying([DOWN, DOWN, DOWN], controller.signal);
    controller.abort();
    await expect(tried).rejects.toMatchObject({ name: "AbortError" });
  });
});
