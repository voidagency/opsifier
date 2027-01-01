import { ClientError } from "@opsifier/client";
import {
  addAnswers,
  codesOf,
  describeOutsideLogCount,
  type OutsideAnswers,
  type OutsideLogCount,
  type OutsideLogNumbers,
  type OutsideLogRequest,
  outsideLogCsv,
  outsideLogDate,
  outsideLogDoubts,
  outsideLogLimits,
  outsideLogNumber,
  outsideLogPeriod,
} from "@opsifier/contract";
import { formatTime, renderTable } from "./format";
import { localeFrom } from "./messages";
import {
  argument,
  type CommandContext,
  type CommandResult,
  namesFlag,
  noMoreArguments,
  type OptionSpec,
  oneArgument,
  onlyFlags,
  positiveInteger,
  queued,
  textFlag,
  usage,
} from "./shared";
import { endedAction, followAction } from "./wait";

/**
 * What the access log of a site elsewhere says of some days. The program on its server reads it there and sends
 * numbers, never a line. Nothing changes over there, so whoever holds an administrator's key can ask.
 */

type FindSite = (api: CommandContext["api"], named: string) => Promise<string>;

export const logOptions: Record<string, OptionSpec> = {
  day: { type: "string", description: "flag.outsideDay" },
  from: { type: "string", description: "flag.outsideFrom" },
  until: { type: "string", description: "flag.outsideUntil" },
  tz: { type: "string", description: "flag.outsideZone" },
  path: { type: "string", multiple: true, description: "flag.outsidePath" },
  agent: { type: "string", description: "flag.outsideAgent" },
  except: { type: "string", multiple: true, description: "flag.outsideExcept" },
  csv: { type: "boolean", description: "flag.outsideCsv" },
};

export const LOG_FORMS = [
  "outside count <site> --day 2026-12-31 [--tz Europe/Paris] [--path /,/shop/*] [--agent Googlebot] [--wait] [--csv]",
  "outside count <site> --from 2026-12-25 --until 2026-12-31 [--except <from>/<until>] [--wait] [--csv]",
  "outside counts <site> [<count>] [--limit 20] [--csv]",
] as const;

/** Which days, as they were typed: the panel knows the clocks of their zone better than this machine may. */
function spanOf(context: CommandContext): Pick<OutsideLogRequest, "from" | "until"> {
  const { t } = context;
  const [day, from, until] = ["day", "from", "until"].map((name) => textFlag(context, name));
  if (day !== undefined && (from !== undefined || until !== undefined)) {
    throw usage(t("usage.outsideDayOrSpan"));
  }
  const [begins, ends] = [from ?? day, until ?? day];
  if (begins === undefined || ends === undefined) {
    throw usage(t("usage.outsideDay"));
  }
  return { from: begins, until: ends };
}

function requestOf(context: CommandContext): OutsideLogRequest {
  const { t } = context;
  const except = namesFlag(context, "except").map((value) => {
    const [from, until, more] = value.split("/");
    if (from === undefined || until === undefined || more !== undefined) {
      throw usage(t("usage.outsideExcept", { value }));
    }
    return { from, until };
  });
  const [timeZone, agent, note] = ["tz", "agent", "note"].map((name) => textFlag(context, name));
  return {
    ...spanOf(context),
    ...(timeZone === undefined ? {} : { timeZone }),
    paths: namesFlag(context, "path"),
    except,
    ...(agent === undefined ? {} : { agent }),
    ...(note === undefined ? {} : { note }),
  };
}

/** The numbers of a count, in tables: each day when there are several, then the addresses. */
function tables(context: CommandContext, numbers: OutsideLogNumbers): string[] {
  const { t, env } = context;
  const language = localeFrom(env);
  const { days, paths, missing, others } = numbers;
  const number = (value: number) => outsideLogNumber(value, language);
  /** Null where nothing says how many: it is no zero. */
  const grid = (first: string, rows: ReadonlyArray<readonly [string, OutsideAnswers | null]>): string[] => {
    const codes = codesOf(rows.map(([, answers]) => answers ?? {}));
    return [
      "",
      renderTable(
        [first, ...codes],
        rows.map(([name, answers]) => [
          name,
          ...codes.map((code) => (answers === null ? "-" : number(answers[code] ?? 0))),
        ]),
      ),
    ];
  };
  return [
    ...(days.length < 2
      ? []
      : grid(
          t("outside.col.day"),
          days.map(
            ({ date, seen, answers }) =>
              [outsideLogDate(date, language), seen === 0 ? null : answers] as const,
          ),
        )),
    ...(paths.length === 0
      ? []
      : grid(
          t("outside.col.address"),
          paths.map(({ path, days: each }) => [path, addAnswers(each)] as const),
        )),
    ...(missing.length === 0
      ? []
      : [
          "",
          renderTable(
            [t("outside.col.missing"), t("outside.col.times")],
            [
              ...missing.map(({ path, count }) => [path, number(count)]),
              ...(others === 0 ? [] : [[t("outside.othersMissing"), number(others)]]),
            ],
          ),
        ]),
  ];
}

/** What is said of one before its tables: of which days it is, what it found, and why that may be too little. */
function summary(context: CommandContext, count: OutsideLogCount): string[] {
  const { t, env } = context;
  const language = localeFrom(env);
  return [
    describeOutsideLogCount(count, language),
    ...outsideLogLimits(count, language),
    ...outsideLogDoubts(count, language).map((doubt) => `${t("outside.mark.unmeasured")} ${doubt}`),
  ];
}

const title = (context: CommandContext, count: OutsideLogCount): string =>
  `${outsideLogPeriod(count, localeFrom(context.env))} (${count.timeZone})`;

const inFull = (context: CommandContext, name: string, count: OutsideLogCount): string =>
  [
    `${name}, ${title(context, count)}`,
    ...summary(context, count),
    ...(count.numbers === null ? [] : tables(context, count.numbers)),
  ].join("\n");

const inShort = (context: CommandContext, count: OutsideLogCount): string[] => {
  const { t } = context;
  const { id, at, askedBy, note } = count;
  return [
    `${formatTime(at)}: ${title(context, count)}`,
    ...summary(context, count).map((line) => `  ${line}`),
    `  ${t("outside.askedBy", { who: askedBy })}${note === null ? "" : `, ${note}`}, ${id}`,
  ];
};

/** One count, as the person asked to have it. */
function shown(context: CommandContext, name: string, count: OutsideLogCount): CommandResult | undefined {
  if (context.flags.csv !== true) {
    return { data: count, text: () => inFull(context, name, count) };
  }
  if (count.numbers === null) {
    throw notCounted(context, name, count);
  }
  // Nothing but numbers goes in the table. What makes them less than they look is said beside it.
  for (const doubt of outsideLogDoubts(count, localeFrom(context.env))) {
    context.warn(doubt);
  }
  context.write(outsideLogCsv(count));
  return undefined;
}

const notCounted = ({ env }: CommandContext, name: string, count: OutsideLogCount): ClientError =>
  new ClientError("outside_not_counted", `${name}: ${describeOutsideLogCount(count, localeFrom(env))}`);

export const logVerbs = (idOf: FindSite) => {
  async function count(context: CommandContext, from: number): Promise<CommandResult | undefined> {
    const { api, t, flags, mode, styles } = context;
    onlyFlags(context, "outside count", [...Object.keys(logOptions), "note", "wait"]);
    if (flags.csv === true && flags.wait !== true) {
      throw usage(t("usage.outsideCsv"));
    }
    const named = oneArgument(context, from, "<site>");
    const request = requestOf(context);
    const site = await api.outsideSites.read(await idOf(api, named));
    const action = await api.outsideLogs.ask(site.id, request);
    if (flags.wait !== true) {
      return queued(context, action, "outside.countQueued", site.name);
    }
    if (mode === "text" && flags.csv !== true) {
      context.print(styles.dim(t("outside.countFollowing", { name: site.name, action: action.id })));
    }
    // Without its log, which says in English what is printed here in the person's language.
    const ended = await followAction({ ...context, mode: "json" }, action, site.name);
    const found = (await api.outsideLogs.list(site.id)).counts.find(({ id }) => id === action.id);
    if (found === undefined || found.status === "running") {
      return endedAction(context, ended, site.name);
    }
    if (found.status === "failed") {
      throw notCounted(context, site.name, found);
    }
    return shown(context, site.name, found);
  }

  async function counts(context: CommandContext, from: number): Promise<CommandResult | undefined> {
    const { api, t, flags } = context;
    onlyFlags(context, "outside counts", ["limit", "csv"]);
    const named = argument(context, from, "<site>");
    const which = context.positionals[from + 1];
    noMoreArguments(context, from + 2);
    const limit = textFlag(context, "limit");
    const query = limit === undefined ? {} : { limit: positiveInteger(context, limit) };
    const site = await api.outsideSites.read(await idOf(api, named));
    const list = await api.outsideLogs.list(site.id, query);
    if (which === undefined && flags.csv !== true) {
      const text = () =>
        list.counts.length === 0
          ? t("empty.outsideCounts", { name: site.name })
          : list.counts.flatMap((one) => inShort(context, one)).join("\n");
      return { data: list, text };
    }
    // The newest that has numbers, when none was named: it is what a table is wanted of.
    const one = list.counts.find(({ id, numbers }) =>
      which === undefined ? numbers !== null : id === which,
    );
    if (one === undefined) {
      throw usage(
        which === undefined
          ? t("empty.outsideCounts", { name: site.name })
          : t("outside.noSuchCount", { name: site.name, count: which }),
      );
    }
    return shown(context, site.name, one);
  }

  return { count, counts } as const;
};
