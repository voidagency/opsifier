import { deliveryEnvironments } from "@opsifier/contract";
import { z } from "zod";
import type { DbHandle } from "../../../core/db";
import { getSetting, putSetting } from "../../system/repo";
import { storedAddress } from "../spec";

/**
 * The copies that are taking the place of their original, as this panel has it. Each step is written down
 * before anything is done of it, so that a panel that stops halfway knows what to undo, or to finish.
 */
const SWITCHES_KEY = "registry_switches";

/** One of the two registries: the id it keeps, and what it was called then. */
const party = z.object({ id: z.string(), project: z.string(), service: z.string() });
export type SwitchParty = z.infer<typeof party>;

const storedSwitch = z.object({
  id: z.string(),
  /** The registry that has the place, and the copy that is to have it. */
  from: party,
  to: party,
  /**
   * `fill`: the copy gets what it lacks, and nothing else changes. `hold`: nobody pushes to the first any
   * more. `pass`: its addresses go to the second. Up to there, what was done is undone. `promote`: the place
   * is the second's, once it says that it knows. `admit`: it does, and people can push to it. `close`: all
   * that is left is that the one without the place becomes a copy.
   */
  step: z.enum(["fill", "hold", "pass", "promote", "admit", "close"]),
  /** Which of the two is left without the place, known from the last step on. */
  loser: z.enum(["from", "to"]).default("from"),
  /** It was asked for although the first does not answer. */
  isLost: z.boolean(),
  /** What the first answers on. None until they are about to go. */
  addresses: z.array(storedAddress).default([]),
  /**
   * What was said of the second before it took a place in production, null when nobody had spoken of it. Left
   * out when nothing was changed about that.
   */
  saidBefore: z
    .object({
      serviceId: z.string(),
      projectName: z.string(),
      environment: z.enum(deliveryEnvironments),
      changedBy: z.string().nullable(),
      changedAt: z.coerce.date(),
    })
    .nullable()
    .optional(),
  actionId: z.string().nullable().default(null),
});
export type StoredSwitch = z.infer<typeof storedSwitch>;

export function listSwitches(db: DbHandle): StoredSwitch[] {
  const parsed = z.array(storedSwitch).safeParse(getSetting(db, SWITCHES_KEY));
  return parsed.success ? parsed.data : [];
}

export const findSwitch = (db: DbHandle, id: string): StoredSwitch | undefined =>
  listSwitches(db).find((one) => one.id === id);

export function saveSwitch(db: DbHandle, now: Date, changed: StoredSwitch): StoredSwitch {
  putSetting(db, SWITCHES_KEY, [...listSwitches(db).filter(({ id }) => id !== changed.id), changed], now);
  return changed;
}

export const dropSwitch = (db: DbHandle, now: Date, id: string): void =>
  putSetting(
    db,
    SWITCHES_KEY,
    listSwitches(db).filter((one) => one.id !== id),
    now,
  );

/** Whether it is still to be known which of the two has the place in the end. */
export const isOpen = ({ step }: Pick<StoredSwitch, "step">): boolean => step !== "close";

/** The one under way that a registry is part of, on either side. */
export const openSwitchOf = (db: DbHandle, registry: string): StoredSwitch | undefined =>
  listSwitches(db).find((one) => isOpen(one) && (one.from.id === registry || one.to.id === registry));

/**
 * Whether a registry changes places with another at this moment. Then neither has all that makes one the
 * original: its addresses go first, and whom it lets in is only taken over after that.
 */
export function isChangingPlaces(db: DbHandle, registry: string): boolean {
  const step = openSwitchOf(db, registry)?.step;
  return step === "pass" || step === "promote";
}

/**
 * The registries whose names still lead to this panel's server while its proxy does not yet pass them on, or
 * no longer does. Their servers are told all the same: they would ask for certificates they can't be given.
 */
export const passingBy = ({ step, loser, from, to }: StoredSwitch): SwitchParty[] => {
  switch (step) {
    case "fill":
    case "hold":
      return [];
    case "pass":
      return [from, to];
    case "promote":
    case "admit":
      return [from];
    case "close":
      return [loser === "from" ? from : to];
  }
};
