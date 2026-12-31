import {
  MAIN_NODE,
  type ManagedNode,
  type ManagedNodeList,
  type NodeStatus,
  type ProjectSummary,
  type ServiceStatus,
  type ServiceSummary,
} from "@opsifier/contract";
import { formatTime, renderTable } from "./format";
import { type Command, type CommandContext, noMoreArguments, type OptionSpec, textFlag } from "./shared";

/**
 * The servers a panel manages beside its own: the list of them, what `--node` narrows a list to, and
 * where the lists say things are. With a panel that has its own server alone, nothing of this shows.
 */

type Placed = Pick<ServiceSummary, "node">;

export const nodeOption: Record<string, OptionSpec> = {
  node: { type: "string", description: "flag.node" },
};

/**
 * The server `--node` names, once the panel has said that it has one: with a mistyped name, a list
 * would only come out empty.
 */
export async function chosenNode(context: CommandContext): Promise<string | undefined> {
  const name = textFlag(context, "node");
  if (name !== undefined && name !== MAIN_NODE) {
    await context.api.node(name);
  }
  return name;
}

/** What these projects have on one server. One with no service yet is on the panel's own. */
export function projectsOn(
  node: string | undefined,
  projects: readonly ProjectSummary[],
): readonly ProjectSummary[] {
  if (node === undefined) {
    return projects;
  }
  const isThere = (placed: Placed) => (placed.node ?? MAIN_NODE) === node;
  return projects
    .filter(({ services }) => (services.length === 0 ? isThere({ node: null }) : services.some(isThere)))
    .map((project) => ({ ...project, services: project.services.filter(isThere) }));
}

/** A column that says where each row is, for a list with something on a node. No column otherwise. */
export function nodeColumn(context: CommandContext, items: readonly Placed[]) {
  const shown = items.some(({ node }) => node != null);
  return {
    header: shown ? [context.t("col.node")] : [],
    of: (item: Placed | null): string[] => (shown ? [item === null ? "" : (item.node ?? MAIN_NODE)] : []),
  };
}

/** The same for one thing read in detail: a line when it is on a node. */
export const nodeField = (context: CommandContext, { node }: Placed): Array<[string, string]> =>
  node == null ? [] : [[context.t("field.node"), node]];

/** Those that are on a node, each with its name. */
export const namesAway = (services: readonly ServiceSummary[]): string =>
  services
    .filter(({ node }) => node != null)
    .map(({ projectName, name, node }) => `${projectName}/${name} (${node})`)
    .join(", ");

/** Says on the way which services something leaves out for now, because they are on a node. */
export function warnLeftOut(context: CommandContext, services: readonly ServiceSummary[]): void {
  const away = namesAway(services);
  if (away !== "") {
    context.warn(context.t("node.leftOut", { services: away }));
  }
}

/** Painted like the state of a service that means as much. */
const LOOKS_LIKE: Record<NodeStatus, ServiceStatus> = {
  waiting: "stopped",
  connecting: "starting",
  connected: "running",
  unreachable: "unknown",
  blocked: "failing",
};

/** What there is to know or to do about a node, for whoever may be told. */
function noteOf({ t }: CommandContext, { status, closed, details, current }: ManagedNode): string {
  if (details?.problem != null) {
    return t(`node.problem.${details.problem.code}`, {
      address: details.address ?? "-",
      port: details.port ?? "-",
    });
  }
  if (details?.update != null) {
    return t(`node.update.${details.update.state}`, { version: details.update.version });
  }
  if (!current) {
    return t("node.outdated");
  }
  if (status === "connected" && (details?.visitors === "link" || details?.visitors === "none")) {
    return t(`node.visitors.${details.visitors}`);
  }
  return closed ? t("node.closed") : "";
}

/** The panel answers as it is, so one of another version may say nothing of its own server. */
function nodesText(
  context: CommandContext,
  { main, nodes }: Pick<ManagedNodeList, "nodes"> & Partial<ManagedNodeList>,
): string {
  const { t, styles } = context;
  if (nodes.length === 0) {
    return t("empty.nodes");
  }
  const states = new Map(nodes.map(({ name, status }) => [name, LOOKS_LIKE[status]]));
  const table = renderTable(
    [
      t("col.node"),
      t("col.state"),
      t("col.since"),
      t("col.services"),
      t("col.version"),
      t("col.address"),
      t("col.note"),
    ],
    nodes.map((node) => [
      node.name,
      t(`node.status.${node.status}`),
      formatTime(node.since),
      String(node.services),
      node.version ?? "-",
      node.details?.address ?? "-",
      noteOf(context, node),
    ]),
    (padded, [name = ""], column) => {
      const state = states.get(name);
      return column === 1 && state !== undefined ? styles.state(state, padded) : padded;
    },
  );
  return [
    table,
    styles.dim(t("node.main")),
    ...(main?.closed === true ? [styles.dim(t("node.mainClosed"))] : []),
  ].join("\n");
}

export const NODES_COMMAND: Command = {
  name: "nodes",
  group: "everyday",
  args: "",
  async run(context) {
    noMoreArguments(context, 0);
    const list = await context.api.nodes();
    return { data: list, text: () => nodesText(context, list) };
  },
};
