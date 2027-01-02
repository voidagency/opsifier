import { ClientError } from "@opsifier/client";
import {
  pointName,
  type Series,
  type SeriesDetail,
  type SeriesFlaw,
  type SeriesRecipe,
  type SeriesRow,
  seriesCell,
  seriesCellText,
  seriesChecks,
  seriesCsv,
  seriesEffectWord,
  seriesFlaws,
  seriesMarkdown,
  seriesProblem,
  seriesRest,
  seriesRestText,
  seriesStanding,
  seriesStateWord,
  seriesSummary,
  whyOf,
} from "@opsifier/contract";
import { readSeriesFile, type SeriesFile, writeSeriesFile } from "@opsifier/contract/series-file";
import { formatTime, renderFields, renderTable } from "./format";
import { localeFrom } from "./messages";
import {
  argument,
  type Command,
  type CommandContext,
  type CommandResult,
  noMoreArguments,
  oneArgument,
  onlyFlags,
  readTextFile,
  requireYes,
  textFlag,
  usage,
  verbOf,
  waitOption,
  yesOption,
} from "./shared";
import { pageProblemText } from "./site-tests";
import { pollUntil } from "./wait";

/**
 * The same checks on several projects, for one table. The recipe is a file of this machine, sent whole: the panel
 * keeps it with what was found, and can run it again.
 */

const VERBS = ["run", "stop", "resume", "recipe", "delete"] as const;
const WAITING = { detached: "series.detached", gaveUp: "series.gaveUp" } as const;

const isOver = ({ state }: Pick<Series, "state">): boolean => state !== "waiting" && state !== "running";

/** By its id, or by its name: of several with the same one, the newest. */
async function find({ api, t }: CommandContext, named: string): Promise<Series> {
  const { series } = await api.series.list();
  const found = series.find(({ id }) => id === named) ?? series.find(({ name }) => name === named);
  if (found === undefined) {
    throw new ClientError("not_found", t("series.unknown", { series: named }), 404);
  }
  return found;
}

const pageWords = (context: CommandContext) => (problem: Parameters<typeof pageProblemText>[1]) =>
  pageProblemText(context, problem);

function flawText(context: CommandContext, { project, check, point, effect }: SeriesFlaw): string {
  const language = localeFrom(context.env);
  const why = whyOf(point, language, pageWords(context));
  return [
    project,
    check,
    ...(point.name === check ? [] : [pointName(point, language)]),
    ...(effect === null ? [] : [seriesEffectWord(effect, language)]),
    ...(why === null ? [] : [why]),
  ].join(" · ");
}

/** The copies that a recipe keeps for whoever wants to see what is wrong in them. */
const copiesKept = ({ recipe, rows }: SeriesDetail): SeriesRow[] =>
  recipe.keepFailed
    ? rows.filter(
        ({ copy, state, doing }) =>
          copy !== null && doing === null && (state === "failed" || state === "undone"),
      )
    : [];

const PAINTED = { passed: "running", failed: "failing", undone: "unknown" } as const;

function tableText(context: CommandContext, detail: SeriesDetail): string {
  const { t, env, styles } = context;
  const checks = seriesChecks(detail);
  const paints = new Map(detail.rows.map(({ project, state }) => [project, state]));
  return renderTable(
    [t("col.project"), t("col.result"), ...checks],
    detail.rows.map((row) => [
      row.project,
      seriesStanding(row, localeFrom(env)),
      ...checks.map((check) => seriesCellText(seriesCell(row, check), localeFrom(env))),
    ]),
    (padded, [project = ""], column) => {
      const state = paints.get(project);
      return column === 1 && state !== undefined && state in PAINTED
        ? styles.state(PAINTED[state as keyof typeof PAINTED], padded)
        : padded;
    },
  );
}

function detailText(context: CommandContext, detail: SeriesDetail): string {
  const { t, env, styles } = context;
  const { id, name, ticket, on, state, askedBy, createdAt, finishedAt, actionId, rows } = detail;
  const flaws = [
    ...rows.flatMap(({ project, error }) => (error === null ? [] : [`${project} · ${error}`])),
    ...seriesFlaws(detail).map((flaw) => flawText(context, flaw)),
    ...seriesRest(detail).map((rest) =>
      [rest.project, rest.check, seriesRestText(rest, localeFrom(env))].join(" · "),
    ),
  ];
  const isLeft = rows.some((row) => row.state === "stopped" || row.state === "undone");
  const next = isOver(detail)
    ? isLeft
      ? [t("series.resumeHint", { id })]
      : []
    : [t("series.look", { id }), t("series.stopHint", { id })];
  return [
    name,
    renderFields([
      [t("series.state"), t(`series.state.${state}`)],
      ...(ticket === null ? [] : [[t("field.ticket"), ticket] as const]),
      [t("series.where"), t(`series.on.${on}`)],
      [t("series.askedBy"), askedBy],
      [t("field.asked"), formatTime(createdAt)],
      ...(finishedAt === null ? [] : [[t("field.ended"), formatTime(finishedAt)] as const]),
      [t("series.id"), id],
      ...(actionId === null ? [] : [[t("series.log"), `opsifier action ${actionId}`] as const]),
    ]),
    "",
    tableText(context, detail),
    "",
    seriesSummary(detail, localeFrom(env)),
    ...(flaws.length === 0 ? [] : ["", t("series.flaws"), ...flaws.map((flaw) => `  ${flaw}`)]),
    ...copiesKept(detail).map(({ project, copy }) => t("series.copyStays", { project, copy: copy ?? "" })),
    ...(next.length === 0 ? [] : ["", ...next.map((line) => styles.dim(line))]),
  ].join("\n");
}

const TABLES = ["markdown", "csv"] as const;

/** The form of the table that was asked for, which is printed as it is and with nothing around it. */
function tableAsked({ flags, t }: CommandContext): (typeof TABLES)[number] | undefined {
  const asked = TABLES.filter((name) => flags[name] === true);
  if (asked.length > 1) {
    throw usage(t("usage.tableOneWay"));
  }
  return asked[0];
}

function shown(context: CommandContext, detail: SeriesDetail): CommandResult | undefined {
  const table = tableAsked(context);
  const language = localeFrom(context.env);
  if (table !== undefined) {
    const write = table === "markdown" ? seriesMarkdown : seriesCsv;
    context.write(write(detail, language, pageWords(context)));
    return undefined;
  }
  return { data: detail, text: () => detailText(context, detail) };
}

/** What changed since the last look, a line each, for whoever watches. */
function progress(context: CommandContext): (detail: SeriesDetail) => void {
  const known = new Map<string, string>();
  return ({ rows, recipe }) => {
    for (const row of rows) {
      const language = localeFrom(context.env);
      // Once its result is known, what becomes of its copy is nothing to wait for.
      const standing =
        row.state === "running" ? seriesStanding(row, language) : seriesStateWord(row.state, language);
      if (known.get(row.project) === standing) {
        continue;
      }
      const isFirst = !known.has(row.project);
      known.set(row.project, standing);
      if (isFirst && (row.state === "waiting" || row.state === "stopped")) {
        continue;
      }
      const found =
        row.finishedAt === null
          ? ""
          : seriesChecks({ recipe })
              .map((check) => `${check} ${seriesCellText(seriesCell(row, check), language)}`)
              .join(", ");
      context.print(`${row.project}: ${standing}${found === "" ? "" : ` (${found})`}`);
    }
  };
}

/** Waits for a series to be over, and says how it came out. One that is not good ends the command with code 1. */
async function follow(context: CommandContext, begun: SeriesDetail): Promise<CommandResult | undefined> {
  const { api, t, mode, styles, env } = context;
  const { id, name } = begun;
  const isWatched = mode === "text" && tableAsked(context) === undefined;
  if (isWatched) {
    context.print(styles.dim(t("series.following", { name, id })));
  }
  const over = await pollUntil(
    context,
    name,
    (signal) => api.series.read(id, signal),
    isOver,
    isWatched ? progress(context) : () => undefined,
    WAITING,
  );
  const result = shown(context, over);
  if (over.state === "passed") {
    return result;
  }
  if (result !== undefined) {
    context.print(mode === "json" ? JSON.stringify(result.data, null, 2) : `\n${result.text()}`);
  }
  const summary = seriesSummary(over, localeFrom(env));
  throw new ClientError("series_not_passed", t("series.notPassed", { name, summary }));
}

function begun(context: CommandContext, detail: SeriesDetail): CommandResult {
  const { t, styles } = context;
  const { id, name, rows } = detail;
  return {
    data: detail,
    text: () =>
      [
        t("series.asked", { name, count: rows.length }),
        styles.dim(t("series.look", { id })),
        styles.dim(t("series.stopHint", { id })),
      ].join("\n"),
  };
}

/** Says what is wrong with a recipe where it is written, whoever found it. */
function refused(
  { t, env }: CommandContext,
  file: string,
  { lineOf }: Pick<SeriesFile, "lineOf">,
  wrong: ReadonlyArray<readonly [path: string, message: string]>,
): ClientError {
  const fields = wrong.map(([path, message]) => {
    const line = lineOf(path);
    const where = path === "" ? t("series.lineAlone", { line: line ?? 1 }) : path;
    return [
      line === null || path === "" ? where : t("series.line", { line, path }),
      seriesProblem(message, localeFrom(env)),
    ];
  });
  return new ClientError("usage", t("usage.recipe", { file }), undefined, Object.fromEntries(fields));
}

/** The projects of the recipe that were asked for, with the place each has in the file. */
function chosen(context: CommandContext, recipe: SeriesRecipe): number[] {
  const only = textFlag(context, "only")
    ?.split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  if (only === undefined || only.length === 0) {
    return recipe.projects.map((_, index) => index);
  }
  return only.map((name) => {
    const index = recipe.projects.findIndex(({ project }) => project === name);
    if (index === -1) {
      throw usage(context.t("usage.notInRecipe", { project: name }));
    }
    return index;
  });
}

async function run(context: CommandContext, from: number): Promise<CommandResult | undefined> {
  const { api, flags } = context;
  onlyFlags(context, "series run", ["only", "wait", ...TABLES]);
  tableAsked(context);
  const file = oneArgument(context, from, "<file>");
  const read = readSeriesFile(await readTextFile(context, file));
  const { recipe, issues } = read;
  if (recipe === null) {
    const lines = new Map(issues.map(({ path, line }) => [path, line]));
    const lineOf = (path: string) => lines.get(path) ?? null;
    throw refused(
      context,
      file,
      { lineOf },
      issues.map(({ path, message }) => [path, message]),
    );
  }
  const kept = chosen(context, recipe);
  const projects = kept.map((index) => recipe.projects[index] as SeriesRecipe["projects"][number]);
  let started: SeriesDetail;
  try {
    started = await api.series.start({ ...recipe, projects });
  } catch (error) {
    if (!(error instanceof ClientError) || error.fields === undefined) {
      throw error;
    }
    // The panel counts the projects it was sent, and this file may hold more.
    const inFile = (path: string) =>
      path.replace(/^projects\.(\d+)/, (_, index: string) => `projects.${kept[Number(index)] ?? index}`);
    throw refused(
      context,
      file,
      read,
      Object.entries(error.fields).map(([path, message]) => [inFile(path), message]),
    );
  }
  return flags.wait === true ? follow(context, started) : begun(context, started);
}

async function stop(context: CommandContext, from: number): Promise<CommandResult> {
  onlyFlags(context, "series stop", []);
  const { id, name } = await find(context, oneArgument(context, from, "<series>"));
  const stopping = await context.api.series.stop(id);
  return { data: stopping, text: () => context.t("series.stopping", { name }) };
}

async function resume(context: CommandContext, from: number): Promise<CommandResult | undefined> {
  onlyFlags(context, "series resume", ["wait", ...TABLES]);
  tableAsked(context);
  const { id } = await find(context, oneArgument(context, from, "<series>"));
  const resumed = await context.api.series.resume(id);
  return context.flags.wait === true ? follow(context, resumed) : begun(context, resumed);
}

/** The recipe of a series, to be run again or changed. */
async function recipeOf(context: CommandContext, from: number): Promise<undefined> {
  onlyFlags(context, "series recipe", []);
  const { id } = await find(context, oneArgument(context, from, "<series>"));
  const { recipe } = await context.api.series.read(id);
  context.write(writeSeriesFile(recipe));
  return undefined;
}

async function forget(context: CommandContext, from: number): Promise<CommandResult> {
  onlyFlags(context, "series delete", ["yes"]);
  const named = oneArgument(context, from, "<series>");
  requireYes(context, context.t("confirm.seriesDelete", { series: named }));
  const { id, name } = await find(context, named);
  await context.api.series.forget(id);
  return { data: { id, deleted: true }, text: () => context.t("series.deleted", { name }) };
}

async function list({ api, t, env }: CommandContext): Promise<CommandResult> {
  const data = await api.series.list();
  return {
    data,
    text: () =>
      data.series.length === 0
        ? t("empty.series")
        : renderTable(
            [t("col.asked"), t("col.series"), t("col.state"), t("col.result"), "ID"],
            data.series.map((one) => [
              formatTime(one.createdAt),
              one.name,
              t(`series.state.${one.state}`),
              seriesSummary(one, localeFrom(env)),
              one.id,
            ]),
          ),
  };
}

const FORMS = { run, stop, resume, recipe: recipeOf, delete: forget } as const;

export const SERIES_COMMAND: Command = {
  name: "series",
  group: "other",
  verbs: [...VERBS],
  args: "[<series>] [--markdown | --csv]",
  more: [
    "series run <file> [--only shop,blog] [--wait] [--markdown | --csv]",
    "series stop <series>",
    "series resume <series> [--wait]",
    "series recipe <series>",
    "series delete <series> --yes",
  ],
  options: {
    only: { type: "string", description: "flag.only" },
    markdown: { type: "boolean", description: "flag.markdown" },
    csv: { type: "boolean", description: "flag.csv" },
    ...yesOption,
    ...waitOption,
  },
  async run(context) {
    const { verb, from } = verbOf(context, VERBS);
    if (verb !== undefined) {
      return FORMS[verb](context, from);
    }
    onlyFlags(context, "series", TABLES);
    if (context.positionals.length === 0) {
      if (tableAsked(context) !== undefined) {
        argument(context, 0, "<series>");
      }
      return list(context);
    }
    noMoreArguments(context, 1);
    const { id } = await find(context, argument(context, 0, "<series>"));
    return shown(context, await context.api.series.read(id));
  },
};
