import {
  type ActionEntry,
  describeOutsideDelivery,
  describeOutsideFinding,
  type OutsideDelivery,
  type OutsideDeliveryList,
  type OutsideProgram,
  type OutsideProgramState,
  type OutsideSite,
  outsideProgramSetup,
  outsideStepNames,
  type SaveOutsideProgramRequest,
} from "@opsifier/contract";
import { asPerson } from "./accounts";
import { type AskedCall, askOptions, doOrAsk } from "./approvals";
import { formatTime, renderFields } from "./format";
import { localeFrom } from "./messages";
import {
  argument,
  type CommandContext,
  type CommandResult,
  noMoreArguments,
  type OptionSpec,
  oneArgument,
  onlyFlags,
  positiveInteger,
  readTextFile,
  requireYes,
  started,
  textFlag,
  usage,
} from "./shared";

/**
 * New versions of sites that run elsewhere. A program on the server of the site puts them there, and the panel only
 * says when, and which. What it is made of is a person's to write, and so is asking for a version: a program that
 * holds a key asks a person for it, with `--reason`.
 */

type FindSite = (api: CommandContext["api"], named: string) => Promise<string>;

export const deliveryOptions: Record<string, OptionSpec> = {
  note: { type: "string", description: "flag.outsideNote" },
  source: { type: "boolean", description: "flag.outsideSource" },
  person: { type: "boolean", description: "flag.person" },
  ...askOptions,
};

export const DELIVERY_FORMS = [
  "outside deliveries <site> [--limit 20]",
  'outside deliver <site> <version> [--note "…"] [--wait]',
  "outside back <site> --yes [--wait]",
  "outside version <site> [--wait]",
  "outside program <site> [--source]",
  "outside program save <site> <file.json>",
  "outside program key <site>",
  "outside program remove <site> --yes",
] as const;

const ASK_FLAGS = ["wait", "person", ...Object.keys(askOptions)];

/** Who the calls are made as: the person signed in, when that was asked for. */
const caller = async (context: CommandContext): Promise<CommandContext> =>
  context.flags.person === true ? { ...context, ...(await asPerson(context)) } : context;

const standingText = ({ t }: CommandContext, state: OutsideProgramState | null): string =>
  state === null ? t("outside.program.none") : t(`outside.standing.${state.standing}`);

const versionText = ({ t }: CommandContext, { version, versionAt }: OutsideProgramState): string =>
  version === null ? "-" : t("outside.versionAt", { version, at: formatTime(versionAt) });

function deliveryLines(context: CommandContext, delivery: OutsideDelivery): string[] {
  const { t, env } = context;
  const { at, askedBy, note, worse, canGoBack } = delivery;
  const language = localeFrom(env);
  return [
    `${formatTime(at)}: ${describeOutsideDelivery(delivery, language)}`,
    ...worse.map(
      (finding) => `  ${t(`outside.mark.${finding.state}`)} ${describeOutsideFinding(finding, language)}`,
    ),
    `  ${t("outside.askedBy", { who: askedBy })}${note === null ? "" : `, ${note}`}`,
    ...(canGoBack && delivery.previous !== null
      ? [`  ${t("outside.canGoBack", { version: delivery.previous })}`]
      : []),
  ];
}

function deliveriesText(
  context: CommandContext,
  { name }: OutsideSite,
  { program, deliveries }: OutsideDeliveryList,
): string {
  const { t } = context;
  return [
    renderFields([
      [t("outside.field.name"), name],
      [t("outside.field.program"), standingText(context, program)],
      ...(program?.delivers !== true
        ? []
        : ([
            [t("outside.field.version"), versionText(context, program)],
            [t("outside.field.versions"), program.versions],
          ] as const)),
    ]),
    "",
    ...(deliveries.length === 0
      ? [t("empty.outsideDeliveries", { name })]
      : deliveries.flatMap((delivery) => deliveryLines(context, delivery))),
  ].join("\n");
}

/** Makes the call, or has a person approve it, then says what came of the Action it began. */
async function begin(
  context: CommandContext,
  call: AskedCall,
  key: "outside.deliveryQueued" | "outside.backQueued",
  { name }: OutsideSite,
  params: Record<string, string>,
): Promise<CommandResult> {
  const { answers, approval } = await doOrAsk(context, [call]);
  const [action] = answers as ActionEntry[];
  return action === undefined
    ? { data: approval, text: () => "" }
    : started(context, action, key, name, params);
}

export const deliveryVerbs = (idOf: FindSite) => {
  const siteAt = async (context: CommandContext, named: string) =>
    context.api.outsideSites.read(await idOf(context.api, named));

  async function deliveries(context: CommandContext, from: number): Promise<CommandResult> {
    onlyFlags(context, "outside deliveries", ["limit"]);
    const named = oneArgument(context, from, "<site>");
    const limit = textFlag(context, "limit");
    const query = limit === undefined ? {} : { limit: positiveInteger(context, limit) };
    const site = await siteAt(context, named);
    const list = await context.api.outsideDeliveries.list(site.id, query);
    return { data: list, text: () => deliveriesText(context, site, list) };
  }

  async function deliver(asked: CommandContext, from: number): Promise<CommandResult> {
    onlyFlags(asked, "outside deliver", ["note", ...ASK_FLAGS]);
    const named = argument(asked, from, "<site>");
    const version = argument(asked, from + 1, "<version>");
    noMoreArguments(asked, from + 2);
    const context = await caller(asked);
    const site = await siteAt(context, named);
    const note = textFlag(context, "note");
    const body = { version, ...(note === undefined ? {} : { note }) };
    const path = `/api/v1/outside-sites/${site.id}/deliveries`;
    return begin(context, { method: "POST", path, body }, "outside.deliveryQueued", site, { version });
  }

  async function back(asked: CommandContext, from: number): Promise<CommandResult> {
    const { t } = asked;
    onlyFlags(asked, "outside back", ["yes", ...ASK_FLAGS]);
    const named = oneArgument(asked, from, "<site>");
    const context = await caller(asked);
    const site = await siteAt(context, named);
    const last = (await context.api.outsideDeliveries.list(site.id)).deliveries.find((one) => one.canGoBack);
    if (last === undefined || last.previous === null) {
      throw usage(t("outside.noWayBack", { name: site.name }));
    }
    const { id, version, previous } = last;
    requireYes(context, t("confirm.outsideBack", { name: site.name, version, previous }));
    const path = `/api/v1/outside-sites/${site.id}/deliveries/${id}/back`;
    return begin(context, { method: "POST", path }, "outside.backQueued", site, { version: previous });
  }

  async function version(context: CommandContext, from: number): Promise<CommandResult> {
    onlyFlags(context, "outside version", ["wait"]);
    const named = oneArgument(context, from, "<site>");
    const person = { ...context, ...(await asPerson(context)) };
    const site = await siteAt(person, named);
    const action = await person.api.outsideDeliveries.askVersion(site.id);
    return started(person, action, "outside.versionQueued", site.name);
  }

  function programText(context: CommandContext, site: OutsideSite, program: OutsideProgram): string {
    const { t } = context;
    const { state, steps, versions, stepMinutes, settleMinutes, key, digest } = program;
    /** What only says something of a program that puts versions online. */
    const ofVersions = (...field: [string, string]): [string, string][] => (state.delivers ? [field] : []);
    const { cron, ...setup } = outsideProgramSetup(program);
    const indented = (commands: string) =>
      commands
        .split("\n")
        .map((line) => `    ${line}`)
        .join("\n");
    return [
      renderFields([
        [t("outside.field.name"), site.name],
        [t("outside.field.program"), standingText(context, state)],
        [t("outside.field.seen"), formatTime(state.seenAt)],
        ...ofVersions(t("outside.field.version"), versionText(context, state)),
        ...ofVersions(t("outside.field.versions"), versions),
        [t("outside.field.stepMinutes"), String(stepMinutes)],
        ...ofVersions(t("outside.field.settleMinutes"), String(settleMinutes)),
        [
          t("outside.field.key"),
          key === null ? "-" : t("outside.by", { when: formatTime(key.madeAt), who: key.madeBy }),
        ],
        ["SHA-256", digest],
      ]),
      ...outsideStepNames.flatMap((step) => {
        const commands = steps[step];
        return commands === null ? [] : ["", `  ${step}`, indented(commands)];
      }),
      "",
      t("outside.program.install"),
      ...Object.values(setup).map((command) => `    ${command}`),
      t("outside.program.cron"),
      `    ${cron}`,
    ].join("\n");
  }

  const PROGRAM = {
    async save(context: CommandContext, from: number): Promise<CommandResult> {
      const { t } = context;
      onlyFlags(context, "outside program save", []);
      const named = argument(context, from, "<site>");
      const file = argument(context, from + 1, "<file.json>");
      noMoreArguments(context, from + 2);
      const raw = await readTextFile(context, file);
      let body: SaveOutsideProgramRequest;
      try {
        body = JSON.parse(raw) as SaveOutsideProgramRequest;
      } catch (error) {
        throw usage(t("usage.json", { reason: (error as Error).message }));
      }
      const { api } = await asPerson(context);
      const site = await api.outsideSites.read(await idOf(api, named));
      const program = await api.outsideDeliveries.saveProgram(site.id, body);
      return {
        data: program,
        text: () =>
          t(program.key === null ? "outside.program.savedFirst" : `outside.program.saved`, {
            name: site.name,
            standing: standingText(context, program.state),
          }),
      };
    },

    async key(context: CommandContext, from: number): Promise<CommandResult> {
      const { t, styles } = context;
      onlyFlags(context, "outside program key", []);
      const named = oneArgument(context, from, "<site>");
      const { api } = await asPerson(context);
      const site = await api.outsideSites.read(await idOf(api, named));
      const key = await api.outsideDeliveries.makeKey(site.id);
      context.warn(styles.dim(t("outside.program.keyOnce", { name: site.name })));
      return { data: key, text: () => key.text.trimEnd() };
    },

    async remove(context: CommandContext, from: number): Promise<CommandResult> {
      const { t } = context;
      onlyFlags(context, "outside program remove", ["yes"]);
      const named = oneArgument(context, from, "<site>");
      requireYes(context, t("confirm.outsideProgramRemove", { site: named }));
      const { api } = await asPerson(context);
      const site = await api.outsideSites.read(await idOf(api, named));
      await api.outsideDeliveries.removeProgram(site.id);
      return { data: { removed: site.id }, text: () => t("outside.program.removed", { name: site.name }) };
    },
  } as const;

  async function program(context: CommandContext, from: number): Promise<CommandResult> {
    const named = context.positionals[from];
    const verb = (Object.keys(PROGRAM) as (keyof typeof PROGRAM)[]).find((one) => one === named);
    if (verb !== undefined) {
      return PROGRAM[verb](context, from + 1);
    }
    onlyFlags(context, "outside program", ["source"]);
    const person = { ...context, ...(await asPerson(context)) };
    const site = await siteAt(person, oneArgument(context, from, "<site>"));
    const found = await person.api.outsideDeliveries.program(site.id);
    return {
      data: found,
      text: () => (context.flags.source === true ? found.text.trimEnd() : programText(person, site, found)),
    };
  }

  return { deliveries, deliver, back, version, program } as const;
};
