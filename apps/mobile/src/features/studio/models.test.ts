import type { StudioModel } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import {
  adviceOf,
  assertStillAgreed,
  changesModel,
  checksProvider,
  type Destination,
  findReader,
  isSameModel,
  offeredModels,
  startingModel,
  waysOn,
} from "./models";

const t = ((key: string) => key.split(".").at(-1)) as never;

const own: StudioModel = { profile: "own", name: "Qwen3.6-27B", host: "10.0.0.5", private: true };
const cloud: StudioModel = {
  profile: "cloud",
  name: "claude-sonnet-4-5",
  host: "api.example.com",
  private: false,
};

describe("the models a conversation can be given", () => {
  it("are those with a name to ask for them by, each under words of its own", () => {
    const unnamed = { ...own, profile: null };
    const again = { ...cloud, profile: "cloud-2" };
    expect(offeredModels(t, [own, unnamed, cloud]).map(({ label }) => label)).toEqual([
      "Qwen3.6-27B · private",
      "claude-sonnet-4-5 · externalShort",
    ]);
    expect(offeredModels(t, [own, cloud, again]).map(({ label }) => label)).toEqual([
      "Qwen3.6-27B · private",
      "claude-sonnet-4-5 · externalShort · cloud",
      "claude-sonnet-4-5 · externalShort · cloud-2",
    ]);
  });

  it("are the same by what they are and where, not by their name alone", () => {
    expect(isSameModel(own, { ...own })).toBe(true);
    expect(isSameModel(own, { ...own, host: "10.0.0.6" })).toBe(false);
    expect(isSameModel(own, { ...own, name: "Qwen3.6-9B" })).toBe(false);
    expect(isSameModel(own, { ...own, profile: "cloud" })).toBe(false);
    expect(isSameModel(own, null)).toBe(false);
  });

  it("come after a stop with the others first, then the one that stopped", () => {
    const ways = waysOn(offeredModels(t, [own, cloud]), own);
    expect(ways.map(({ model, again }) => [model.profile, again])).toEqual([
      ["cloud", false],
      ["own", true],
    ]);
  });

  it("come with words for what there is: another one, only the same, or none", () => {
    expect(adviceOf(waysOn(offeredModels(t, [own, cloud]), own))).toBe("goOnHere");
    expect(adviceOf(waysOn(offeredModels(t, [cloud]), own))).toBe("goOnHere");
    expect(adviceOf(waysOn(offeredModels(t, [own]), own))).toBe("tryAgainHere");
    expect(adviceOf(waysOn([], own))).toBe("startAgain");
  });
});

describe("the model that reads a message", () => {
  const models = [cloud, own];

  it("is the one an administrator set in a new conversation, or the first there is", () => {
    expect(startingModel({ active: "own", models })).toBe(own);
    expect(startingModel({ active: "gone", models })).toBe(cloud);
    expect(startingModel({ active: null, models: [] })).toBeNull();
    expect(startingModel(undefined)).toBeNull();
  });

  /** A message into a new conversation, to a panel that checks who reads it, unless said otherwise. */
  const to = (destination: Partial<Destination>): Destination => ({
    chosen: null,
    conversation: null,
    checked: true,
    readModels: async () => ({ active: "own", models }),
    readModel: () => Promise.reject(new Error("Nothing had to be asked")),
    ...destination,
  });
  /** To a panel that checks nothing. */
  const unchecked = (destination: Partial<Destination>) => to({ checked: false, ...destination });
  const outside = { ...own, host: "models.example.com", private: false };

  it("is asked for by name in a new conversation, where the panel's own can have changed since", async () => {
    expect(await findReader(unchecked({}))).toEqual({ reader: own, asked: { model: "own" } });
    expect(await findReader(unchecked({ chosen: cloud }))).toEqual({
      reader: cloud,
      asked: { model: "cloud" },
    });
    // An agent that has a model of its own.
    const readModels = async () => ({ active: null, models: [] });
    expect(await findReader(to({ readModels }))).toEqual({ reader: null, asked: {} });
  });

  it("is the conversation's own afterwards, unless the person chose another", async () => {
    const conversation = { model: cloud };
    expect((await findReader(to({ conversation }))).reader).toEqual(cloud);
    expect(await findReader(unchecked({ conversation, chosen: own }))).toEqual({
      reader: own,
      asked: { model: "own" },
    });
  });

  it("is told to a panel that checks it: the provider, or that there is none", async () => {
    const asked = async (destination: Partial<Destination>) => (await findReader(to(destination))).asked;
    expect(await asked({ conversation: { model: own } })).toEqual({ expectedProvider: null });
    expect(await asked({ conversation: { model: cloud } })).toEqual({ expectedProvider: "api.example.com" });
    expect(await asked({})).toEqual({ model: "own", expectedProvider: null });
    expect(await asked({ chosen: cloud, conversation: { model: own } })).toEqual({
      model: "cloud",
      expectedProvider: "api.example.com",
    });
  });

  it("is not taken for the one new conversations start with when nothing says which it is", async () => {
    // The person agreed to whichever it is: there is nothing to hold the panel to.
    expect(await findReader(to({ conversation: { model: null } }))).toEqual({ reader: null, asked: {} });
  });

  it("is asked for again to a panel that doesn't check it, whatever the screen shows", async () => {
    const again: boolean[] = [];
    const readModels = async (isAgain: boolean) => {
      again.push(isAgain);
      // Saved elsewhere since, under its name.
      return { active: "own", models: isAgain ? [cloud, outside] : models };
    };
    expect((await findReader(unchecked({ readModels }))).reader).toEqual(outside);
    expect((await findReader(unchecked({ readModels, chosen: own }))).reader).toEqual(outside);
    expect((await findReader(to({ readModels, chosen: own }))).reader).toEqual(own);
    expect(again).toEqual([true, true, false]);

    const readModel = async () => cloud;
    const conversation = { model: own };
    expect(await findReader(unchecked({ conversation, readModel }))).toEqual({ reader: cloud, asked: {} });
  });

  it("is not known when such a panel can't say it, and never guessed from what the screen shows", async () => {
    const readModels = async () => undefined;
    expect(await findReader(unchecked({ readModels }))).toEqual({ reader: null, asked: {} });
    expect(await findReader(unchecked({ readModels, chosen: own }))).toEqual({
      reader: null,
      asked: { model: "own" },
    });
  });

  it("is left to the panel to refuse once it is gone", async () => {
    const readModels = async () => ({ active: "own", models: [own] });
    expect(await findReader(unchecked({ readModels, chosen: cloud }))).toEqual({
      reader: cloud,
      asked: { model: "cloud" },
    });
  });

  it("is looked at again before each try of a message that waits, as long as the panel doesn't", async () => {
    const now = (reader: StudioModel | null) =>
      unchecked({ conversation: { model: own }, readModel: async () => reader });
    const refused = { code: "studio_provider_changed" };
    await expect(assertStillAgreed(own, now(own))).resolves.toBeUndefined();
    await expect(assertStillAgreed(cloud, now({ ...cloud, name: "another" }))).resolves.toBeUndefined();
    // Nobody has anything to say against a private one.
    await expect(assertStillAgreed(cloud, now(own))).resolves.toBeUndefined();
    await expect(assertStillAgreed(own, now(cloud))).rejects.toMatchObject(refused);
    await expect(assertStillAgreed(cloud, now(outside))).rejects.toMatchObject(refused);
    await expect(assertStillAgreed(own, now(null))).rejects.toMatchObject(refused);
    // They agreed to whichever it is.
    await expect(assertStillAgreed(null, now(cloud))).resolves.toBeUndefined();
    // The panel holds it back by itself: nothing is asked for.
    await expect(assertStillAgreed(own, to({ conversation: { model: own } }))).resolves.toBeUndefined();
  });
});

describe("what a panel does of all this", () => {
  it.each([
    ["0.52.0", false, false],
    ["0.9.12", false, false],
    ["0.53.0", true, false],
    ["0.54.0", true, true],
    ["0.55.1", true, true],
    ["1.0.0", true, true],
    ["", false, false],
    [undefined, false, false],
  ])("is told by its version: %s", (version, changes, checks) => {
    expect([changesModel(version), checksProvider(version)]).toEqual([changes, checks]);
  });
});
