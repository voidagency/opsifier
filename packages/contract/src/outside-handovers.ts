import { z } from "zod";
import { csvText } from "./csv";
import { outsideVersion } from "./outside-deliveries";
import {
  type OutsideFinding,
  type OutsideState,
  outsideExpectation,
  outsideExpectationKey,
  outsideFinding,
} from "./outside-sites";
import type { OutsideLanguage } from "./outside-words";

/**
 * A version handed over to whoever runs the site, for them to put online by themselves. The panel keeps what they were
 * given: what it brings, how to install it, how to check it and how to go back. Then it looks at the site, as any
 * visitor could, and says whether that version is there. It never goes in, and sends nothing to anybody over there.
 */

/** How many of one site are kept. */
export const MAX_OUTSIDE_HANDOVERS = 50;
/** How long somebody has to install a version before the panel counts it as late, unless told otherwise. */
export const OUTSIDE_HANDOVER_DAYS = 30;

const CONTROL = /[^\P{Cc}\t\n]/u;

/** What stands for a value instead of being one: read from somewhere, left out, or to be filled in. */
const NO_VALUE = String.raw`(?!\\?[$<{*.…[(\`]|\\\n)`;
/** What is typed after the name of a program, up to the next one: a command can go on over several lines. */
const ITS_ARGUMENTS = String.raw`(?=\s)(?:\\\n|[^\n;|&])*?`;
const MYSQL_CLIENT = String.raw`(?<![\w.@-])(?:mysql(?:dump|pump|admin|import|check|show|slap|binlog)?|mariadb(?:-(?:dump|admin|import|check|show|slap|binlog|backup))?|mariabackup)`;
/** `-p3306:3306`, for a container that is called mysql. */
const NO_PORTS = String.raw`(?![\d.]+:\d)`;
const POSTGRES_CLIENT = String.raw`(?<![\w.@-])(?:psql|pg_\w+|pgbench|createdb|dropdb|createuser|dropuser|vacuumdb|reindexdb|clusterdb)`;

/**
 * What gives a secret away in a text, whatever it is for. This document leaves the house: better to ask somebody to
 * write a line another way than to send a password with it.
 */
const SECRETS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\b(?:gh[pousr]_|github_pat_|glpat-|dckr_pat_|ATBB|ATATT|xox[abprs]-|sk-)[A-Za-z0-9_-]{16,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./,
  // An address with somebody's password in it.
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@$<{*]+@/i,
  // A value written out. One that is read from somewhere, or left to fill in, begins with one of these.
  /\b[\w-]*(?:password|passwd|secret|token|api[_-]?key|mot de passe)["']?\s*[=:]\s*["']?(?![$<{*.…[(])[^\s"']{8,}/i,
  // Given to the client of a database, which takes any, however short. Of `-p`, only those of MySQL and MariaDB make a
  // password, and only when it is written against it: alone it has them ask, and for others it is a port or a folder.
  new RegExp(String.raw`${MYSQL_CLIENT}${ITS_ARGUMENTS}[\s"']-p["']?${NO_VALUE}${NO_PORTS}[^\s"']`),
  new RegExp(String.raw`(?:--password|\b(?:PGPASSWORD|MYSQL_PWD))=["']?${NO_VALUE}[^\s"']`),
  new RegExp(String.raw`${POSTGRES_CLIENT}${ITS_ARGUMENTS}\bpassword=["']?${NO_VALUE}[^\s"']`),
];
export const holdsSecret = (text: string): boolean => SECRETS.some((one) => one.test(text));

const prose = (most: number) =>
  z
    .string()
    .transform((text) => text.replace(/\r\n/g, "\n").trim())
    .refine((text) => text !== "", "Required")
    .refine((text) => text.length <= most, "This is too long")
    .refine((text) => !CONTROL.test(text), "This holds characters that can't be typed")
    .refine(
      (text) => !holdsSecret(text),
      "This looks like it holds a secret, and the document leaves this panel",
    );

/** One thing to do over there, in the order it is done. */
export const outsideHandoverStep = z.strictObject({
  text: prose(1000),
  /** What to type, when there is something to type. */
  commands: prose(4000).nullable().default(null),
});

/** One thing to look at once it is installed, and what should be seen. */
export const outsideHandoverCheck = z.strictObject({ gesture: prose(400), expected: prose(400) });

/** Something that shows this version was tried: a report, a picture, a run of tests. */
export const outsideHandoverProof = z.strictObject({
  text: prose(400),
  url: z
    .string()
    .trim()
    .max(512, "This is too long")
    .regex(/^https:\/\/[^\s@]+$/, "Enter a full https address")
    .nullable()
    .default(null),
});

/** What tells from outside that this version is there. A certificate or a name says nothing of a version. */
const SIGNS = new Set(["page", "closed", "redirect", "header"]);
const sign = outsideExpectation.refine(({ kind }) => SIGNS.has(kind), "This says nothing of a version");

/** POST /api/v1/outside-sites/{site}/handovers, and PUT …/{handover}, which replaces all of it. */
export const saveOutsideHandoverRequest = z
  .strictObject({
    version: outsideVersion,
    /** What it changes for whoever uses the site. */
    brings: prose(4000),
    /** A ticket, or anything else that says why. */
    reference: z.string().trim().max(120, "This is too long").nullable().default(null),
    steps: z.array(outsideHandoverStep).min(1, "Say how to install it").max(30, "At most 30"),
    checks: z.array(outsideHandoverCheck).min(1, "Say what to look at afterwards").max(30, "At most 30"),
    /** How to go back. Required: without a way back, nobody should install it. */
    back: prose(4000),
    proofs: z.array(outsideHandoverProof).max(20, "At most 20").default([]),
    /**
     * What is only true of the site once this version is there. None are needed for a site whose own program says
     * which version runs.
     */
    signs: z.array(sign).max(10, "At most 10").default([]),
  })
  .superRefine(({ signs }, context) => {
    const seen = new Set<string>();
    for (const [index, one] of signs.entries()) {
      const key = outsideExpectationKey(one);
      if (seen.has(key)) {
        context.addIssue({ code: "custom", path: ["signs", index], message: "This is expected twice" });
      }
      seen.add(key);
    }
  });
export type SaveOutsideHandoverRequest = z.input<typeof saveOutsideHandoverRequest>;

/**
 * Whether a version is there. `unknown` is its own answer: a site that is down, or that turns the panel away, says
 * nothing of what was installed. `passed` is for one that a version handed over after it has taken the place of.
 */
export const outsideHandoverStanding = z.enum(["installed", "missing", "unknown", "passed"]);
export type OutsideHandoverStanding = z.infer<typeof outsideHandoverStanding>;

export const outsideHandover = z.object({
  id: z.string(),
  version: z.string(),
  brings: z.string(),
  reference: z.string().nullable(),
  steps: z.array(z.object({ text: z.string(), commands: z.string().nullable() })),
  checks: z.array(z.object({ gesture: z.string(), expected: z.string() })),
  back: z.string(),
  proofs: z.array(z.object({ text: z.string(), url: z.string().nullable() })),
  signs: z.array(outsideExpectation),
  /** When somebody said it was given to them, and who said so. Null while it is being written. */
  handedAt: z.iso.datetime().nullable(),
  handedBy: z.string().nullable(),
  /** What the last look said of it. Null before the first. */
  seen: z
    .object({
      at: z.iso.datetime(),
      standing: outsideHandoverStanding,
      /** Which version the program on its server said runs, when that is what told. */
      running: z.string().nullable(),
      findings: z.array(outsideFinding),
    })
    .nullable(),
  /** When it was first seen there. It stays, even if the site goes back to the version before. */
  installedAt: z.iso.datetime().nullable(),
  /** Whether it was given to them longer ago than they have to install it, and is not known to be there. */
  late: z.boolean(),
  changedBy: z.string(),
  changedAt: z.iso.datetime(),
});
export type OutsideHandover = z.infer<typeof outsideHandover>;

/** What the signs of one say together. One that is not there is enough to say it isn't installed. */
export function standingOfSigns(findings: ReadonlyArray<{ state: OutsideState }>): OutsideHandoverStanding {
  if (findings.length === 0 || findings.some(({ state }) => state === "unmeasured")) {
    return findings.some(({ state }) => state === "broken") ? "missing" : "unknown";
  }
  return findings.every(({ state }) => state === "held") ? "installed" : "missing";
}

interface Written
  extends Pick<
    OutsideHandover,
    "version" | "brings" | "reference" | "steps" | "checks" | "back" | "proofs"
  > {}

const WORDS = {
  en: {
    title: (site: string, version: string) => `${site}: installing ${version}`,
    address: "Site",
    reference: "Reference",
    colon: ":",
    brings: "What this version brings",
    steps: "In this order",
    checks: "Checks",
    gesture: "Do this",
    expected: "You should see",
    back: "Going back",
    proofs: "What was tried",
  },
  fr: {
    title: (site: string, version: string) => `${site} : installer ${version}`,
    address: "Site",
    reference: "Référence",
    colon: " :",
    brings: "Ce que cette version apporte",
    steps: "Dans cet ordre",
    checks: "Contrôle",
    gesture: "Geste",
    expected: "Attendu",
    back: "Retour arrière",
    proofs: "Ce qui a été essayé",
  },
} as const satisfies Record<OutsideLanguage, unknown>;
export const outsideHandoverWords = WORDS;

/** In one cell of a table. */
const cell = (text: string): string => text.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, "<br>");

/** A fence longer than any in the commands, so that nothing typed there ends it. */
function fenced(commands: string): string {
  const longest = Math.max(2, ...[...commands.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}sh\n${commands}\n${fence}`;
}

const indented = (text: string): string =>
  text
    .split("\n")
    .map((line) => (line === "" ? "" : `   ${line}`))
    .join("\n");

/** All of it as a text to give to whoever installs it. Nothing in it names this panel. */
export function writeOutsideHandover(
  site: { name: string; host: string },
  handover: Written,
  language: OutsideLanguage,
): string {
  const words = WORDS[language];
  const parts = [
    `# ${words.title(site.name, handover.version)}`,
    [
      `${words.address}${words.colon} https://${site.host}`,
      ...(handover.reference === null ? [] : [`${words.reference}${words.colon} ${handover.reference}`]),
    ].join("  \n"),
    `## ${words.brings}`,
    handover.brings,
    `## ${words.steps}`,
    handover.steps
      .map(({ text, commands }, index) =>
        [
          `${index + 1}. ${indented(text).trimStart()}`,
          ...(commands === null ? [] : [indented(fenced(commands))]),
        ].join("\n\n"),
      )
      .join("\n"),
    `## ${words.checks}`,
    [
      `| ${words.gesture} | ${words.expected} |`,
      "|---|---|",
      ...handover.checks.map(({ gesture, expected }) => `| ${cell(gesture)} | ${cell(expected)} |`),
    ].join("\n"),
    `## ${words.back}`,
    handover.back,
    ...(handover.proofs.length === 0
      ? []
      : [
          `## ${words.proofs}`,
          handover.proofs
            .map(({ text, url }) => `- ${indented(text).trimStart()}${url === null ? "" : ` (<${url}>)`}`)
            .join("\n"),
        ]),
  ];
  return `${parts.join("\n\n")}\n`;
}

const escaped = (text: string): string =>
  text.replace(
    /[&<>"]/g,
    (one) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[one] as string,
  );
const paragraphs = (text: string): string =>
  text
    .split(/\n{2,}/)
    .map((one) => `<p>${escaped(one).replace(/\n/g, "<br>")}</p>`)
    .join("\n");

const STYLE = `body{font:16px/1.5 system-ui,sans-serif;color:#1a1a1a;max-width:46rem;margin:2.5rem auto;padding:0 1.25rem}
h1{font-size:1.6rem;line-height:1.25}h2{font-size:1.1rem;margin-top:2rem}
pre{background:#f4f4f4;border:1px solid #ddd;padding:.75rem;white-space:pre-wrap;overflow-wrap:anywhere;font-size:.85rem}
table{border-collapse:collapse;width:100%}th,td{border:1px solid #ccc;padding:.5rem;text-align:left;vertical-align:top}
li{margin-bottom:.75rem}h2,tr,li{break-inside:avoid}h2{break-after:avoid}@media print{body{margin:0;max-width:none}}`;

/** The same as a page that opens in any browser and prints well. It loads nothing and runs nothing. */
export function outsideHandoverPage(
  site: { name: string; host: string },
  handover: Written,
  language: OutsideLanguage,
): string {
  const words = WORDS[language];
  const title = escaped(words.title(site.name, handover.version));
  const steps = handover.steps.map(
    ({ text, commands }) =>
      `<li>${paragraphs(text)}${commands === null ? "" : `<pre>${escaped(commands)}</pre>`}</li>`,
  );
  const checks = handover.checks.map(
    ({ gesture, expected }) => `<tr><td>${paragraphs(gesture)}</td><td>${paragraphs(expected)}</td></tr>`,
  );
  const proofs = handover.proofs.map(
    ({ text, url }) =>
      `<li>${paragraphs(text)}${url === null ? "" : `<a href="${escaped(url)}">${escaped(url)}</a>`}</li>`,
  );
  return [
    `<!doctype html>\n<html lang="${language}">\n<head>\n<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${title}</title>\n<style>${STYLE}</style>\n</head>\n<body>`,
    `<h1>${title}</h1>`,
    `<p>${words.address}${words.colon} <a href="https://${escaped(site.host)}">https://${escaped(site.host)}</a>${
      handover.reference === null ? "" : `<br>${words.reference}${words.colon} ${escaped(handover.reference)}`
    }</p>`,
    `<h2>${words.brings}</h2>\n${paragraphs(handover.brings)}`,
    `<h2>${words.steps}</h2>\n<ol>\n${steps.join("\n")}\n</ol>`,
    `<h2>${words.checks}</h2>\n<table>\n<tr><th>${words.gesture}</th><th>${words.expected}</th></tr>\n${checks.join("\n")}\n</table>`,
    `<h2>${words.back}</h2>\n${paragraphs(handover.back)}`,
    ...(proofs.length === 0 ? [] : [`<h2>${words.proofs}</h2>\n<ul>\n${proofs.join("\n")}\n</ul>`]),
    "</body>\n</html>\n",
  ].join("\n");
}

/** How it stands, in one sentence, the same on a page, in a terminal and in a message. */
export function describeOutsideHandover(
  { version, handedAt, signs, seen }: Pick<OutsideHandover, "version" | "handedAt" | "signs" | "seen">,
  language: OutsideLanguage,
): string {
  const en = language === "en";
  if (handedAt === null) {
    return en ? `${version} was not handed over yet.` : `${version} n'a pas encore été remise.`;
  }
  switch (seen?.standing) {
    case undefined:
      return en
        ? `${version} was handed over. The site was not looked at since.`
        : `${version} a été remise. Le site n'a pas été regardé depuis.`;
    case "installed":
      return en ? `${version} is online.` : `${version} est en ligne.`;
    case "passed":
      return en
        ? `A version handed over later took the place of ${version}.`
        : `Une version remise plus tard a pris la place de ${version}.`;
    case "missing":
      if (seen?.running != null) {
        return en
          ? `${version} is not online: ${seen.running} is.`
          : `${version} n'est pas en ligne : c'est ${seen.running} qui l'est.`;
      }
      return en ? `${version} is not online.` : `${version} n'est pas en ligne.`;
    case "unknown":
      if (signs.length === 0) {
        return en
          ? `Nothing says what tells ${version} from the version before.`
          : `Rien ne dit à quoi reconnaître ${version}.`;
      }
      return en
        ? `Nobody can tell whether ${version} is online.`
        : `Personne ne peut dire si ${version} est en ligne.`;
  }
}

/** What to read of the signs on a page: those that say it isn't there come first. */
export const byWeight = (findings: readonly OutsideFinding[]): OutsideFinding[] => {
  const weight: Record<OutsideState, number> = { broken: 0, unmeasured: 1, held: 2 };
  return [...findings].sort((one, other) => weight[one.state] - weight[other.state]);
};

/** GET /api/v1/outside-sites/{site}/handovers: the last handed over first, after those still being written. */
export const outsideHandoverList = z.object({ handovers: z.array(outsideHandover) });
export type OutsideHandoverList = z.infer<typeof outsideHandoverList>;

/**
 * POST /api/v1/outside-sites/{site}/handovers/{handover}/handed: it was given to them. A person says so, since nothing
 * in the panel can tell. `at` is for one given to them some time ago.
 */
export const handOverRequest = z.strictObject({ at: z.iso.datetime().nullable().default(null) });
export type HandOverRequest = z.input<typeof handOverRequest>;

/** When all the sites are looked at, once a month, for versions that nobody installed. Nothing is until it is set. */
export const outsideHandoverSettings = z.strictObject({
  /** The day of the month. None later than the 28th, so that each month has it. */
  day: z.number().int().min(1, "At least 1").max(28, "At most 28").nullable(),
  /** How long somebody has to install a version. */
  days: z.number().int().min(1, "At least 1").max(365, "At most 365"),
});
export type OutsideHandoverSettings = z.infer<typeof outsideHandoverSettings>;
export const defaultOutsideHandoverSettings: OutsideHandoverSettings = {
  day: null,
  days: OUTSIDE_HANDOVER_DAYS,
};

/** GET /api/v1/outside-handovers: what was handed over, for every site, the longest ago first. */
export const outsideHandoverTable = z.object({
  settings: outsideHandoverSettings,
  /** When all of them are looked at next. */
  nextAt: z.iso.datetime().nullable(),
  /** The Action that looks at them now. */
  looking: z.string().nullable(),
  handovers: z.array(
    outsideHandover.extend({ site: z.object({ id: z.string(), name: z.string(), host: z.string() }) }),
  ),
});
export type OutsideHandoverTable = z.infer<typeof outsideHandoverTable>;

/** The table for a spreadsheet, one version a line. */
export const outsideHandoverCsv = (
  handovers: OutsideHandoverTable["handovers"],
  language: OutsideLanguage,
): string =>
  csvText(
    ["site", "address", "version", "reference", "handed", "standing", "late", "looked", "first_seen", "says"],
    handovers.map((one) => [
      one.site.name,
      one.site.host,
      one.version,
      one.reference ?? "",
      one.handedAt?.slice(0, 10) ?? "",
      one.seen?.standing ?? "",
      one.late ? "yes" : "no",
      one.seen?.at ?? "",
      one.installedAt ?? "",
      describeOutsideHandover(one, language),
    ]),
  );

/** POST /api/v1/outside-handovers/look: at one site, or at all that were handed something. */
export const lookForHandoversRequest = z.strictObject({
  site: z.string().min(1).max(64).nullable().default(null),
});

export const outsideHandoverPath = z.object({
  site: z.string().min(1).max(64),
  handover: z.string().min(1).max(64),
});
