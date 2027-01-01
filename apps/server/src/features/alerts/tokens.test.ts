import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestContext, type TestContext } from "../../testing/harness";
import { GithubError } from "../github/client";
import { getGithubStatus, receiveGithubToken, saveGithubToken } from "../github/service";
import { githubOf, simulateGithub } from "../images/github";
import type { PanelEvent } from "../notifications/service";
import { addGithubKey, checkGithubKey, listGithubKeys } from "../studio/github-keys";
import { getSetting, putSetting } from "../system/repo";
import { AlertBook } from "./book";
import { watchTokens } from "./tokens";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const TOKEN = "github_pat_0123456789abcdefghij";
const NEXT = "github_pat_abcdefghij0123456789";

let context: TestContext;
let book: AlertBook;
let told: PanelEvent[];
/** What GitHub says of the end of any token, or that it does not answer. */
let expiresAt: string | null;
let answers: boolean;
/** Whether it takes them. */
let takes: boolean;
let asked: string[];

const inDays = (days: number) => new Date(context.deps.now() + days * DAY_MS).toISOString();
const asGithubWrites = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;

/** As a version of the panel that didn't ask for its end left it. */
const saveToken = (token: string, method: "token" | "oauth" = "token") =>
  receiveGithubToken(context.deps, { token, login: "octocat", method });

async function look() {
  told = [];
  watchTokens(context.deps, book, (event) => told.push(event));
  book.close();
  // GitHub is asked aside: a look waits for nothing.
  for (let turn = 0; turn < 30; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  return told.map(({ title }) => title);
}

/** What a look every five minutes tells for this long, which begins now. */
async function lookFor(ms: number): Promise<string[]> {
  const titles: string[] = [];
  for (let spent = 0; spent < ms; spent += 5 * MINUTE_MS) {
    titles.push(...(await look()));
    await context.advance(5 * MINUTE_MS);
  }
  return titles;
}

beforeEach(async () => {
  context = await createTestContext();
  book = new AlertBook(context.deps);
  answers = true;
  takes = true;
  asked = [];
  expiresAt = null;
  simulateGithub(context.deps, {
    ...githubOf(context.deps),
    signIn: async (token) => {
      asked.push(token);
      if (!answers) {
        throw new Error("GitHub could not be reached.");
      }
      if (!takes) {
        throw new GithubError(401, "Bad credentials");
      }
      return { login: "octocat", expiresAt };
    },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) =>
      !takes
        ? new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 })
        : new URL(String(input)).pathname === "/user"
          ? new Response(JSON.stringify({ login: "octocat" }), {
              headers:
                expiresAt === null
                  ? {}
                  : { "github-authentication-token-expiration": asGithubWrites(expiresAt) },
            })
          : new Response("[]"),
    ),
  );
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await context.close();
});

describe("a GitHub token that ends", () => {
  it("is told of two weeks before, three days before, then once it has, and never twice", async () => {
    expiresAt = inDays(90);
    saveToken(TOKEN);
    expect(await look()).toEqual([]);
    expect(getGithubStatus(context.deps).expiresAt).toBe(expiresAt);

    await context.advance(75 * DAY_MS);
    expect(await look()).toEqual([]);
    await context.advance(DAY_MS);
    expect(await look()).toEqual(["The panel's GitHub token ends in 14 days"]);
    expect(told).toEqual([expect.objectContaining({ name: "certificateExpiring" })]);
    expect(told[0]?.body).toBe(
      "It is octocat's, and private repositories are read with it: without one, nothing is built or deployed from them. Make another on GitHub, then save it under Settings, GitHub.",
    );
    await context.advance(5 * DAY_MS);
    expect(await look()).toEqual([]);

    await context.advance(6 * DAY_MS);
    expect(await look()).toEqual(["The panel's GitHub token ends in 3 days"]);
    await context.advance(4 * DAY_MS);
    expect(await look()).toEqual(["The panel's GitHub token has ended"]);
    // GitHub refuses it from then on.
    takes = false;
    await context.advance(DAY_MS);
    expect(await lookFor(3 * HOUR_MS)).toEqual([]);
    expect(getGithubStatus(context.deps).refused).toBe(true);
    await context.advance(30 * DAY_MS);
    expect(await lookFor(3 * HOUR_MS)).toEqual([]);
  });

  it("is told of in the last quarter of its life when it was made for less", async () => {
    expiresAt = inDays(20);
    saveToken(TOKEN, "oauth");
    await look();
    await context.advance(14 * DAY_MS);
    expect(await look()).toEqual([]);
    await context.advance(DAY_MS);
    expect(await look()).toEqual(["The panel's GitHub token ends in 5 days"]);
    expect(told[0]?.body).toMatch(/Connect GitHub again under Settings, GitHub\.$/);
  });

  it("is no longer spoken of once another one is saved", async () => {
    expiresAt = inDays(4);
    saveToken(TOKEN);
    await look();
    await context.advance(3 * DAY_MS);
    expect(await look()).toHaveLength(1);

    expiresAt = inDays(365);
    saveToken(NEXT);
    expect(getGithubStatus(context.deps).expiresAt).toBeNull();
    asked = [];
    await context.advance(MINUTE_MS);
    expect(await look()).toEqual([]);
    expect(asked).toEqual([NEXT]);
    expect(getGithubStatus(context.deps).expiresAt).toBe(expiresAt);
  });

  it("is asked about once a day, by a look that comes every few minutes", async () => {
    saveToken(TOKEN);
    expect(await lookFor(DAY_MS)).toEqual([]);
    expect(asked).toEqual([TOKEN]);
    expect(await lookFor(DAY_MS)).toEqual([]);
    expect(asked).toEqual([TOKEN, TOKEN]);
  });

  it("is asked about once an hour for as long as GitHub doesn't answer", async () => {
    answers = false;
    expiresAt = inDays(90);
    saveToken(TOKEN);
    await lookFor(3 * HOUR_MS);
    expect(asked).toHaveLength(3);
    answers = true;
    await look();
    expect(asked).toHaveLength(4);
    expect(getGithubStatus(context.deps).expiresAt).toBe(expiresAt);
    await lookFor(3 * HOUR_MS);
    expect(asked).toHaveLength(4);
  });

  it("is told of once the day after somebody revoked it on GitHub", async () => {
    await saveGithubToken(context.deps, TOKEN);
    // What GitHub said when it was saved is good for a day too.
    expect(await lookFor(DAY_MS)).toEqual([]);
    expect(asked).toEqual([]);

    takes = false;
    expect(await lookFor(2 * HOUR_MS)).toEqual(["The panel's GitHub token is refused"]);
    expect(getGithubStatus(context.deps)).toMatchObject({ refused: true, expiresAt: null });
    expect(await lookFor(2 * DAY_MS)).toEqual([]);
  });

  it("is told of when GitHub refuses it already", async () => {
    takes = false;
    saveToken(TOKEN);
    const titles: string[] = [];
    let body: string | undefined;
    for (let spent = 0; spent < 2 * HOUR_MS; spent += 5 * MINUTE_MS) {
      titles.push(...(await look()));
      body ??= told[0]?.body;
      await context.advance(5 * MINUTE_MS);
    }
    expect(titles).toEqual(["The panel's GitHub token is refused"]);
    expect(body).toMatch(/^GitHub refuses it: it is wrong, was revoked, or has ended\.\nIt is octocat's/);
  });

  it("isn't told of when GitHub was wrong to refuse it, and takes it an hour later", async () => {
    saveToken(TOKEN);
    await look();
    takes = false;
    await context.advance(DAY_MS);
    expect(await lookFor(HOUR_MS)).toEqual([]);
    expect(getGithubStatus(context.deps).refused).toBe(true);
    takes = true;
    expiresAt = inDays(90);
    expect(await lookFor(3 * HOUR_MS)).toEqual([]);
    expect(getGithubStatus(context.deps)).toMatchObject({ refused: false, expiresAt });
  });

  it("isn't told of when GitHub refused it once, then didn't answer for hours, then took it", async () => {
    await saveGithubToken(context.deps, TOKEN);
    await lookFor(DAY_MS);
    takes = false;
    await lookFor(10 * MINUTE_MS);
    expect(getGithubStatus(context.deps).refused).toBe(true);
    takes = true;
    answers = false;
    expect(await lookFor(5 * HOUR_MS)).toEqual([]);
    answers = true;
    expect(await lookFor(2 * HOUR_MS)).toEqual([]);
    expect(getGithubStatus(context.deps).refused).toBe(false);
  });

  it("isn't told of by a panel that was off since a refusal, before GitHub is asked again", async () => {
    await saveGithubToken(context.deps, TOKEN);
    await lookFor(DAY_MS);
    takes = false;
    await lookFor(10 * MINUTE_MS);
    takes = true;
    await context.advance(5 * HOUR_MS);
    book = new AlertBook(context.deps);
    expect(await lookFor(2 * HOUR_MS)).toEqual([]);
    expect(getGithubStatus(context.deps).refused).toBe(false);
  });

  it("isn't told of sooner because somebody asked GitHub again by hand", async () => {
    const { id } = addGithubKey(context.deps, { owner: "acme", token: TOKEN }, undefined);
    await checkGithubKey(context.deps, id);
    await lookFor(DAY_MS);
    takes = false;
    await lookFor(10 * MINUTE_MS);
    await checkGithubKey(context.deps, id);
    expect(await lookFor(30 * MINUTE_MS)).toEqual([]);
    takes = true;
    expect(await lookFor(2 * HOUR_MS)).toEqual([]);
  });

  it.each([
    ["two weeks before", 47, "ends in 13 days"],
    ["three days before", 58, "ends in 2 days"],
  ])("isn't told of twice, %s, because GitHub refused it for a moment", async (_when, days, title) => {
    expiresAt = inDays(60);
    saveToken(TOKEN);
    const { id } = addGithubKey(context.deps, { owner: "acme", token: NEXT }, undefined);
    await look();
    await context.advance(days * DAY_MS);
    expect(await look()).toEqual(["GitHub tokens to replace in 2 places"]);
    expect(told[0]?.body).toContain(title);

    await context.advance(DAY_MS);
    takes = false;
    expect(await lookFor(50 * MINUTE_MS)).toEqual([]);
    expect(getGithubStatus(context.deps).refused).toBe(true);
    expect(listGithubKeys(context.deps)).toEqual([expect.objectContaining({ id, valid: false })]);
    takes = true;
    expect(await lookFor(3 * HOUR_MS)).toEqual([]);
    expect(getGithubStatus(context.deps)).toMatchObject({ refused: false, expiresAt });
  });

  it("is asked about again once a clock that was ahead is set right", async () => {
    await context.advance(365 * DAY_MS);
    await saveGithubToken(context.deps, TOKEN);
    await context.advance(DAY_MS);
    await look();
    expect(asked).toHaveLength(1);
    await context.advance(-366 * DAY_MS);
    takes = false;
    expect(await lookFor(2 * HOUR_MS)).toEqual(["The panel's GitHub token is refused"]);
  });

  it("doesn't keep the others from being told of when this panel can't open it any more", async () => {
    saveToken(TOKEN);
    const stored = getSetting(context.deps.db, "github_token") as { sealed: string };
    const sealed = context.deps.secrets.seal(TOKEN, "something-else");
    putSetting(context.deps.db, "github_token", { ...stored, sealed }, new Date(context.deps.now()));
    takes = false;
    addGithubKey(context.deps, { owner: "acme", token: NEXT }, undefined);
    expect(await lookFor(2 * HOUR_MS)).toEqual(["The Studio's GitHub key for acme is refused"]);
  });

  it("keeps no answer about a token that was replaced meanwhile", async () => {
    expiresAt = inDays(2);
    let answer: () => void = () => undefined;
    simulateGithub(context.deps, {
      ...githubOf(context.deps),
      signIn: async () => {
        await new Promise<void>((resolve) => {
          answer = resolve;
        });
        return { login: "octocat", expiresAt };
      },
    });
    saveToken(TOKEN);
    await look();
    saveToken(NEXT);
    answer();
    await new Promise((resolve) => setImmediate(resolve));
    expect(getGithubStatus(context.deps).expiresAt).toBeNull();
  });
});

describe("a GitHub key of the Studio that ends", () => {
  it("is asked about at once, then told of like the panel's own", async () => {
    expiresAt = asGithubWrites(inDays(60)).replace(" ", "T").replace(" UTC", ".000Z");
    const { id } = addGithubKey(context.deps, { owner: "acme", token: TOKEN }, undefined);
    await look();
    await vi.waitFor(() =>
      expect(listGithubKeys(context.deps)).toEqual([expect.objectContaining({ id, valid: true, expiresAt })]),
    );
    await context.advance(47 * DAY_MS);
    expect(await look()).toEqual(["The Studio's GitHub key for acme ends in 13 days"]);
    expect(told[0]?.body).toMatch(/private repositories of acme .* under Settings, Studio\.$/);
    // Asked again by hand, it is the same one.
    await checkGithubKey(context.deps, id);
    expect(await look()).toEqual([]);

    await context.advance(14 * DAY_MS);
    expect(await look()).toEqual(["The Studio's GitHub key for acme has ended"]);
    // Whoever looks then is told that GitHub refuses it, and nobody else has to be.
    takes = false;
    await checkGithubKey(context.deps, id);
    expect(listGithubKeys(context.deps)).toEqual([
      expect.objectContaining({ valid: false, expiresAt: null }),
    ]);
    expect(await lookFor(2 * HOUR_MS)).toEqual([]);
  });

  it("is told of the day after somebody revoked it on GitHub", async () => {
    const { id } = addGithubKey(context.deps, { owner: "acme", token: TOKEN }, undefined);
    await checkGithubKey(context.deps, id);
    takes = false;
    expect(await lookFor(DAY_MS)).toEqual([]);
    expect(await lookFor(2 * HOUR_MS)).toEqual(["The Studio's GitHub key for acme is refused"]);
  });

  it("is told of with the others that hold the same token once it is revoked, whenever they got it", async () => {
    await saveGithubToken(context.deps, TOKEN);
    for (const owner of ["acme", "globex"]) {
      await lookFor(25 * MINUTE_MS);
      const { id } = addGithubKey(context.deps, { owner, token: TOKEN }, undefined);
      await checkGithubKey(context.deps, id);
    }
    await lookFor(2 * HOUR_MS);
    takes = false;
    expect(await lookFor(DAY_MS + 3 * HOUR_MS)).toEqual(["GitHub tokens to replace in 3 places"]);
  });

  it("is told of with the others that hold the same token, or that end on the same day", async () => {
    expiresAt = inDays(60);
    for (const owner of ["acme", "globex", "initech"]) {
      addGithubKey(context.deps, { owner, token: TOKEN }, undefined);
    }
    saveToken(NEXT);
    await look();
    await context.advance(50 * DAY_MS);
    expect(await look()).toEqual(["GitHub tokens to replace in 4 places"]);
    expect(told[0]?.body.split("\n")).toEqual([
      "The panel's GitHub token ends in 10 days: Settings, GitHub",
      "The Studio's GitHub key for acme ends in 10 days: Settings, Studio",
      "The Studio's GitHub key for globex ends in 10 days: Settings, Studio",
      "The Studio's GitHub key for initech ends in 10 days: Settings, Studio",
    ]);
    expect(await look()).toEqual([]);
  });
});
