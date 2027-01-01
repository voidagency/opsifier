import {
  isOutsideVersion,
  MAX_OUTSIDE_STEP,
  OUTSIDE_STEP_END,
  type OutsideDeliveryRequest,
  type OutsideProgram,
  type OutsideStepName,
  outsideDeliveryRequest,
  type SaveOutsideProgramRequest,
  saveOutsideProgramRequest,
} from "@opsifier/contract";
import type { TFunction } from "i18next";
import { ApiError, isApiError } from "../../lib/api";
import type { FieldErrors } from "../../lib/forms";

/** A program as its form holds it, each part under the name the API has for it. A step it goes without is blank. */
export type ProgramDraft = Record<
  `steps.${OutsideStepName}` | "versions" | "stepMinutes" | "settleMinutes",
  string
>;

/** What the form of a program nobody has written yet starts from. */
const NEW = { versions: "*", stepMinutes: 15, settleMinutes: 5 } as const;

export function draftOf(program: OutsideProgram | null): ProgramDraft {
  const { versions, stepMinutes, settleMinutes } = program ?? NEW;
  return {
    "steps.current": program?.steps.current ?? "",
    "steps.prepare": program?.steps.prepare ?? "",
    "steps.deliver": program?.steps.deliver ?? "",
    "steps.back": program?.steps.back ?? "",
    "steps.logs": program?.steps.logs ?? "",
    versions,
    stepMinutes: String(stepMinutes),
    settleMinutes: String(settleMinutes),
  };
}

/** Those that put a version online. */
export const deliverySteps = ["current", "prepare", "deliver", "back"] as const satisfies OutsideStepName[];

/** Whether a program only counts what the log says, and has nothing to say of versions. */
export const onlyCounts = (draft: ProgramDraft): boolean =>
  draft["steps.logs"].trim() !== "" && deliverySteps.every((step) => draft[`steps.${step}`].trim() === "");

const blankIsNull = (text: string): string | null => (text.trim() === "" ? null : text);
/** A blank is no number, where `Number` would make it zero. */
const numberOf = (text: string): number => (text.trim() === "" ? Number.NaN : Number(text));

export const requestOf = (draft: ProgramDraft): SaveOutsideProgramRequest => ({
  steps: {
    current: blankIsNull(draft["steps.current"]),
    prepare: blankIsNull(draft["steps.prepare"]),
    deliver: blankIsNull(draft["steps.deliver"]),
    back: blankIsNull(draft["steps.back"]),
    logs: blankIsNull(draft["steps.logs"]),
  },
  versions: draft.versions,
  stepMinutes: numberOf(draft.stepMinutes),
  settleMinutes: numberOf(draft.settleMinutes),
});

type Fields = Readonly<Record<string, string>>;

/** The sentence for each field that only has one. */
const FIELD_WORDS: Fields = {
  versions: "problems.versions",
  stepMinutes: "problems.stepMinutes",
  settleMinutes: "problems.settleMinutes",
};

/** A step can be wrong in several ways, which the contract tells in English. */
const STEP_WORDS: Fields = {
  Required: "problems.required",
  "This is too long": "problems.long",
  "This holds characters that can't be typed": "problems.control",
  [`No line can be ${OUTSIDE_STEP_END}`]: "problems.end",
  "$SAVED is what `prepare` says last, and there is no such step": "problems.saved",
};

const programProblem = (field: string, message: string, t: TFunction): string => {
  const key = FIELD_WORDS[field] ?? STEP_WORDS[message];
  return key === undefined ? message : t(key, { max: MAX_OUTSIDE_STEP, end: OUTSIDE_STEP_END });
};

interface Issue {
  path: readonly PropertyKey[];
  message: string;
}

/** The first problem of each field, in the reader's language. */
function inWords<K extends string>(
  issues: readonly Issue[],
  say: (field: string, message: string) => string,
): FieldErrors<K> {
  const problems: FieldErrors<K> = {};
  for (const { path, message } of issues) {
    const field = path.join(".") as K;
    problems[field] ??= say(field, message);
  }
  return problems;
}

/** What keeps a program from being saved. Empty when nothing does. */
export const problemsOf = (draft: ProgramDraft, t: TFunction): FieldErrors<keyof ProgramDraft> =>
  inWords(saveOutsideProgramRequest.safeParse(requestOf(draft)).error?.issues ?? [], (field, message) =>
    programProblem(field, message, t),
  );

/** The same refusal, with what the panel says of each field put in the reader's language. */
export function refusalOf(failure: unknown, say: (field: string, message: string) => string): unknown {
  if (!isApiError(failure)) {
    return failure;
  }
  const { status, code, message, fields, params } = failure;
  const said = Object.entries(fields).map(([field, problem]) => [field, say(field, problem)]);
  return new ApiError(status, code, message, Object.fromEntries(said), params);
}

export const programRefusal = (failure: unknown, t: TFunction): unknown =>
  refusalOf(failure, (field, message) => programProblem(field, message, t));

export type DeliveryDraft = { version: string; note: string };

export const deliveryOf = ({ version, note }: DeliveryDraft): OutsideDeliveryRequest => ({
  version,
  note: blankIsNull(note),
});

/** What keeps a version from being asked for, `versions` being those that the program allows. */
export function deliveryProblems(
  draft: DeliveryDraft,
  versions: string,
  t: TFunction,
): FieldErrors<keyof DeliveryDraft> {
  const { data, error } = outsideDeliveryRequest.safeParse(deliveryOf(draft));
  if (data !== undefined) {
    return isOutsideVersion(versions, data.version)
      ? {}
      : { version: t("problems.notAllowed", { versions }) };
  }
  return inWords(error.issues, (field) =>
    t(
      field === "note"
        ? "problems.note"
        : draft.version.trim() === ""
          ? "problems.blank"
          : "problems.version",
    ),
  );
}
