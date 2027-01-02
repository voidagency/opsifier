import { ClientError } from "@opsifier/client";
import {
  describeOutsideFinding,
  type OutsideExpectation,
  type OutsideFinding,
  type OutsideReading,
  type OutsideReadingPage,
  type OutsideSite,
  type OutsideState,
  outsideExpectationKey,
  outsideVerdict,
  type SaveOutsideSiteRequest,
} from "@opsifier/contract";
import { asPerson } from "./accounts";
import { formatTime, renderFields, renderTable } from "./format";
import { localeFrom } from "./messages";
import { DELIVERY_FORMS, deliveryOptions, deliveryVerbs } from "./outside-deliveries";
import { HANDOVER_FORMS, handoverOptions, handoverVerbs } from "./outside-handovers";
import { LOG_FORMS, logOptions, logVerbs } from "./outside-logs";
import {
  type Command,
  type CommandContext,
  type CommandResult,
  noMoreArguments,
  oneArgument,
  onlyFlags,
  positiveInteger,
  queued,
  readTextFile,
  requireYes,
  textFlag,
  usage,
  verbOf,
  waitOption,
  yesOption,
} from "./shared";
import { endedAction, followAction } from "./wait";

/**
 * Sites that run elsewhere, which the panel looks at as a visitor does. Which ones, and what is expected of them,
 * is said by a person: adding, changing and removing go through the session of `login --web`, never a key.
 */

/** By its id, or by its name. */
async function idOf(api: CommandContext["api"], named: string): Promise<string> {
  const { sites } = await api.outsideSites.list();
  const found = sites.find(({ id }) => id === named) ?? sites.find(({ name }) => name === named);
  return found?.id ?? named;
}

/** What is wrong comes first, and what holds last. */
const ORDER = { broken: 0, unmeasured: 1, unread: 2, held: 3 } as const;

function countsText({ t }: CommandContext, broken: number, unmeasured: number): string {
  const parts = [
    ...(broken === 0 ? [] : [t("outside.broken", { count: broken })]),
    ...(unmeasured === 0 ? [] : [t("outside.unmeasured", { count: unmeasured })]),
  ];
  return parts.length === 0 ? t("outside.held") : parts.join(", ");
}

function stateText(context: CommandContext, { last, reading, atWork }: OutsideSite): string {
  const { t } = context;
  const found = last === null ? t("outside.never") : countsText(context, last.broken, last.unmeasured);
  if (atWork !== null) {
    return `${found} (${t("outside.atWork")})`;
  }
  return reading === null ? found : `${found} (${t("outside.reading")})`;
}

const listText = (context: CommandContext, sites: readonly OutsideSite[]): string => {
  const { t } = context;
  return sites.length === 0
    ? t("empty.outside")
    : renderTable(
        [
          t("outside.col.name"),
          t("outside.col.host"),
          t("outside.col.state"),
          t("outside.col.read"),
          t("outside.col.next"),
        ],
        sites.map((site) => [
          site.name,
          site.host,
          stateText(context, site),
          formatTime(site.last?.at ?? null),
          formatTime(site.nextAt),
        ]),
      );
};

function expectedText({ t }: CommandContext, one: OutsideExpectation): string {
  switch (one.kind) {
    case "page":
      return [
        t("outside.expect.page", { path: one.path, status: one.status }),
        ...one.contains.map((text) => t("outside.expect.says", { text })),
        ...one.lacks.map((text) => t("outside.expect.never", { text })),
      ].join(", ");
    case "closed":
      return t("outside.expect.closed", { path: one.path });
    case "redirect":
      return t("outside.expect.redirect", { path: one.path, to: one.to });
    case "header": {
      const what = t(`outside.expect.header.${one.rule}`, {
        path: one.path,
        name: one.name,
        value: one.value ?? "",
      });
      return one.plain ? t("outside.expect.plain", { what }) : what;
    }
    case "https_only":
      return t("outside.expect.https_only");
    case "certificate":
      return t("outside.expect.certificate", { days: one.days });
    case "dns":
      return t(`outside.expect.record.${one.rule}`, {
        type: one.type,
        name: one.name,
        value: one.value ?? "",
      });
  }
}

const sentence = ({ env }: CommandContext, finding: OutsideFinding): string =>
  describeOutsideFinding(finding, localeFrom(env));

const findingLine = (context: CommandContext, finding: OutsideFinding): string =>
  `${context.t(`outside.mark.${finding.state}`)} ${sentence(context, finding)}`;

const byState = (one: { state: OutsideState }, other: { state: OutsideState }) =>
  ORDER[one.state] - ORDER[other.state];

/** What is expected of a site, each with what was last found of it. */
function siteText(context: CommandContext, site: OutsideSite, reading: OutsideReading | undefined): string {
  const { t, styles } = context;
  const found = new Map(reading?.findings.map((finding) => [finding.key, finding]));
  const expected = site.expectations
    .map((one) => ({ one, finding: found.get(outsideExpectationKey(one)) }))
    .sort((a, b) => ORDER[a.finding?.state ?? "unread"] - ORDER[b.finding?.state ?? "unread"]);
  return [
    renderFields([
      [t("outside.field.name"), site.name],
      [t("outside.field.host"), `https://${site.host}`],
      [t("outside.field.witness"), site.witness],
      [t("outside.field.schedule"), site.schedule ?? t("outside.onDemand")],
      ...(site.nextAt === null ? [] : [[t("outside.field.next"), formatTime(site.nextAt)] as const]),
      [t("outside.field.alerts"), t(site.notify ? "outside.yes" : "outside.no")],
      ...(site.project === null ? [] : [[t("outside.field.project"), site.project] as const]),
      ...(site.reference === null ? [] : [[t("outside.field.reference"), site.reference] as const]),
      [
        t("outside.field.changed"),
        site.changedBy === null
          ? formatTime(site.changedAt)
          : t("outside.by", { when: formatTime(site.changedAt), who: site.changedBy }),
      ],
      [t("outside.field.read"), formatTime(reading?.until ?? null)],
    ]),
    ...(reading !== undefined && Date.parse(reading.until) < Date.parse(site.changedAt)
      ? [styles.dim(t("outside.changedSince"))]
      : []),
    "",
    ...expected.flatMap(({ one, finding }) => {
      const mark = t(`outside.mark.${finding?.state ?? "unread"}`);
      return [
        `${mark} ${expectedText(context, one)}`,
        `    ${finding === undefined ? t("outside.unread") : sentence(context, finding)}`,
      ];
    }),
  ].join("\n");
}

async function show(context: CommandContext, from: number): Promise<CommandResult> {
  const { api } = context;
  onlyFlags(context, "outside show", []);
  const id = await idOf(api, oneArgument(context, from, "<site>"));
  const site = await api.outsideSites.read(id);
  const reading = (await api.outsideSites.readings(id, { limit: 1 })).readings[0];
  return {
    data: { site, reading: reading ?? null },
    text: () => siteText(context, site, reading),
  };
}

/** What one reading that somebody waited for found, and the failure it ends with when not all holds. */
function checked(context: CommandContext, name: string, reading: OutsideReading): CommandResult {
  const { t, mode } = context;
  const findings = [...reading.findings].sort(byState);
  const result: CommandResult = {
    data: reading,
    text: () => findings.map((finding) => findingLine(context, finding)).join("\n"),
  };
  if (outsideVerdict(findings) === "held") {
    return result;
  }
  context.print(mode === "json" ? JSON.stringify(reading, null, 2) : result.text());
  const count = (state: OutsideState) => findings.filter((finding) => finding.state === state).length;
  throw new ClientError(
    "outside_not_held",
    t("outside.notHeld", { name, state: countsText(context, count("broken"), count("unmeasured")) }),
  );
}

async function check(context: CommandContext, from: number): Promise<CommandResult> {
  const { api, t, flags, mode, styles } = context;
  onlyFlags(context, "outside check", ["wait"]);
  const id = await idOf(api, oneArgument(context, from, "<site>"));
  const { name } = await api.outsideSites.read(id);
  const action = await api.outsideSites.ask(id);
  if (flags.wait !== true) {
    return queued(context, action, "outside.queued", name);
  }
  if (mode === "text") {
    context.print(styles.dim(t("outside.following", { name, action: action.id })));
  }
  // Without its log, which says in English what is printed here in the person's language.
  const ended = await followAction({ ...context, mode: "json" }, action, name);
  if (ended.status !== "succeeded") {
    return endedAction(context, ended, name);
  }
  const reading = (await api.outsideSites.readings(id, { limit: 1 })).readings[0];
  if (reading === undefined) {
    throw new ClientError("outside_not_held", t("outside.nothingKept", { name }));
  }
  return checked(context, name, reading);
}

function historyText(context: CommandContext, name: string, { readings, next }: OutsideReadingPage): string {
  const { t, styles } = context;
  if (readings.length === 0) {
    return t("empty.outsideHistory", { name });
  }
  return [
    ...readings.flatMap(({ at, until, times, trigger, askedBy, findings }) => {
      const when =
        times === 1
          ? t("outside.readOnce", { from: formatTime(at) })
          : t("outside.read", { from: formatTime(at), to: formatTime(until), times });
      const why =
        trigger === "schedule" ? t("outside.onSchedule") : t("outside.askedBy", { who: askedBy ?? "-" });
      const count = (state: OutsideState) => findings.filter((finding) => finding.state === state).length;
      return [
        `${when}: ${countsText(context, count("broken"), count("unmeasured"))} (${why})`,
        // What holds as it did before is not repeated.
        ...findings
          .filter(({ state, changed }) => state !== "held" || changed)
          .sort(byState)
          .map((finding) => `  ${findingLine(context, finding)}`),
      ];
    }),
    ...(next === null ? [] : [styles.dim(t("outside.older"))]),
  ].join("\n");
}

async function history(context: CommandContext, from: number): Promise<CommandResult> {
  const { api } = context;
  onlyFlags(context, "outside history", ["limit"]);
  const named = oneArgument(context, from, "<site>");
  const limit = textFlag(context, "limit");
  const query = limit === undefined ? {} : { limit: positiveInteger(context, limit) };
  const id = await idOf(api, named);
  const { name } = await api.outsideSites.read(id);
  const page = await api.outsideSites.readings(id, query);
  return { data: page, text: () => historyText(context, name, page) };
}

/** The file is the body of the request, as it is: the panel says what is wrong with it. */
async function save(context: CommandContext, from: number): Promise<CommandResult> {
  const { t } = context;
  onlyFlags(context, "outside save", []);
  const raw = await readTextFile(context, oneArgument(context, from, "<file.json>"));
  let body: SaveOutsideSiteRequest | null;
  try {
    body = JSON.parse(raw) as SaveOutsideSiteRequest | null;
  } catch (error) {
    throw usage(t("usage.json", { reason: (error as Error).message }));
  }
  const { api } = await asPerson(context);
  const named = typeof body?.name === "string" ? body.name.trim() : undefined;
  const before = (await api.outsideSites.list()).sites.find(({ name }) => name === named);
  const request = body as SaveOutsideSiteRequest;
  const site =
    before === undefined
      ? await api.outsideSites.add(request)
      : await api.outsideSites.change(before.id, request);
  const quoted = /^[\w.-]+$/.test(site.name) ? site.name : JSON.stringify(site.name);
  return {
    data: site,
    text: () => t(before === undefined ? "outside.added" : "outside.replaced", { name: site.name, quoted }),
  };
}

async function remove(context: CommandContext, from: number): Promise<CommandResult> {
  const { t } = context;
  onlyFlags(context, "outside remove", ["yes"]);
  const named = oneArgument(context, from, "<site>");
  requireYes(context, t("confirm.outsideRemove", { site: named }));
  const { api } = await asPerson(context);
  const id = await idOf(api, named);
  const site = await api.outsideSites.read(id);
  await api.outsideSites.remove(id);
  return { data: { removed: site }, text: () => t("outside.removed", { name: site.name }) };
}

const VERBS = {
  show,
  check,
  history,
  save,
  remove,
  ...deliveryVerbs(idOf),
  ...logVerbs(idOf),
  ...handoverVerbs(idOf),
} as const;

export const OUTSIDE_COMMANDS: readonly Command[] = [
  {
    name: "outside",
    group: "other",
    verbs: Object.keys(VERBS),
    args: "",
    more: [
      "outside show <site>",
      "outside check <site> [--wait]",
      "outside history <site> [--limit 20]",
      "outside save <file.json>",
      "outside remove <site> --yes",
      ...DELIVERY_FORMS,
      ...LOG_FORMS,
      ...HANDOVER_FORMS,
    ],
    options: {
      ...deliveryOptions,
      ...logOptions,
      ...handoverOptions,
      limit: { type: "string", description: "flag.limit" },
      ...yesOption,
      ...waitOption,
    },
    async run(context) {
      const { verb, from } = verbOf(context, Object.keys(VERBS) as (keyof typeof VERBS)[]);
      if (verb !== undefined) {
        return VERBS[verb](context, from);
      }
      onlyFlags(context, "outside", []);
      noMoreArguments(context, 0);
      const list = await context.api.outsideSites.list();
      return { data: list, text: () => listText(context, list.sites) };
    },
  },
];
