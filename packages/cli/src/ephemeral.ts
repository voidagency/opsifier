import {
  type CapacityGateSettings,
  type CapacityGateState,
  MAIN_NODE,
  type ProjectSummary,
  type SetProjectExpiryRequest,
  versionJump,
} from "@opsifier/contract";
import pkg from "../package.json" with { type: "json" };
import { asPerson } from "./accounts";
import { formatTime, renderTable } from "./format";
import { namesAway } from "./nodes";
import {
  argument,
  type Command,
  type CommandContext,
  type CommandResult,
  type Form,
  noMoreArguments,
  type OptionSpec,
  oneArgument,
  onlyFlags,
  positiveInteger,
  requireYes,
  runForm,
  started,
  textFlag,
  usage,
  verbOf,
  waitOption,
  yesOption,
} from "./shared";

/**
 * Projects that are not here to stay: a copy to try something on, the date a project is removed on, and
 * the limits past which the server holds such projects back.
 */

const MINUTE_MS = 60_000;
const UNIT_MS = {
  m: MINUTE_MS,
  h: 60 * MINUTE_MS,
  d: 24 * 60 * MINUTE_MS,
  w: 7 * 24 * 60 * MINUTE_MS,
} as const;

/** `7d`, `12h`, `90m` or `2w`, in milliseconds. A number without its unit is too easy to read two ways. */
export function durationMs(text: string): number | undefined {
  const [, count, unit] = /^(\d+)([mhdw])$/.exec(text.trim()) ?? [];
  return count === undefined ? undefined : Number(count) * UNIT_MS[unit as keyof typeof UNIT_MS];
}

/**
 * That long from now, or a date with its time. One that names no time zone is read in this machine's.
 * A date alone is refused, as it says neither its start nor its end.
 */
function dateFrom(context: CommandContext, value: string): string {
  const text = value.trim();
  const duration = durationMs(text);
  const at =
    duration !== undefined
      ? Date.now() + duration
      : /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(text)
        ? Date.parse(text.replace(" ", "T"))
        : Number.NaN;
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) {
    throw usage(context.t("usage.expiry", { value }));
  }
  return date.toISOString();
}

/** What `create` and `duplicate` take to make a project that goes by itself. */
export const expiryOptions: Record<string, OptionSpec> = {
  expires: { type: "string", description: "flag.expires" },
  "delete-volumes": { type: "boolean", description: "flag.deleteVolumes" },
};

/** The date asked for with --expires, for a project about to be made. */
export function expiryFlag(context: CommandContext): SetProjectExpiryRequest | undefined {
  const value = textFlag(context, "expires");
  const deleteVolumes = context.flags["delete-volumes"] === true;
  if (value === undefined) {
    if (deleteVolumes) {
      throw usage(context.t("usage.deleteVolumesAlone"));
    }
    return undefined;
  }
  return { expiresAt: dateFrom(context, value), deleteVolumes };
}

export const closedOption: Record<string, OptionSpec> = {
  "closed-network": { type: "boolean", description: "flag.closedNetwork" },
};

/** What --closed-network and --open-network say of a project about to be made. Neither, a copy is as its original is. */
export function networkFlag(context: CommandContext): { closedNetwork?: boolean } {
  const [closed, open] = [context.flags["closed-network"] === true, context.flags["open-network"] === true];
  if (closed && open) {
    throw usage(context.t("usage.networkBothWays"));
  }
  return closed || open ? { closedNetwork: closed } : {};
}

/** When a project goes and what goes with it, or that it stays. */
export function expiryText({ t }: CommandContext, { name, expiry }: ProjectSummary): string {
  if (expiry === null) {
    return t("expiry.none", { project: name });
  }
  return [
    t(expiry.deleteVolumes ? "expiry.withVolumes" : "expiry.keepsVolumes", {
      project: name,
      date: formatTime(expiry.expiresAt),
    }),
    ...(expiry.removing ? [t("expiry.removing")] : []),
    ...(expiry.blocked === null ? [] : [t("expiry.blocked", { reason: expiry.blocked })]),
  ].join("\n");
}

async function expiry(context: CommandContext): Promise<CommandResult> {
  const { t, flags, api } = context;
  const { verb, from } = verbOf(context, ["set", "clear"] as const);
  onlyFlags(
    context,
    `expiry ${verb ?? ""}`.trim(),
    verb === "set" ? ["delete-volumes", "keep-volumes", "yes"] : [],
  );
  const name = argument(context, from, "<project>");

  if (verb !== "set") {
    noMoreArguments(context, from + 1);
    const project = await (verb === "clear" ? api.clearExpiry(name) : api.project(name));
    return { data: project, text: () => expiryText(context, project) };
  }

  const expiresAt = dateFrom(context, oneArgument(context, from + 1, "<7d | date>"));
  if (flags["delete-volumes"] === true && flags["keep-volumes"] === true) {
    throw usage(t("usage.volumesBothWays"));
  }
  const current = await api.project(name);
  // Moving the date leaves what was chosen about the volumes as it was.
  const deleteVolumes =
    flags["keep-volumes"] !== true &&
    (flags["delete-volumes"] === true || current.expiry?.deleteVolumes === true);
  requireYes(
    context,
    t(deleteVolumes ? "confirm.expiryVolumes" : "confirm.expiry", {
      project: name,
      count: current.services.length,
      date: formatTime(expiresAt),
    }),
  );
  const project = await api.setExpiry(name, { expiresAt, deleteVolumes });
  return { data: project, text: () => expiryText(context, project) };
}

/** A panel older than this command may copy no more than what is on its own server, and only its log says so. */
async function warnOlderPanel(context: CommandContext, source: string): Promise<void> {
  const services = namesAway((await context.api.project(source)).services);
  const panel = services === "" ? undefined : await context.api.systemInfo().catch(() => undefined);
  if (panel !== undefined && versionJump(panel.version, pkg.version) !== null) {
    context.warn(context.t("duplicate.olderPanel", { panel: panel.version, services }));
  }
}

async function duplicate(context: CommandContext): Promise<CommandResult> {
  const { flags } = context;
  const source = argument(context, 0, "<project>");
  const name = oneArgument(context, 1, "<new name>");
  const expiry = expiryFlag(context);
  const network = networkFlag(context);
  await warnOlderPanel(context, source);
  const action = await context.api.duplicateProject(source, {
    name,
    data: flags["no-data"] === true ? "none" : "copy",
    deploy: flags["no-deploy"] !== true,
    ...(expiry === undefined ? {} : { expiry }),
    ...network,
    ...(flags["hold-mail"] === true ? { holdMail: true } : {}),
  });
  return started(context, action, "duplicate.queued", name, { source });
}

const percent = (value: number | null): string => (value === null ? "-" : `${Math.round(value)} %`);

function capacityText({ t }: CommandContext, { settings, readings, refusal }: CapacityGateState): string {
  if (!settings.enabled) {
    return t("capacity.off");
  }
  return [
    t("capacity.on"),
    renderTable(
      [t("col.what"), t("col.limit"), t("col.now")],
      [
        [t("field.memory"), percent(settings.memoryPercent), percent(readings.memoryPercent)],
        [t("field.cpu"), percent(settings.cpuPercent), percent(readings.cpuPercent)],
        [t("field.disk"), percent(settings.diskPercent), percent(readings.diskPercent)],
      ],
    ),
    refusal === null ? t("capacity.open") : t("capacity.held", { reason: refusal }),
  ].join("\n");
}

/** The limits of the server `--node` names, or of the panel's own: each one has its own. */
async function gateOf(context: CommandContext) {
  const node = textFlag(context, "node");
  const { server } = (await asPerson(context)).api;
  return node === undefined || node === MAIN_NODE ? server : server.on(node);
}

/** Saves the limits with one thing changed: the panel takes them all at once. */
async function changeCapacity(
  context: CommandContext,
  next: number,
  change: Partial<CapacityGateSettings>,
): Promise<CommandResult> {
  noMoreArguments(context, next);
  const server = await gateOf(context);
  const { settings } = await server.capacityGate();
  const saved = await server.saveCapacityGate({ ...settings, ...change });
  return { data: saved, text: () => capacityText(context, saved) };
}

const CAPACITY_FORMS: Readonly<Record<string, Form>> = {
  "": {
    flags: ["node"],
    async run(context, next) {
      noMoreArguments(context, next);
      const state = await (await gateOf(context)).capacityGate();
      return { data: state, text: () => capacityText(context, state) };
    },
  },
  on: { flags: ["node"], run: (context, next) => changeCapacity(context, next, { enabled: true }) },
  off: { flags: ["node"], run: (context, next) => changeCapacity(context, next, { enabled: false }) },
  set: {
    flags: ["node", "memory", "cpu", "disk"],
    run(context, next) {
      const limits = Object.entries({
        memoryPercent: textFlag(context, "memory"),
        cpuPercent: textFlag(context, "cpu"),
        diskPercent: textFlag(context, "disk"),
      }).filter((entry): entry is [string, string] => entry[1] !== undefined);
      if (limits.length === 0) {
        throw usage(context.t("usage.capacityNothing"));
      }
      return changeCapacity(
        context,
        next,
        Object.fromEntries(limits.map(([name, value]) => [name, positiveInteger(context, value)])),
      );
    },
  },
};

export const EPHEMERAL_COMMANDS: readonly Command[] = [
  {
    name: "duplicate",
    group: "everyday",
    args: "<project> <new name> [--no-data] [--no-deploy] [--expires 7d [--delete-volumes]] [--wait]",
    more: ["duplicate <project> <new name> [--hold-mail] [--closed-network | --open-network]"],
    options: {
      "no-data": { type: "boolean", description: "flag.noData" },
      "no-deploy": { type: "boolean", description: "flag.noDeploy" },
      ...expiryOptions,
      ...closedOption,
      "open-network": { type: "boolean", description: "flag.openNetwork" },
      "hold-mail": { type: "boolean", description: "flag.holdMail" },
      ...waitOption,
    },
    run: duplicate,
  },
  {
    name: "expiry",
    group: "everyday",
    verbs: ["set", "clear"],
    args: "<project>",
    more: [
      "expiry set <project> <7d | 2026-12-31T18:00> [--delete-volumes | --keep-volumes] --yes",
      "expiry clear <project>",
    ],
    options: {
      "delete-volumes": { type: "boolean", description: "flag.deleteVolumes" },
      "keep-volumes": { type: "boolean", description: "flag.keepVolumes" },
      ...yesOption,
    },
    run: expiry,
  },
  {
    name: "capacity",
    group: "other",
    verbs: ["on", "off", "set"],
    args: "[on | off] [--node <name>]",
    more: ["capacity set [--memory 85] [--cpu 90] [--disk 80] [--node <name>]"],
    options: {
      node: { type: "string", description: "flag.capacityNode" },
      memory: { type: "string", description: "flag.memoryLimit" },
      cpu: { type: "string", description: "flag.cpuLimit" },
      disk: { type: "string", description: "flag.diskLimit" },
    },
    run: (context) => runForm(context, "capacity", CAPACITY_FORMS),
  },
];
