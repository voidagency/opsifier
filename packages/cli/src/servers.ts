import { ClientError } from "@opsifier/client";
import type {
  PrivateLink,
  PrivateNetworkState,
  PrivateServer,
  ProjectMovePlan,
  ProjectNetworkState,
} from "@opsifier/contract";
import { asPerson } from "./accounts";
import { formatTime, renderTable } from "./format";
import {
  argument,
  type Command,
  type CommandContext,
  type CommandResult,
  noMoreArguments,
  oneArgument,
  onlyFlags,
  parseTarget,
  positiveInteger,
  requireYes,
  started,
  textFlag,
  usage,
  verbOf,
  waitOption,
  yesOption,
} from "./shared";

/**
 * What goes from one server of the panel to another: a project, or one of its services, and the private
 * network over which what ends up apart goes on talking.
 */

const kilobyte = 1024;

function sizeText(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  const step = bytes < 1 ? 0 : Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(kilobyte)));
  const value = bytes / kilobyte ** step;
  return `${value < 10 && step > 0 ? value.toFixed(1) : Math.round(value)} ${units[step]}`;
}

const bullets = (lines: readonly string[]): string[] => lines.map((line) => `  - ${line}`);

/** What goes, what stands in the way and what changes, as the panel says it. */
function planText({ t }: CommandContext, project: string, plan: ProjectMovePlan): string {
  const { from, to, service, services, restarts, privateNetwork, volumeBytes, blockers, warnings } = plan;
  const named = service === null ? project : `${project}/${service}`;
  return [
    t("move.way", { target: named, from, to }),
    renderTable(
      [t("col.service"), t("col.type"), t("col.data")],
      services.map(({ name, type, volumeBytes: bytes }) => [name, type, bytes === 0 ? "-" : sizeText(bytes)]),
    ),
    t("move.size", { size: sizeText(volumeBytes) }),
    ...restarts.map((entry) => t("move.restarts", { service: entry.service, server: entry.server })),
    ...(service !== null && (privateNetwork.enabled || privateNetwork.turnsOn)
      ? [t("move.sameAddress", { service })]
      : []),
    ...(warnings.length === 0
      ? []
      : [t("move.warnings"), ...bullets(warnings.map(({ message }) => message))]),
    ...(blockers.length === 0
      ? []
      : [t("move.blockers"), ...bullets(blockers.map(({ message }) => message))]),
  ].join("\n");
}

async function move(context: CommandContext): Promise<CommandResult> {
  const { t, api, flags } = context;
  const named = oneArgument(context, 0, "<project>[/<service>]");
  const to = textFlag(context, "to");
  if (to === undefined) {
    throw usage(t("usage.moveTo"));
  }
  const { project, service } = named.includes("/")
    ? parseTarget(context, named)
    : { project: named, service: undefined };
  const privateNetwork = flags["no-private-network"] !== true;
  if (!privateNetwork && service === undefined) {
    throw usage(t("usage.moveNetwork"));
  }
  const from = textFlag(context, "from");
  const asked = service === undefined ? {} : { service, privateNetwork };
  const plan = await api.movePlan(project, { from, to, ...asked });
  if (flags.check === true) {
    return { data: plan, text: () => planText(context, project, plan) };
  }
  const said = planText(context, project, plan);
  if (plan.blockers.length > 0) {
    throw new ClientError("move_blocked", said, 409);
  }
  requireYes(context, `${said}\n${t("confirm.move")}`);
  // From the server the plan was made for: what was read is what is done.
  const action = await api.moveProject(project, {
    from: plan.from,
    to: plan.to,
    ...asked,
    confirm: service ?? project,
  });
  return started(context, action, "move.queued", named, { from: plan.from, to: plan.to });
}

function linkText({ t }: CommandContext, link: PrivateLink, servers: readonly PrivateServer[]): string[] {
  const [one, other] = link.servers;
  const portOf = (name: string) => servers.find(({ server }) => server === name)?.port ?? "-";
  const states = link.servers.map((name) => servers.find(({ server }) => server === name)?.state);
  const starting = states.includes("starting") && !states.includes("failed");
  const state = t(
    link.connected === null
      ? "network.unknown"
      : link.connected
        ? "network.meet"
        : starting
          ? "network.starting"
          : "network.apart",
    { one, other },
  );
  return [
    link.lastSeenAt === null ? state : `${state} ${t("network.seen", { when: formatTime(link.lastSeenAt) })}`,
    // One that says what is wrong with it is not a matter of ports.
    ...(link.connected === false && states.every((state) => state === "up")
      ? [t("network.door", { one, other, onePort: portOf(one), otherPort: portOf(other) })]
      : []),
  ];
}

/** What keeps a server off the network, in the words of whoever may be told. */
const problemText = ({ t }: CommandContext, { server, port, problem }: PrivateServer): string[] =>
  problem === null
    ? []
    : [
        [t(`network.problem.${problem.code}`, { server, port }), problem.detail ?? ""]
          .filter((part) => part !== "")
          .join(" "),
      ];

function serversText(context: CommandContext, { servers, links }: PrivateNetworkState): string {
  const { t } = context;
  return [
    renderTable(
      [t("col.node"), t("col.state"), t("col.address"), t("col.udpPort")],
      servers.map(({ server, state, address, port }) => [
        server,
        t(`network.state.${state}`),
        address ?? "-",
        String(port),
      ]),
    ),
    ...servers.flatMap((server) => problemText(context, server)),
    ...links.flatMap((link) => linkText(context, link, servers)),
  ].join("\n");
}

function projectText(context: CommandContext, project: string, state: ProjectNetworkState): string {
  const { t } = context;
  const { enabled, servers, links, endpoints } = state;
  return [
    t(enabled ? "network.on" : "network.off", { project }),
    ...(enabled ? servers.flatMap((server) => problemText(context, server)) : []),
    ...links.flatMap((link) => linkText(context, link, servers)),
    ...(endpoints.length === 0
      ? []
      : [
          renderTable(
            [t("col.service"), t("col.privateAddress"), t("col.node"), t("col.reachedFrom")],
            endpoints.map(({ service, host, port, server, reachableFrom }) => [
              service,
              port === null ? host : `${host}:${port}`,
              server,
              reachableFrom.join(", "),
            ]),
          ),
        ]),
  ].join("\n");
}

async function network(context: CommandContext): Promise<CommandResult> {
  const { t, api } = context;
  const { verb, from } = verbOf(context, ["on", "off", "port"] as const);
  onlyFlags(context, `network ${verb ?? ""}`.trim(), verb === "off" ? ["yes"] : []);
  if (verb === "port") {
    const server = argument(context, from, "<node | main>");
    const port = positiveInteger(context, oneArgument(context, from + 1, "<port>"));
    // A port a server listens on is a setting of that server: a person changes it, never a key.
    const state = await (await asPerson(context)).api.setPrivatePort(server, port);
    return { data: state, text: () => serversText(context, state) };
  }
  if (verb === undefined && context.positionals.length === 0) {
    noMoreArguments(context, 0);
    const state = await api.privateNetwork();
    return { data: state, text: () => serversText(context, state) };
  }
  const project = oneArgument(context, from, "<project>");
  if (verb === "off") {
    requireYes(context, t("confirm.networkOff", { project }));
  }
  const state =
    verb === undefined
      ? await api.projectNetwork(project)
      : await api.turnProjectNetwork(project, verb === "on");
  return { data: state, text: () => projectText(context, project, state) };
}

export const SERVERS_COMMANDS: readonly Command[] = [
  {
    name: "move",
    group: "everyday",
    args: "<project>[/<service>] --to <node | main> [--from <node | main>] --yes [--wait]",
    more: [
      "move <project>/<service> --to <node | main> --no-private-network --yes",
      "move <project>[/<service>] --to <node | main> --check",
    ],
    options: {
      to: { type: "string", description: "flag.moveTo" },
      from: { type: "string", description: "flag.moveFrom" },
      check: { type: "boolean", description: "flag.moveCheck" },
      "no-private-network": { type: "boolean", description: "flag.noPrivateNetwork" },
      ...yesOption,
      ...waitOption,
    },
    run: move,
  },
  {
    name: "network",
    group: "everyday",
    verbs: ["on", "off", "port"],
    args: "[<project>]",
    more: ["network on <project>", "network off <project> --yes", "network port <node | main> <port>"],
    options: { ...yesOption },
    run: network,
  },
];
