import { ClientError } from "@opsifier/client";
import {
  describeOutsideFinding,
  describeOutsideHandover,
  type OutsideHandover,
  type OutsideHandoverTable,
  type OutsideLanguage,
  type OutsideSite,
  outsideHandoverCsv,
  outsideHandoverPage,
  type SaveOutsideHandoverRequest,
  writeOutsideHandover,
} from "@opsifier/contract";
import { asPerson } from "./accounts";
import { formatTime, renderTable } from "./format";
import { localeFrom } from "./messages";
import {
  argument,
  type CommandContext,
  type CommandResult,
  noMoreArguments,
  type OptionSpec,
  onlyFlags,
  queued,
  readTextFile,
  requireYes,
  textFlag,
  usage,
} from "./shared";
import { endedAction, followAction } from "./wait";

/**
 * Versions that somebody else installs on their own server: what they are given, and whether it is online. A key may
 * write one and look for it. That it was given to them is said by a person.
 */

type FindSite = (api: CommandContext["api"], named: string) => Promise<string>;
type Row = OutsideHandoverTable["handovers"][number];

export const handoverOptions: Record<string, OptionSpec> = {
  late: { type: "boolean", description: "flag.outsideLate" },
  markdown: { type: "boolean", description: "flag.outsideMarkdown" },
  html: { type: "boolean", description: "flag.outsideHtml" },
  lang: { type: "string", description: "flag.outsideLang" },
  on: { type: "string", description: "flag.outsideOn" },
};

export const HANDOVER_FORMS = [
  "outside handovers [<site>] [--late] [--csv]",
  "outside handover <site> <version> [--markdown | --html] [--lang fr]",
  "outside prepare <site> <file.json>",
  "outside handed <site> <version> [--on 2026-12-31]",
  "outside look [<site>] [--wait]",
  "outside forget <site> <version> --yes",
] as const;

const quotedName = (name: string): string => (/^[\w.-]+$/.test(name) ? name : JSON.stringify(name));

function standingText({ t }: CommandContext, { handedAt, seen, late }: OutsideHandover): string {
  const standing = t(
    handedAt === null
      ? "outside.standing.draft"
      : seen === null
        ? "outside.standing.never"
        : `outside.standing.${seen.standing}`,
  );
  return late ? t("outside.lateMark", { standing }) : standing;
}

function languageOf(context: CommandContext): OutsideLanguage {
  const asked = textFlag(context, "lang") ?? localeFrom(context.env);
  if (asked !== "en" && asked !== "fr") {
    throw usage(context.t("usage.outsideLang"));
  }
  return asked;
}

/** What is known of one besides its document, which is another thing to read. */
function inFull(context: CommandContext, site: OutsideSite, one: OutsideHandover): string {
  const { t, env } = context;
  const language = localeFrom(env);
  return [
    `${site.name}, https://${site.host}`,
    describeOutsideHandover(one, language),
    ...(one.seen?.findings ?? []).map(
      (finding) => `  ${t(`outside.mark.${finding.state}`)} ${describeOutsideFinding(finding, language)}`,
    ),
    "",
    writeOutsideHandover(site, one, language).trimEnd(),
  ].join("\n");
}

export const handoverVerbs = (idOf: FindSite) => {
  async function found(
    context: CommandContext,
    from: number,
    api = context.api,
  ): Promise<{ site: OutsideSite; one: OutsideHandover }> {
    const named = argument(context, from, "<site>");
    const version = argument(context, from + 1, "<version>");
    noMoreArguments(context, from + 2);
    const site = await api.outsideSites.read(await idOf(api, named));
    const { handovers } = await api.outsideHandovers.list(site.id);
    const one = handovers.find((each) => each.version === version || each.id === version);
    if (one === undefined) {
      throw new ClientError(
        "not_found",
        context.t("outside.noSuchHandover", { version, name: site.name, quoted: quotedName(site.name) }),
      );
    }
    return { site, one };
  }

  async function handovers(context: CommandContext, from: number): Promise<CommandResult | undefined> {
    const { api, t, flags, env } = context;
    onlyFlags(context, "outside handovers", ["late", "csv"]);
    const named = context.positionals[from];
    noMoreArguments(context, from + 1);
    let rows: Row[];
    let empty = t("empty.outsideHandovers");
    if (named === undefined) {
      rows = (await api.outsideHandovers.table()).handovers;
    } else {
      const { id, name, host } = await api.outsideSites.read(await idOf(api, named));
      const own = await api.outsideHandovers.list(id);
      rows = own.handovers.map((one) => ({ ...one, site: { id, name, host } }));
      empty = t("empty.outsideHandoversOf", { name });
    }
    if (flags.late === true) {
      empty = rows.length === 0 ? empty : t("empty.outsideLate");
      rows = rows.filter(({ late }) => late);
    }
    if (flags.csv === true) {
      context.write(outsideHandoverCsv(rows, localeFrom(env)));
      return undefined;
    }
    return {
      data: { handovers: rows },
      text: () =>
        rows.length === 0
          ? empty
          : renderTable(
              [
                t("outside.col.name"),
                t("outside.col.version"),
                t("outside.col.handed"),
                t("outside.col.standing"),
                t("outside.col.read"),
              ],
              rows.map((one) => [
                one.site.name,
                one.version,
                one.handedAt?.slice(0, 10) ?? "-",
                standingText(context, one),
                formatTime(one.seen?.at ?? null),
              ]),
            ),
    };
  }

  async function handover(context: CommandContext, from: number): Promise<CommandResult | undefined> {
    const { flags, t } = context;
    onlyFlags(context, "outside handover", ["markdown", "html", "lang"]);
    if (flags.markdown === true && flags.html === true) {
      throw usage(t("usage.outsideOneForm"));
    }
    const language = languageOf(context);
    const { site, one } = await found(context, from);
    if (flags.markdown === true || flags.html === true) {
      context.write((flags.html === true ? outsideHandoverPage : writeOutsideHandover)(site, one, language));
      return undefined;
    }
    return { data: { site, handover: one }, text: () => inFull(context, site, one) };
  }

  /** The file is the body of the request, as it is: the panel says what is wrong with it. */
  async function prepare(context: CommandContext, from: number): Promise<CommandResult> {
    const { api, t } = context;
    onlyFlags(context, "outside prepare", []);
    const named = argument(context, from, "<site>");
    const raw = await readTextFile(context, argument(context, from + 1, "<file.json>"));
    noMoreArguments(context, from + 2);
    let body: SaveOutsideHandoverRequest;
    try {
      body = JSON.parse(raw) as SaveOutsideHandoverRequest;
    } catch (error) {
      throw usage(t("usage.json", { reason: (error as Error).message }));
    }
    const site = await api.outsideSites.read(await idOf(api, named));
    const before = (await api.outsideHandovers.list(site.id)).handovers.find(
      ({ version }) => version === body?.version,
    );
    const one =
      before === undefined
        ? await api.outsideHandovers.write(site.id, body)
        : await api.outsideHandovers.change(site.id, before.id, body);
    const words = { version: one.version, name: site.name, quoted: quotedName(site.name) };
    return {
      data: one,
      text: () => t(before === undefined ? "outside.handoverWritten" : "outside.handoverChanged", words),
    };
  }

  async function handed(context: CommandContext, from: number): Promise<CommandResult> {
    const { t } = context;
    onlyFlags(context, "outside handed", ["on"]);
    const on = textFlag(context, "on");
    if (on !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(on) || Number.isNaN(Date.parse(on)))) {
      throw usage(t("usage.outsideOn", { value: on }));
    }
    const { api } = await asPerson(context);
    const { site, one } = await found(context, from, api);
    // The middle of that day, which is the same day wherever it is read. Today, its middle may be yet to come.
    const isToday = on === undefined || on === new Date().toISOString().slice(0, 10);
    const at = isToday ? null : `${on}T12:00:00.000Z`;
    const given = await api.outsideHandovers.handOver(site.id, one.id, { at });
    const day = given.handedAt?.slice(0, 10) ?? "-";
    return {
      data: given,
      text: () => t("outside.handoverGiven", { version: given.version, name: site.name, day }),
    };
  }

  async function look(context: CommandContext, from: number): Promise<CommandResult> {
    const { api, t, flags } = context;
    onlyFlags(context, "outside look", ["wait"]);
    const named = context.positionals[from];
    noMoreArguments(context, from + 1);
    const site = named === undefined ? null : await api.outsideSites.read(await idOf(api, named));
    const name = site?.name ?? t("outside.everySite");
    const action = await api.outsideHandovers.look(site?.id ?? null);
    if (flags.wait !== true) {
      return queued(context, action, "outside.lookQueued", name);
    }
    // Without its log, which says in English what is printed here in the person's language.
    const ended = await followAction({ ...context, mode: "json" }, action, name);
    if (ended.status !== "succeeded") {
      return endedAction(context, ended, name);
    }
    const rows = (await api.outsideHandovers.table()).handovers.filter(
      (one) => site === null || one.site.id === site.id,
    );
    return {
      data: { handovers: rows },
      text: () =>
        rows
          .map((one) => `${one.site.name}: ${describeOutsideHandover(one, localeFrom(context.env))}`)
          .join("\n"),
    };
  }

  async function forget(context: CommandContext, from: number): Promise<CommandResult> {
    const { t } = context;
    onlyFlags(context, "outside forget", ["yes"]);
    const site = argument(context, from, "<site>");
    const version = argument(context, from + 1, "<version>");
    requireYes(context, t("confirm.outsideForget", { site, version }));
    const { api } = await asPerson(context);
    const known = await found(context, from, api);
    await api.outsideHandovers.remove(known.site.id, known.one.id);
    return {
      data: { removed: known.one },
      text: () => t("outside.handoverForgotten", { version: known.one.version, name: known.site.name }),
    };
  }

  return { handovers, handover, prepare, handed, look, forget } as const;
};
