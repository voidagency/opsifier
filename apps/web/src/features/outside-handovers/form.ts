import {
  type OutsideHandover,
  type SaveOutsideHandoverRequest,
  saveOutsideHandoverRequest,
} from "@opsifier/contract";
import type { TFunction } from "i18next";
import {
  type Blocks,
  blocksOf,
  type DraftProblems,
  expectationsOf,
  newKey,
  problemWith,
} from "../outside-sites/form";

interface StepRow {
  key: string;
  text: string;
  commands: string;
}
interface CheckRow {
  key: string;
  gesture: string;
  expected: string;
}
interface ProofRow {
  key: string;
  text: string;
  url: string;
}

/** A version as its form holds it. What it goes without is blank. The blocks are what tells it from the one before. */
export interface HandoverDraft extends Blocks, Record<string, unknown> {
  version: string;
  reference: string;
  brings: string;
  steps: StepRow[];
  checks: CheckRow[];
  back: string;
  proofs: ProofRow[];
}

export const newStep = (): StepRow => ({ key: newKey(), text: "", commands: "" });
export const newCheck = (): CheckRow => ({ key: newKey(), gesture: "", expected: "" });
export const newProof = (): ProofRow => ({ key: newKey(), text: "", url: "" });

/** A new one starts with a step and a check, which it can't go without. */
export const newDraft = (): HandoverDraft => ({
  version: "",
  reference: "",
  brings: "",
  steps: [newStep()],
  checks: [newCheck()],
  back: "",
  proofs: [],
  ...blocksOf([]),
});

export const draftOf = (one: OutsideHandover): HandoverDraft => ({
  version: one.version,
  reference: one.reference ?? "",
  brings: one.brings,
  steps: one.steps.map(({ text, commands }) => ({ key: newKey(), text, commands: commands ?? "" })),
  checks: one.checks.map((check) => ({ key: newKey(), ...check })),
  back: one.back,
  proofs: one.proofs.map(({ text, url }) => ({ key: newKey(), text, url: url ?? "" })),
  ...blocksOf(one.signs),
});

/** The next one is most often installed, checked and undone as this one was. What it brings is its own. */
export const draftAfter = (one: OutsideHandover): HandoverDraft => ({
  ...draftOf({ ...one, signs: [], proofs: [] }),
  version: "",
  reference: "",
  brings: "",
});

const blankIsNull = (text: string): string | null => (text.trim() === "" ? null : text);

/** The rows somebody wrote in, as they are sent. */
const written = <R extends { key: string }>(rows: readonly R[]): R[] =>
  rows.filter(({ key: _, ...texts }) =>
    Object.values(texts).some((text) => blankIsNull(String(text)) !== null),
  );

export const requestOf = (draft: HandoverDraft): SaveOutsideHandoverRequest => ({
  version: draft.version,
  reference: blankIsNull(draft.reference),
  brings: draft.brings,
  steps: written(draft.steps).map(({ text, commands }) => ({ text, commands: blankIsNull(commands) })),
  checks: written(draft.checks).map(({ gesture, expected }) => ({ gesture, expected })),
  back: draft.back,
  proofs: written(draft.proofs).map(({ text, url }) => ({ text, url: blankIsNull(url) })),
  signs: expectationsOf(draft).map(({ expectation }) => expectation),
});

/** What the contract and the panel say in English. */
const WORDS: Readonly<Record<string, string>> = {
  Required: "errors.required",
  "This is too long": "errors.long",
  "This holds characters that can't be typed": "errors.control",
  "This looks like it holds a secret, and the document leaves this panel": "errors.secret",
  "Enter a full https address": "errors.url",
  "Say how to install it": "errors.noStep",
  "Say what to look at afterwards": "errors.noCheck",
  "Use letters, digits, dots, dashes, pluses and underscores": "errors.version",
  "This version was written down already": "errors.versionTaken",
};

const ROWS = ["steps", "checks", "proofs"] as const;

/**
 * Puts each problem where the form shows it, in the reader's language: `back`, or `steps.<key>.text` in a row. They
 * come under the names the API has for them, such as `steps.0.text`, whoever found them.
 */
export function problemsIn(
  draft: HandoverDraft,
  found: Readonly<Record<string, string>>,
  t: TFunction,
): DraftProblems {
  const signs = expectationsOf(draft);
  // What is wrong with a sign is said as it is where a site is described.
  const ofSites = ((key: string, values?: object) =>
    t(key, { ...values, ns: "outside-sites" })) as unknown as TFunction;
  const problems: Record<string, string> = {};
  for (const [field, message] of Object.entries(found)) {
    const [first = "", index, part] = field.split(".");
    const word = WORDS[message];
    const problem = word === undefined ? message : t(word);
    const sign = first === "signs" ? signs[Number(index)] : undefined;
    const block = ROWS.find((name) => name === first);
    const row = block === undefined ? undefined : written<{ key: string }>(draft[block])[Number(index)];
    const [place, said] =
      sign !== undefined
        ? problemWith(sign, part, message, ofSites)
        : row !== undefined
          ? [`${first}.${row.key}.${part}`, problem]
          : [first, index === undefined && word === undefined ? t("errors.tooMany") : problem];
    problems[place] ??= said;
  }
  return problems;
}

/** What keeps a form from being sent. Empty when nothing does. */
export function problemsOf(draft: HandoverDraft, t: TFunction): DraftProblems {
  const { error } = saveOutsideHandoverRequest.safeParse(requestOf(draft));
  // Of several problems with one field, the first says the most: what is blank is not badly written.
  const issues = [...(error?.issues ?? [])].reverse();
  return problemsIn(
    draft,
    Object.fromEntries(issues.map(({ path, message }) => [path.join("."), message])),
    t,
  );
}
