import { z } from "zod";
import { type OutsideFinding, outsideFinding } from "./outside-sites";

/**
 * New versions for a site that runs on somebody else's server. The panel never goes in there. A small program does
 * it, which the panel writes and a person reads, then puts there: it asks once a minute whether there is something to
 * do. It holds the commands of each step itself. What the panel answers is the name of a step, and a version, or the
 * days whose answers it has to count in the access log.
 */

/** How many deliveries of one site are kept. The oldest go first. */
export const MAX_OUTSIDE_DELIVERIES = 50;
/** Not heard of for this long, the program is taken to be gone: it asks once a minute. */
export const OUTSIDE_SILENCE_SECONDS = 180;
export const MAX_OUTSIDE_STEP = 8192;
/** The line that ends each step in the program, which no step can have in it. */
export const OUTSIDE_STEP_END = "END_OF_STEP";

/**
 * What the program knows how to do. `current` says which version runs, on its last line. `prepare` is what comes
 * before, such as a copy of the database: when it fails, nothing is changed. `deliver` puts a version there, and
 * `back` puts the one before it there again. `logs` prints the access log, whose lines the program only counts.
 */
export const outsideStepNames = ["current", "prepare", "deliver", "back", "logs"] as const;
export const outsideStepName = z.enum(outsideStepNames);
export type OutsideStepName = z.infer<typeof outsideStepName>;

/** A tag, a commit or a date. The steps are given it, so nothing that a shell would read is in it. */
export const OUTSIDE_VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/;
export const outsideVersion = z
  .string()
  .trim()
  .min(1, "Required")
  .max(100, "This is too long")
  .regex(OUTSIDE_VERSION, "Use letters, digits, dots, dashes, pluses and underscores");

/** Which versions may be put there, where `*` stands for anything: `prod-1.*`. */
export const outsideVersions = z
  .string()
  .trim()
  .min(1, "Required")
  .max(100, "This is too long")
  .regex(/^[A-Za-z0-9*][A-Za-z0-9._+*-]*$/, "Write it like a version, with * for anything");

export function isOutsideVersion(versions: string, version: string): boolean {
  if (!OUTSIDE_VERSION.test(version)) {
    return false;
  }
  const [first = "", ...parts] = versions.split("*");
  const last = parts.pop();
  if (last === undefined) {
    return version === first;
  }
  // Each part is looked for once, right after the one before it: many of them take no longer than a few.
  let at = first.length;
  for (const part of parts) {
    const found = version.indexOf(part, at);
    if (found === -1) {
      return false;
    }
    at = found + part.length;
  }
  return version.startsWith(first) && version.endsWith(last) && version.length - last.length >= at;
}

const CONTROL = /[^\P{Cc}\t\n]/u;

/** Commands for `sh`, which stops at the first that fails. They find what they need in `$VERSION` and the like. */
const step = z
  .string()
  .transform((text) => text.replace(/\r\n/g, "\n").trimEnd())
  .refine((text) => text.trim() !== "", "Required")
  .refine((text) => text.length <= MAX_OUTSIDE_STEP, "This is too long")
  .refine((text) => !CONTROL.test(text), "This holds characters that can't be typed")
  .refine((text) => !text.split("\n").includes(OUTSIDE_STEP_END), `No line can be ${OUTSIDE_STEP_END}`);

/** Whether commands make something of the last line that `prepare` wrote. */
export const usesSaved = (commands: string | null): boolean => /\$\{?SAVED\b/.test(commands ?? "");

/** PUT /api/v1/outside-sites/{site}/program */
export const saveOutsideProgramRequest = z.strictObject({
  /** A program puts versions online, counts what the access log says, or does both. */
  steps: z
    .strictObject({
      current: step.nullable().default(null),
      prepare: step.nullable().default(null),
      deliver: step.nullable().default(null),
      /** Null when `deliver`, given the version before, brings it back just as well. */
      back: step.nullable().default(null),
      /** Finds `$FROM` and `$UNTIL`, and may print more than what lies between them. */
      logs: step.nullable().default(null),
    })
    .superRefine(({ logs, ...steps }, { addIssue }) => {
      const refuse = (name: OutsideStepName, message: string) =>
        addIssue({ code: "custom", path: [name], message });
      const { current, prepare, deliver, back } = steps;
      if (logs === null || [current, prepare, deliver, back].some((one) => one !== null)) {
        for (const name of ["current", "deliver"] as const) {
          if (steps[name] === null) {
            refuse(name, "Required");
          }
        }
      }
      for (const name of ["deliver", "back"] as const) {
        if (prepare === null && usesSaved(steps[name])) {
          refuse(name, "$SAVED is what `prepare` says last, and there is no such step");
        }
      }
    }),
  versions: outsideVersions.default("*"),
  /** How long each of them may take, but for `current`, which has a minute. */
  stepMinutes: z.int().min(1, "At least 1 minute").max(60, "At most 60 minutes").default(15),
  /** How long the site gets to be as it was, once a version is there. */
  settleMinutes: z.int().min(0, "0 or more").max(30, "At most 30 minutes").default(5),
});
export type SaveOutsideProgramRequest = z.input<typeof saveOutsideProgramRequest>;

/**
 * `ready` to be asked for something, or why it isn't: it has no key yet, was never heard of, or not for some minutes,
 * is not, to the letter, the one that is written here, or asks from two servers, of which only one would be served.
 */
export const outsideProgramStanding = z.enum([
  "ready",
  "no_key",
  "never_seen",
  "silent",
  "other_program",
  "two_servers",
]);
export type OutsideProgramStanding = z.infer<typeof outsideProgramStanding>;

export const outsideProgramState = z.object({
  standing: outsideProgramStanding,
  /** Whether it puts versions online, and whether it counts what the access log says. */
  delivers: z.boolean(),
  counts: z.boolean(),
  seenAt: z.iso.datetime().nullable(),
  /** What `current` said last, and when. */
  version: z.string().nullable(),
  versionAt: z.iso.datetime().nullable(),
  /** Which versions may be asked for. */
  versions: z.string(),
});
export type OutsideProgramState = z.infer<typeof outsideProgramState>;

export const outsideProgram = z.object({
  steps: z.object({
    current: z.string().nullable(),
    prepare: z.string().nullable(),
    deliver: z.string().nullable(),
    back: z.string().nullable(),
    logs: z.string().nullable(),
  }),
  versions: z.string(),
  stepMinutes: z.int(),
  settleMinutes: z.int(),
  /** The whole program, to be read before it is put there, and the SHA-256 of it that it has to have. */
  text: z.string(),
  digest: z.string(),
  /** The folder it goes in, under the home of the account that runs it, and where it is fetched from over there. */
  folder: z.string(),
  source: z.string(),
  key: z.object({ madeAt: z.iso.datetime(), madeBy: z.string() }).nullable(),
  state: outsideProgramState,
  changedBy: z.string(),
  changedAt: z.iso.datetime(),
});
export type OutsideProgram = z.infer<typeof outsideProgram>;

/** POST /api/v1/outside-sites/{site}/program/key. It is shown once: the panel only keeps what it takes to know it. */
export const outsideProgramKey = z.object({
  /** The whole file, which goes next to the program under the name `key`. */
  text: z.string(),
});
export type OutsideProgramKey = z.infer<typeof outsideProgramKey>;

/** POST /api/v1/outside-sites/{site}/deliveries */
export const outsideDeliveryRequest = z.strictObject({
  version: outsideVersion,
  /** A ticket, or anything else that says why. */
  note: z.string().trim().max(200, "This is too long").nullable().default(null),
});
export type OutsideDeliveryRequest = z.input<typeof outsideDeliveryRequest>;

/**
 * `delivered`: the version is there, and the site is as it was before. `undone`: it did not stay, and the one before
 * it is back. `stopped`: nothing was changed. `stuck`: neither one nor the other, somebody has to look.
 */
export const outsideDeliveryStatus = z.enum(["running", "delivered", "undone", "stopped", "stuck"]);
export type OutsideDeliveryStatus = z.infer<typeof outsideDeliveryStatus>;

/** Why it did not stay, or never began. */
export const outsideDeliveryReason = z.enum([
  "nothing_to_go_by",
  "not_read",
  "not_there",
  "two_servers",
  "version_unknown",
  "same_version",
  "moved_on",
  "prepare_failed",
  "nothing_saved",
  "deliver_failed",
  "other_version",
  "worse",
  "cancelled",
  "no_news",
  "panel_stopped",
]);
export type OutsideDeliveryReason = z.infer<typeof outsideDeliveryReason>;

/** What is wrong with the site, for one that is `stuck`: with the way back, or already with what came before. */
export const outsideDeliveryTrouble = z.enum([
  "left_worse",
  "back_failed",
  "back_version_unknown",
  "back_other_version",
  "still_worse",
  "back_no_news",
]);
export type OutsideDeliveryTrouble = z.infer<typeof outsideDeliveryTrouble>;

export const outsideDelivery = z.object({
  /** That of its Action, whose log holds what the steps said. */
  id: z.string(),
  /** `back`: it undid another one, on demand. */
  kind: z.enum(["deliver", "back"]),
  version: z.string(),
  /** The version that ran before. Null when it is not known, or not yet. */
  previous: z.string().nullable(),
  status: outsideDeliveryStatus,
  reason: outsideDeliveryReason.nullable(),
  trouble: outsideDeliveryTrouble.nullable(),
  /** The values its sentence needs. */
  params: z.record(z.string(), z.union([z.string(), z.number()])),
  /** What was as expected before, and wasn't any more: what decided, or what is still so. */
  worse: z.array(outsideFinding),
  /** What was not as expected before it began either, which it can't be blamed for. */
  already: z.array(outsideFinding),
  steps: z.array(
    z.object({
      step: outsideStepName,
      at: z.iso.datetime(),
      /** Null until it has ended. */
      endedAt: z.iso.datetime().nullable(),
      exitCode: z.int().nullable(),
    }),
  ),
  note: z.string().nullable(),
  askedBy: z.string(),
  at: z.iso.datetime(),
  endedAt: z.iso.datetime().nullable(),
  /** Whether the version before it can be brought back now, with the site as it was then to go by. */
  canGoBack: z.boolean(),
});
export type OutsideDelivery = z.infer<typeof outsideDelivery>;

export const outsideDeliveriesQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(MAX_OUTSIDE_DELIVERIES).default(20),
});

export const outsideDeliveryList = z.object({
  /** Null until somebody writes a program for this site. */
  program: outsideProgramState.nullable(),
  /** The newest first. */
  deliveries: z.array(outsideDelivery),
});
export type OutsideDeliveryList = z.infer<typeof outsideDeliveryList>;

export const outsideDeliveryPath = z.object({ site: z.string().max(64), delivery: z.string().max(64) });

/** Where the program asks, and where it is fetched from, both with its key. */
export const OUTSIDE_TURN_PATH = "/api/v1/outside-programs/turn";
export const OUTSIDE_PROGRAM_PATH = "/api/v1/outside-programs/mine";

/**
 * What a person types on the server of the site, with the account that is to run the steps, once there is a key. It
 * takes the key file, pasted. The program comes under another name, to be read before it runs, even in the place of one
 * that runs already. The cron line is added by hand: a command that writes the whole table again could lose what others
 * have in it.
 */
export const outsideProgramSetup = ({ folder, source }: Pick<OutsideProgram, "folder" | "source">) => ({
  folder: `mkdir -p -m 700 ~/${folder} && cd ~/${folder}`,
  key: "(umask 077 && cat >key)",
  fetch: `curl -q -sSf -K key ${source} -o program.new`,
  read: "less program.new",
  put: "mv program.new program",
  cron: `* * * * * sh "$HOME/${folder}/program" >/dev/null 2>&1`,
});

type Language = "en" | "fr";
type Told = Pick<
  OutsideDelivery,
  "kind" | "version" | "previous" | "status" | "reason" | "trouble" | "params"
> & {
  worse: readonly OutsideFinding[];
};

const REASONS: Record<Language, Record<OutsideDeliveryReason, (told: Told) => string>> = {
  en: {
    nothing_to_go_by: () =>
      "no page of the site was as expected before, so nothing would have told whether it got worse",
    not_read: ({ params }) =>
      params.count === 1
        ? "something that is expected of the site could not be read, and nobody would have known whether it got worse"
        : `${params.count} things that are expected of the site could not be read, and nobody would have known whether they got worse`,
    not_there: () => "the program on its server did not come to ask",
    two_servers: () => "two servers ask with the key of this site, and only one would have had it",
    version_unknown: () => "the program on its server could not say which version runs",
    same_version: ({ version }) => `${version} runs already`,
    moved_on: ({ params }) => `${params.found} runs there now, which another delivery or somebody put there`,
    prepare_failed: (told) => `what comes before a new version ${ending(told, "en")}`,
    nothing_saved: () =>
      "what comes before a new version did not end with the name of what it saved, which a later step needs",
    deliver_failed: (told) => `putting it there ${ending(told, "en")}`,
    other_version: ({ params }) => `${params.found} ran afterwards`,
    worse: ({ worse }) =>
      worse.length === 1
        ? "something that was as expected no longer was"
        : `${worse.length} things that were as expected no longer were`,
    cancelled: () => "somebody stopped it",
    no_news: () => "nothing more was heard of its server",
    panel_stopped: () => "the panel stopped in the middle",
  },
  fr: {
    nothing_to_go_by: () =>
      "aucune page du site n'était comme attendu avant, et rien n'aurait dit s'il s'était dégradé",
    not_read: ({ params }) =>
      params.count === 1
        ? "une chose attendue du site n'a pas pu être lue, et personne n'aurait su si elle s'était dégradée"
        : `${params.count} choses attendues du site n'ont pas pu être lues, et personne n'aurait su si elles s'étaient dégradées`,
    not_there: () => "le programme posé sur son serveur n'est pas venu demander",
    two_servers: () => "deux serveurs demandent avec la clé de ce site, et un seul l'aurait reçue",
    version_unknown: () => "le programme posé sur son serveur n'a pas su dire quelle version tourne",
    same_version: ({ version }) => `${version} tourne déjà`,
    moved_on: ({ params }) =>
      `${params.found} tourne là-bas à présent, posée par une autre livraison ou par quelqu'un`,
    prepare_failed: (told) => `la préparation ${ending(told, "fr")}`,
    nothing_saved: () =>
      "la préparation n'a pas fini par le nom de ce qu'elle a sauvegardé, dont une étape suivante a besoin",
    deliver_failed: (told) => `la mise en place ${ending(told, "fr")}`,
    other_version: ({ params }) => `${params.found} tournait ensuite`,
    worse: ({ worse }) =>
      worse.length === 1
        ? "une chose qui était comme attendu ne l'était plus"
        : `${worse.length} choses qui étaient comme attendu ne l'étaient plus`,
    cancelled: () => "quelqu'un l'a arrêtée",
    no_news: () => "son serveur n'a plus donné de nouvelles",
    panel_stopped: () => "le panneau s'est arrêté au milieu",
  },
};

const TROUBLES: Record<Language, Record<OutsideDeliveryTrouble, (told: Told) => string>> = {
  en: {
    left_worse: () => "Nothing was put online, but the site is not as it was before.",
    back_failed: (told) => `Going back ${ending(told, "en", "backExitCode")}.`,
    back_version_unknown: () => "After going back, nobody could say which version runs.",
    back_other_version: ({ params }) => `After going back, ${params.backFound} ran.`,
    still_worse: ({ params }) => `${params.back} is back, but the site is still not as it was.`,
    back_no_news: () => "Nothing was heard of its server while going back.",
  },
  fr: {
    left_worse: () => "Rien n'a été mis en ligne, mais le site n'est plus comme avant.",
    back_failed: (told) => `Le retour ${ending(told, "fr", "backExitCode")}.`,
    back_version_unknown: () => "Après le retour, personne n'a su dire quelle version tourne.",
    back_other_version: ({ params }) => `Après le retour, ${params.backFound} tournait.`,
    still_worse: ({ params }) => `${params.back} est revenue, mais le site n'est toujours pas comme avant.`,
    back_no_news: () => "Son serveur n'a pas donné de nouvelles pendant le retour.",
  },
};

/** The exit code of a step whose time ran out, which is that of the `timeout` that ends it. */
export const OUTSIDE_OUT_OF_TIME = 124;

function ending({ params }: Told, language: Language, name = "exitCode"): string {
  const exitCode = params[name];
  if (exitCode === OUTSIDE_OUT_OF_TIME) {
    return language === "en"
      ? `was not over after ${params.minutes} min`
      : `n'a pas abouti en ${params.minutes} min`;
  }
  return language === "en" ? `failed, with code ${exitCode}` : `a échoué, avec le code ${exitCode}`;
}

/** One delivery in a sentence or two, for a page, a terminal or a message. */
export function describeOutsideDelivery(told: Told, language: Language): string {
  const { kind, version, previous, status, reason, trouble } = told;
  const why = reason === null ? "" : REASONS[language][reason](told);
  const en = language === "en";
  switch (status) {
    case "running":
      if (kind === "deliver" && reason === null) {
        return en ? `${version} is being put online.` : `${version} est en cours de mise en ligne.`;
      }
      return [
        ...(reason === null
          ? []
          : [en ? `${version} does not stay: ${why}.` : `${version} ne reste pas : ${why}.`]),
        `${kind === "back" ? version : previous} ${en ? "is being brought back" : "est en train de revenir"}.`,
      ].join(" ");
    case "delivered": {
      // It is read long after as well, when another version may have taken its place.
      const what = {
        deliver: en ? "was put online" : "a été mise en ligne",
        back: en ? "was brought back" : "a été ramenée",
      }[kind];
      const instead =
        previous === null ? "" : en ? `, in place of ${previous}` : `, à la place de ${previous}`;
      return `${version} ${what}${instead}.`;
    }
    case "stopped":
      return en ? `Nothing was changed: ${why}.` : `Rien n'a changé : ${why}.`;
    case "undone":
      return en
        ? `${version} did not stay: ${why}. ${previous} is back.`
        : `${version} n'est pas restée : ${why}. ${previous} est revenue.`;
    case "stuck":
      return [
        en ? `${version}: ${why}.` : `${version} : ${why}.`,
        ...(trouble === null ? [] : [TROUBLES[language][trouble](told)]),
        en ? "Look at the site now." : "Allez voir le site maintenant.",
      ].join(" ");
  }
}
