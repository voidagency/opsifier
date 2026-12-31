import {
  outsideProvider,
  type StudioMessageRequest,
  type StudioModel,
  type StudioModels,
} from "@opsifier/contract";
import type { Translate } from "../../i18n/I18nProvider";

/** A model the agent server has a name for: one a conversation can be given, under words no other one has. */
export interface OfferedModel extends StudioModel {
  profile: string;
  label: string;
}

export function offeredModels(t: Translate, models: readonly StudioModel[]): OfferedModel[] {
  const offered = models.flatMap((model) => {
    const where = t(model.private ? "studio.model.private" : "studio.model.externalShort");
    return model.profile === null
      ? []
      : [{ ...model, profile: model.profile, label: `${model.name} · ${where}` }];
  });
  // Only the name an administrator gave them tells apart one model saved twice, such as with two keys.
  return offered.map((model) =>
    offered.some((other) => other !== model && other.label === model.label)
      ? { ...model, label: `${model.label} · ${model.profile}` }
      : model,
  );
}

/**
 * Whether both are one model at one place. The name an administrator saved it under is not enough: a project's own
 * agent server can still work with what that name stood for before, somewhere else.
 */
export const isSameModel = (one: StudioModel, other: StudioModel | null): boolean =>
  one.profile === other?.profile && one.name === other.name && one.host === other.host;

/** The model a new conversation starts with: the one an administrator set, or else the first there is. */
export const startingModel = (models: StudioModels | null | undefined): StudioModel | null =>
  models?.models.find(({ profile }) => profile === models.active) ?? models?.models[0] ?? null;

/** Where a message goes, and how to know today which model reads it there. */
export interface Destination {
  /** The person's choice, when they made one. */
  chosen: StudioModel | null;
  /** The conversation it goes into, as the screen shows it. Null for a new one. */
  conversation: { model: StudioModel | null } | null;
  /** Whether the panel sends nothing to another provider than the person was told of, see `checksProvider`. */
  checked: boolean;
  /** The models there are, as the screen shows them, or asked for again. Undefined when they can't be read. */
  readModels: (again: boolean) => Promise<StudioModels | undefined>;
  /** The model that conversation works with, asked for again. */
  readModel: () => Promise<StudioModel | null>;
}

/**
 * Which model reads a message, and what the panel is asked for so that no other does. The person's choice first;
 * without one, a conversation goes on with its own, and a new one starts with the one the screen shows. That one is
 * named too: what the panel starts a conversation with by itself can have changed since the screen read it.
 *
 * What the screen shows is enough for a panel that checks it. An earlier one is asked again, since somebody can have
 * changed it. The reader is null when nothing says which it is.
 */
export async function findReader({
  chosen,
  conversation,
  checked,
  readModels,
  readModel,
}: Destination): Promise<{
  reader: StudioModel | null;
  asked: Pick<StudioMessageRequest, "model" | "expectedProvider">;
}> {
  if (chosen === null && conversation !== null) {
    const reader = checked ? conversation.model : await readModel();
    return { reader, asked: checked && reader !== null ? { expectedProvider: outsideProvider(reader) } : {} };
  }
  const models = await readModels(!checked);
  const named = chosen ?? startingModel(models);
  // Under its name another one can be saved by now. One that is gone is for the panel to refuse.
  const saved = models?.models.find(({ profile }) => profile === named?.profile);
  const reader = saved ?? (checked || models !== undefined ? named : null);
  return {
    reader,
    asked: {
      ...(named === null || named.profile === null ? {} : { model: named.profile }),
      ...(checked && reader !== null ? { expectedProvider: outsideProvider(reader) } : {}),
    },
  };
}

/** What a panel answers when another provider would read a message than the one its sender was told of. */
export const PROVIDER_CHANGED = "studio_provider_changed";

/**
 * Refuses, in the place of a panel that does not check it, a message that another provider would read by now than the
 * one the person agreed to. `agreed` is the model they were told of, null when nothing said which it was.
 */
export async function assertStillAgreed(agreed: StudioModel | null, destination: Destination): Promise<void> {
  // They agreed to whichever provider it is, or the panel sees to it.
  if (agreed === null || destination.checked) {
    return;
  }
  const { reader } = await findReader(destination);
  const provider = reader === null ? undefined : outsideProvider(reader);
  if (provider !== null && provider !== outsideProvider(agreed)) {
    throw Object.assign(new Error("Another provider would read this message."), { code: PROVIDER_CHANGED });
  }
}

/** The ways on from a stop: the others first, then its own, which may answer again by now. */
export function waysOn(
  models: readonly OfferedModel[],
  own: StudioModel | null,
): Array<{ model: OfferedModel; again: boolean }> {
  const ways = models.map((model) => ({ model, again: isSameModel(model, own) }));
  return [...ways.filter(({ again }) => !again), ...ways.filter(({ again }) => again)];
}

/** What to say of those ways: another model, only the same one, or a new conversation when there is none. */
export function adviceOf(ways: ReturnType<typeof waysOn>): "goOnHere" | "tryAgainHere" | "startAgain" {
  if (ways.length === 0) {
    return "startAgain";
  }
  return ways.some(({ again }) => !again) ? "goOnHere" : "tryAgainHere";
}

/** Whether a panel has what came with 0.`minor`. Not as long as nothing says which version it is. */
function isSince(minor: number, version: string | undefined): boolean {
  const [major = 0, itsMinor = 0] = (version ?? "").split(".").map(Number);
  return major > 0 || itsMinor >= minor;
}

/**
 * Whether a panel of this version gives a conversation under way another model. One before 0.53.0 leaves the model
 * out of the message without a word, and the conversation goes on with the one it had.
 */
export const changesModel = (version: string | undefined): boolean => isSince(53, version);

/**
 * Whether a panel of this version holds back a message that another provider would read than the person was told of.
 * One before 0.54.0 takes no word of who that is.
 */
export const checksProvider = (version: string | undefined): boolean => isSince(54, version);
