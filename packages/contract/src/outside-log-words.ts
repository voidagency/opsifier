import { csvText } from "./csv";
import { OUTSIDE_OUT_OF_TIME } from "./outside-deliveries";
import {
  addAnswers,
  codesOf,
  type OutsideAnswers,
  type OutsideLogCount,
  type OutsideLogReason,
} from "./outside-logs";
import type { OutsideLanguage } from "./outside-words";

/** What a page, a terminal and a table say of a count, the same way and in the language of whoever reads it. */

type Told = Pick<OutsideLogCount, "status" | "reason" | "params" | "numbers">;

const HOUR_MS = 3_600_000;
/** How many days without a line are named. */
const NAMED_DAYS = 5;

const isFrench = (language: OutsideLanguage): boolean => language === "fr";
const locale = (language: OutsideLanguage): string => (isFrench(language) ? "fr-FR" : "en-GB");

export const outsideLogNumber = (value: number, language: OutsideLanguage): string =>
  new Intl.NumberFormat(locale(language)).format(value);

/** A date as it is written: the first of a month is no "1" in French. */
const written = (date: Date, language: OutsideLanguage, format: Intl.DateTimeFormatOptions): string => {
  const text = new Intl.DateTimeFormat(locale(language), { dateStyle: "long", ...format }).format(date);
  return isFrench(language) ? text.replace(/^1 /, "1er ") : text;
};

/** A date, which is the same wherever it is read. */
export const outsideLogDate = (date: string, language: OutsideLanguage): string =>
  written(new Date(date), language, { timeZone: "UTC" });

const instant = (at: string, timeZone: string, language: OutsideLanguage): string =>
  written(new Date(at), language, { timeStyle: "short", timeZone });

const between = (from: string, until: string, timeZone: string, language: OutsideLanguage): string => {
  const [start, end] = [from, until].map((at) => instant(at, timeZone, language));
  return isFrench(language) ? `du ${start} au ${end}` : `from ${start} to ${end}`;
};

/** What a count is about: one day, several, or the time between two moments. */
export function outsideLogPeriod(
  { from, until, timeZone, dates }: Pick<OutsideLogCount, "from" | "until" | "timeZone" | "dates">,
  language: OutsideLanguage,
): string {
  if (dates === null) {
    return between(from, until, timeZone, language);
  }
  const [first, last] = [outsideLogDate(dates.first, language), outsideLogDate(dates.last, language)];
  if (first === last) {
    return first;
  }
  return isFrench(language) ? `du ${first} au ${last}` : `from ${first} to ${last}`;
}

/** What it leaves out, which its numbers alone don't say. */
export function outsideLogLimits(
  { agent, except, timeZone }: Pick<OutsideLogCount, "agent" | "except" | "timeZone">,
  language: OutsideLanguage,
): string[] {
  const fr = isFrench(language);
  const moments = except.map(({ from, until }) => between(from, until, timeZone, language)).join(", ");
  return [
    ...(agent === null
      ? []
      : [fr ? `Seulement ce qui se nomme « ${agent} ».` : `Only what calls itself “${agent}”.`]),
    ...(except.length === 0 ? [] : [fr ? `Sans compter ${moments}.` : `Leaving out ${moments}.`]),
  ];
}

const REASONS: Record<OutsideLanguage, Record<OutsideLogReason, (params: Told["params"]) => string>> = {
  en: {
    not_there: () => "the program on its server did not come to ask",
    no_news: () => "nothing more was heard of its server",
    interrupted: () => "the program on its server was stopped in the middle",
    command_failed: ({ exitCode, minutes }) =>
      exitCode === OUTSIDE_OUT_OF_TIME
        ? `reading the log was not over after ${minutes} min`
        : `the command that reads the log failed, with code ${exitCode}`,
    nothing: () => "the command that reads the log gave no line at all",
    not_a_log: ({ lines }) =>
      `none of the lines it was given (${outsideLogNumber(Number(lines), "en")}) is one of an access log that can be read`,
    no_agent: () => "its lines do not say what came, by the name that programs give",
    cut: () => "what came back was not whole",
    cancelled: () => "somebody stopped it",
    panel_stopped: () => "the panel stopped in the middle",
  },
  fr: {
    not_there: () => "le programme posé sur son serveur n'est pas venu demander",
    no_news: () => "son serveur n'a plus donné de nouvelles",
    interrupted: () => "le programme posé sur son serveur a été arrêté au milieu",
    command_failed: ({ exitCode, minutes }) =>
      exitCode === OUTSIDE_OUT_OF_TIME
        ? `la lecture du journal n'a pas abouti en ${minutes} min`
        : `la commande qui lit le journal a échoué, avec le code ${exitCode}`,
    nothing: () => "la commande qui lit le journal n'a donné aucune ligne",
    not_a_log: ({ lines }) =>
      `aucune des lignes reçues (${outsideLogNumber(Number(lines), "fr")}) n'est celle d'un journal d'accès lisible`,
    no_agent: () => "ses lignes ne disent pas qui est venu, par le nom que se donnent les programmes",
    cut: () => "ce qui est revenu n'était pas entier",
    cancelled: () => "quelqu'un l'a arrêté",
    panel_stopped: () => "le panneau s'est arrêté au milieu",
  },
};

/** `200 (1,520), 404 (12)` */
export const outsideAnswersText = (answers: OutsideAnswers, language: OutsideLanguage): string =>
  codesOf([answers])
    .map((code) => `${code} (${outsideLogNumber(answers[code] ?? 0, language)})`)
    .join(", ");

/** One count in a sentence. */
export function describeOutsideLogCount(
  { status, reason, params, numbers }: Told,
  language: OutsideLanguage,
): string {
  const fr = isFrench(language);
  if (status === "running") {
    return fr ? "Le journal est en train d'être lu." : "The log is being read.";
  }
  if (numbers === null || status === "failed") {
    const why = REASONS[language][reason ?? "cut"](params);
    return fr ? `Rien n'a été compté : ${why}.` : `Nothing was counted: ${why}.`;
  }
  const all = addAnswers(numbers.days.map(({ answers }) => answers));
  const total = Object.values(all).reduce((sum, count) => sum + count, 0);
  if (total === 0) {
    return fr ? "Aucune réponse sur cette période." : "No answer over that time.";
  }
  const amount = outsideLogNumber(total, language);
  const [one, many] = fr ? ["réponse", "réponses"] : ["answer", "answers"];
  return `${amount} ${total === 1 ? one : many}${fr ? " :" : ":"} ${outsideAnswersText(all, language)}.`;
}

/**
 * What makes the numbers of a count less than they look. A log that doesn't go back far enough, or one with a day
 * missing, gives small numbers that are easily taken for good news.
 */
export function outsideLogDoubts(
  { from, until, timeZone, endedAt, numbers }: OutsideLogCount,
  language: OutsideLanguage,
): string[] {
  if (numbers === null) {
    return [];
  }
  const fr = isFrench(language);
  const { first, last, lines, read, days } = numbers;
  const at = (one: string) => instant(one, timeZone, language);
  const [start, end] = [Date.parse(from), Math.min(Date.parse(until), Date.parse(endedAt ?? until))];
  const doubts: string[] = [];
  if (Date.parse(first) > start + HOUR_MS) {
    doubts.push(
      fr
        ? `Le journal ne commence que le ${at(first)} : ce qui précède manque à ces nombres, si le site a eu des visites.`
        : `The log only begins on ${at(first)}: what came before is missing from these numbers, if anybody came.`,
    );
  }
  if (Date.parse(last) < end - HOUR_MS) {
    doubts.push(
      fr
        ? `Sa dernière ligne est du ${at(last)} : ce qui a suivi manque à ces nombres, si le site a eu des visites.`
        : `Its last line is of ${at(last)}: what came after is missing from these numbers, if anybody came.`,
    );
  }
  // Those before its first line, or after its last one, were just told of.
  const silent = days.filter(
    ({ seen, from: begins, until: ends }) =>
      seen === 0 && Date.parse(ends) > Date.parse(first) && Date.parse(begins) < Date.parse(last),
  );
  if (silent.length > 0) {
    const more = silent.length - NAMED_DAYS;
    const named = new Intl.ListFormat(locale(language), { type: "conjunction" }).format([
      ...silent.slice(0, NAMED_DAYS).map(({ date }) => `${fr ? "le " : ""}${outsideLogDate(date, language)}`),
      ...(more <= 0 ? [] : [fr ? `${more} de plus` : `${more} more`]),
    ]);
    doubts.push(
      fr
        ? `Aucune ligne ${named} : ce morceau du journal manque, ou personne n'est venu.`
        : `No line at all on ${named}: that part of the log is missing, or nobody came.`,
    );
  }
  if (read * 2 < lines) {
    const [some, all] = [outsideLogNumber(read, language), outsideLogNumber(lines, language)];
    doubts.push(
      fr
        ? `Seules ${some} lignes sur ${all} sont celles d'un journal d'accès lisible.`
        : `Only ${some} of ${all} lines are those of an access log that can be read.`,
    );
  }
  return doubts;
}

/** Every number of a count, one a line: `all` for the whole site, `address` for one that was asked about. */
export function outsideLogCsv({
  from,
  until,
  numbers,
}: Pick<OutsideLogCount, "from" | "until" | "numbers">): string {
  const rows: string[][] = [];
  const { days, paths, missing } = numbers ?? { days: [], paths: [], missing: [] };
  // What was not found is counted over the whole of it, which is one day or has no single date.
  const whole = { date: days.length === 1 ? (days[0]?.date ?? "") : "", from, until };
  const add = (what: string, day: typeof whole, address: string, answers: OutsideAnswers) => {
    for (const code of codesOf([answers])) {
      rows.push([what, day.date, day.from, day.until, address, code, String(answers[code])]);
    }
  };
  for (const day of days) {
    add("all", day, "", day.answers);
  }
  for (const { path, days: each } of paths) {
    for (const [index, answers] of each.entries()) {
      add("address", days[index] ?? whole, path, answers);
    }
  }
  for (const { path, count } of missing) {
    add("missing", whole, path, { 404: count });
  }
  return csvText(["what", "date", "from", "until", "address", "answer", "count"], rows);
}
