import type { StudioEvent, StudioModel } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AppDeps } from "../../core/context";
import { createTestContext, type TestContext } from "../../testing/harness";
import { AlertBook } from "../alerts/book";
import { watch } from "../alerts/service";
import { isAnyModelSilent, keepSavedModels, noteTurn, noteTurnsRead } from "./model-watch";
import { writeStudioSettings } from "./settings";

/** Who hears that a model of the Studio no longer answers, and how often. */

const MINUTE_MS = 60_000;
const DAY = 24 * 60;

const GATEWAY: StudioModel = {
  profile: "team",
  name: "Qwen3.6-27B",
  host: "models.example.com",
  private: false,
};
const OTHER: StudioModel = { profile: "own", name: "Qwen3.6-27B", host: "10.0.0.5", private: true };

const GONE = "litellm.ServiceUnavailableError: OpenAIException - no available server";

let context: TestContext;
let sequence = 0;

beforeEach(async () => {
  context = await createTestContext();
  turnStudio(true);
});
afterEach(() => context.close());

const turnStudio = (enabled: boolean) =>
  writeStudioSettings(context.deps, { enabled, agent: null, previewSignIn: false, agentPerProject: false });

/** As the agent server writes them: in UTC, without saying so. */
const event = (fields: object, minutesAgo = 0): StudioEvent =>
  ({
    id: `event-${++sequence}`,
    timestamp: new Date(context.deps.now() - minutesAgo * MINUTE_MS).toISOString().replace("Z", "000"),
    ...fields,
  }) as StudioEvent;
const answer = (minutesAgo = 0) =>
  event({ kind: "message", role: "agent", text: "...", images: [], suggestions: [] }, minutesAgo);
const stopped = (text = GONE, minutesAgo = 0) => event({ kind: "error", text }, minutesAgo);
const step = () => event({ kind: "action", tool: "terminal", summary: "Run the tests" });

/** What the agent said and did after a message, and the model it did it with. */
const turn = (
  events: StudioEvent[],
  model: StudioModel | null = GATEWAY,
  deps: AppDeps = context.deps,
  conversation = "first",
) => noteTurn(deps, { conversation, projectName: "shop", events, model });

/** Looks once a minute, as the panel does, and gathers what it says of the Studio's models. */
class Watcher {
  private readonly book: AlertBook;

  constructor(
    private readonly deps: AppDeps = context.deps,
    read = true,
  ) {
    this.book = new AlertBook(deps);
    if (read) {
      noteTurnsRead(deps);
    }
  }

  async look(minutes: number): Promise<string[]> {
    const told: string[] = [];
    for (let minute = 0; minute < minutes; minute += 1) {
      context.advance(MINUTE_MS);
      await watch(this.deps, this.book, ({ name, title, body }) => {
        if (title.includes("Studio")) {
          told.push(`${name}: ${title}\n${body}`);
        }
      });
    }
    return told;
  }
}

const SILENT = [
  "serviceDown: The Studio's model Qwen3.6-27B does not answer",
  "It stopped a conversation of shop, and has answered nobody since. It is saved as team, at models.example.com.",
  "Conversations can go on with another model. Look at this one in the panel, under Settings, Studio.",
].join("\n");

describe("a model of the Studio that no longer answers", () => {
  it("is told of once, ten minutes after it stopped somebody, then once it answers again", async () => {
    const watcher = new Watcher();
    turn([stopped()]);
    expect(await watcher.look(9)).toEqual([]);
    expect(await watcher.look(3)).toEqual([SILENT]);

    // It stops everybody else as well.
    turn([stopped()]);
    expect(await watcher.look(3 * 60)).toEqual([]);

    turn([answer()]);
    expect(await watcher.look(5)).toEqual([
      "serviceDown: The Studio's model Qwen3.6-27B answers again\nThis lasted 3 hours.",
    ]);
    expect(await watcher.look(60)).toEqual([]);
  });

  it("is told of when it stopped the agent in the middle of its work", async () => {
    const watcher = new Watcher();
    const before = event({ kind: "action", tool: "terminal", summary: "Run the tests" }, 2);
    turn([{ ...answer(), timestamp: "one day" }, before, stopped()]);
    expect(await watcher.look(12)).toEqual([SILENT]);
  });

  it.each([
    ["an answer", () => answer()],
    ["a step of the agent", step],
  ])("is not told of when %s comes meanwhile", async (_name, comes) => {
    const watcher = new Watcher();
    turn([stopped()]);
    await watcher.look(4);
    turn([comes()]);
    expect(await watcher.look(60)).toEqual([]);
  });

  it("is told of ten minutes after its last answer, when it answers once in between", async () => {
    const watcher = new Watcher();
    turn([stopped()]);
    await watcher.look(8);
    turn([answer()]);
    await watcher.look(1);
    turn([stopped()]);
    expect(await watcher.look(7)).toEqual([]);
    expect(await watcher.look(4)).toEqual([SILENT]);
  });

  it.each([
    ["the same model somewhere else", OTHER],
    ["the same model saved with another key", { ...GATEWAY, profile: "spare" }],
    ["another model there", { ...GATEWAY, name: "Qwen4-35B-A3B" }],
  ])("is told of when it is %s that answers", async (_name, another) => {
    const watcher = new Watcher();
    turn([stopped()]);
    await watcher.look(2);
    turn([answer()], another);
    expect(await watcher.look(60)).toEqual([SILENT]);
  });

  it("is not told of for a stop found long after it happened", async () => {
    const watcher = new Watcher();
    turn([stopped(GONE, 59)]);
    expect(await watcher.look(60)).toEqual([]);
  });

  it("is not told of when the agent stopped for a reason of its own, nor when nothing says which it is", async () => {
    const watcher = new Watcher();
    turn([]);
    turn([stopped("The agent took too many steps")]);
    turn([stopped()], null);
    // Not one of the saved models, where an administrator would look.
    turn([stopped()], { ...GATEWAY, profile: null });
    turn([{ ...stopped(), timestamp: "one day" }]);
    expect(await watcher.look(60)).toEqual([]);
  });

  describe("that takes what it is asked and never answers", () => {
    const SLOW = "litellm.Timeout: timed out after 900 seconds";
    const waits = (conversation: string, before: StudioEvent[] = []) =>
      turn([...before, stopped(SLOW)], GATEWAY, context.deps, conversation);

    it("is told of once two conversations waited in vain", async () => {
      const watcher = new Watcher();
      waits("first");
      // One long conversation can be too much for it, however often it is tried again.
      expect(await watcher.look(30)).toEqual([]);
      waits("first");
      expect(await watcher.look(30)).toEqual([]);
      waits("second");
      expect(await watcher.look(9)).toEqual([]);
      expect(await watcher.look(60)).toEqual([SILENT]);
    });

    it("is not told of when it answered somebody between the two", async () => {
      const watcher = new Watcher();
      waits("first");
      await watcher.look(5);
      turn([answer()], GATEWAY, context.deps, "third");
      await watcher.look(5);
      waits("second");
      expect(await watcher.look(60)).toEqual([]);
    });

    it("is not told of when it did answer the second for a while", async () => {
      const watcher = new Watcher();
      waits("first");
      await watcher.look(5);
      waits("second", [step()]);
      expect(await watcher.look(60)).toEqual([]);
    });

    it("is told of whatever it had answered them before", async () => {
      const watcher = new Watcher();
      const before = step();
      await watcher.look(30);
      waits("first", [before]);
      await watcher.look(5);
      waits("second");
      expect(await watcher.look(60)).toEqual([SILENT]);
    });
  });

  it("is told of once all the same when the panel starts again meanwhile", async () => {
    turn([stopped()]);
    expect(await new Watcher().look(12)).toEqual([SILENT]);

    const { deps } = await context.restart();
    const watcher = new Watcher(deps);
    expect(await watcher.look(30)).toEqual([]);
    // What it answered before that says nothing of it now.
    turn([answer(120)], GATEWAY, deps);
    expect(await watcher.look(30)).toEqual([]);
    turn([stopped()], GATEWAY, deps);
    expect(await watcher.look(30)).toEqual([]);
    turn([answer()], GATEWAY, deps);
    expect(await watcher.look(5)).toEqual([expect.stringContaining("answers again")]);
  });

  it("is still silent after the panel starts again, when it had only answered once in between", async () => {
    turn([stopped()]);
    const before = new Watcher();
    await before.look(3);
    const once = [answer(), stopped()];
    context.advance(MINUTE_MS);
    const again = stopped();
    turn([...once, again]);
    expect(await before.look(14)).toEqual([SILENT]);
    context.advance(20 * MINUTE_MS);

    const { deps } = await context.restart();
    const watcher = new Watcher(deps);
    // The same turn, looked at again: its last stop is an old one by now.
    turn([...once, again], GATEWAY, deps);
    expect(await watcher.look(30)).toEqual([]);
    turn([answer()], GATEWAY, deps);
    expect(await watcher.look(5)).toEqual([expect.stringContaining("answers again")]);
  });

  it("is not told of by a panel that has only just started, before it has looked at the turns", async () => {
    turn([stopped()]);
    expect(await new Watcher().look(4)).toEqual([]);

    const { deps } = await context.restart();
    context.advance(20 * MINUTE_MS);
    const watcher = new Watcher(deps, false);
    expect(await watcher.look(3)).toEqual([]);
    // It answered while the panel was away.
    turn([answer(10)], GATEWAY, deps);
    noteTurnsRead(deps);
    expect(await watcher.look(60)).toEqual([]);
  });

  it("is forgotten without a word once it is not saved any more, or saved at another address", async () => {
    const watcher = new Watcher();
    turn([stopped()]);
    turn([stopped()], OTHER);
    await watcher.look(2);
    expect(isAnyModelSilent(context.deps)).toBe(true);
    keepSavedModels(context.deps, [{ ...GATEWAY, host: "new.example.com" }, OTHER]);
    expect(await watcher.look(60)).toEqual([expect.stringContaining("at 10.0.0.5")]);

    // Told already: what replaced it is not the same model answering again.
    keepSavedModels(context.deps, [GATEWAY]);
    expect(isAnyModelSilent(context.deps)).toBe(false);
    expect(await watcher.look(60)).toEqual([]);
  });

  it("is told of when the panel starts again before that was due", async () => {
    turn([stopped()]);
    expect(await new Watcher().look(4)).toEqual([]);

    const { deps } = await context.restart();
    // It no longer knows whose conversation that was.
    expect(await new Watcher(deps).look(30)).toEqual([SILENT.replace(" of shop", "")]);
  });

  it("goes by whatever name it was given, also after the panel starts again", async () => {
    const odd: StudioModel = { profile: "l'été / 100 %", name: "Qwen 4", host: null, private: false };
    turn([stopped()], odd);
    const told = SILENT.replace("Qwen3.6-27B", "Qwen 4").replace(
      "team, at models.example.com",
      odd.profile ?? "",
    );
    expect(await new Watcher().look(4)).toEqual([]);
    const { deps } = await context.restart();
    expect(await new Watcher(deps).look(30)).toEqual([told.replace(" of shop", "")]);
  });

  it("is forgotten without a word when nobody asks it anything for a week, or with the Studio", async () => {
    const watcher = new Watcher();
    turn([stopped()]);
    expect(await watcher.look(12)).toEqual([SILENT]);
    context.advance(8 * DAY * MINUTE_MS);
    expect(await watcher.look(5)).toEqual([]);
    // It is a new trouble by now.
    turn([stopped()]);
    expect(await watcher.look(12)).toEqual([SILENT]);

    turnStudio(false);
    expect(await watcher.look(5)).toEqual([]);
    turnStudio(true);
    expect(await watcher.look(60)).toEqual([]);
    turn([answer()]);
    expect(await watcher.look(5)).toEqual([]);
  });
});
