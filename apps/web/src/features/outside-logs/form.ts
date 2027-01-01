import {
  dateThere,
  MAX_OUTSIDE_LOG_DAYS,
  MAX_OUTSIDE_LOG_PATHS,
  type OutsideLogRequest,
  outsideLogRequest,
} from "@opsifier/contract";
import type { TFunction } from "i18next";
import type { FieldErrors } from "../../lib/forms";
import { refusalOf } from "../outside-deliveries/form";

/** What to count, as its form holds it, each part under the name the API has for it. Addresses are one a line. */
export type CountDraft = Record<"from" | "until" | "timeZone" | "paths" | "agent" | "note", string>;

const DAY_MS = 86_400_000;

export const browserTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Yesterday, for whoever is asking: the last day that is over, and the one a log is most often asked about. */
export function firstDraft(now = Date.now(), timeZone = browserTimeZone()): CountDraft {
  const yesterday = dateThere(now - DAY_MS, timeZone);
  return { from: yesterday, until: yesterday, timeZone, paths: "", agent: "", note: "" };
}

/** With another first day, the last one follows when they were the same: most often, one day is wanted. */
export const withFirstDay = (draft: CountDraft, from: string): Partial<CountDraft> =>
  draft.until === draft.from || draft.until < from ? { from, until: from } : { from };

const blankIsNull = (text: string): string | null => (text.trim() === "" ? null : text);

const linesOf = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

export const requestOf = ({ from, until, timeZone, paths, agent, note }: CountDraft): OutsideLogRequest => ({
  from,
  until,
  timeZone,
  paths: linesOf(paths),
  agent: blankIsNull(agent),
  note: blankIsNull(note),
});

/** What the contract and the panel say in English, by what it is about. Anything else has one sentence a field. */
const WORDS: Readonly<Record<string, string>> = {
  "This has to come after the start": "problems.backwards",
  [`At most ${MAX_OUTSIDE_LOG_DAYS} days`]: "problems.tooLong",
  "This is yet to come": "problems.ahead",
  "Leave out the ? and what follows it, which is never read": "problems.query",
  "A * only goes at the end, after a /": "problems.star",
  "This is there twice": "problems.twice",
  [`At most ${MAX_OUTSIDE_LOG_PATHS}`]: "problems.paths",
};

type Field = keyof CountDraft;

/** The field of the form that holds it: `paths.3` is the fourth line of one. */
const fieldOf = (name: string): Field => name.split(".")[0] as Field;

function inWords(name: string, message: string, t: TFunction): string {
  const [field = "", index] = name.split(".");
  const problem = t(WORDS[message] ?? (index === undefined ? `problems.${field}` : "problems.path"), {
    days: MAX_OUTSIDE_LOG_DAYS,
    count: MAX_OUTSIDE_LOG_PATHS,
  });
  return index === undefined ? problem : t("problems.line", { line: Number(index) + 1, problem });
}

/** What keeps a count from being asked for. Empty when nothing does. */
export function problemsOf(draft: CountDraft, t: TFunction): FieldErrors<Field> {
  const problems: FieldErrors<Field> = {};
  for (const { path, message } of outsideLogRequest.safeParse(requestOf(draft)).error?.issues ?? []) {
    const name = path.join(".");
    problems[fieldOf(name)] ??= inWords(name, message, t);
  }
  return problems;
}

/** What the panel has against it, in the reader's language. */
export const countRefusal = (failure: unknown, t: TFunction): unknown =>
  refusalOf(failure, (name, message) => inWords(name, message, t));
