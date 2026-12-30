import { ClientError, type ServiceRef } from "@opsifier/client";
import {
  type AllowlistEntry,
  type AllowlistState,
  type CreateAllowlistEntryRequest,
  MAIN_NODE,
} from "@opsifier/contract";
import { asPerson } from "./accounts";
import { type AskedCall, askOptions, doOrAsk } from "./approvals";
import { renderTable } from "./format";
import {
  type Command,
  type CommandContext,
  type CommandResult,
  type Form,
  label,
  noMoreArguments,
  parseTarget,
  runForm,
  textFlag,
  usage,
} from "./shared";

/**
 * What is open without the password of a server. Each server keeps its own list, for the sites whose
 * visitors arrive there: the right one is found here, so that nobody has to know which.
 */

interface ServerList {
  /** `main` for the panel's own server. */
  server: string;
  state: AllowlistState;
}

interface Lists {
  read: ServerList[];
  /** Servers that could not say. */
  unread: Array<{ server: string; message: string }>;
}

const pathOn = (server: string): string =>
  server === MAIN_NODE
    ? "/api/v1/server-purpose/allowlist"
    : `/api/v1/nodes/${encodeURIComponent(server)}/server-purpose/allowlist`;

async function listsOf({ api }: CommandContext): Promise<Lists> {
  const main = { server: MAIN_NODE, state: await api.server.exemptions() };
  const { nodes } = await api.nodes();
  const others = await Promise.allSettled(nodes.map(({ name }) => api.server.on(name).exemptions()));
  const lists: Lists = { read: [main], unread: [] };
  for (const [index, answer] of others.entries()) {
    const server = nodes[index]?.name ?? "-";
    if (answer.status === "fulfilled") {
      lists.read.push({ server, state: answer.value });
    } else {
      lists.unread.push({ server, message: (answer.reason as Error).message });
    }
  }
  return lists;
}

const unreadLines = ({ t }: CommandContext, { unread }: Lists): string[] =>
  unread.map((server) => t("exemptions.unread", { ...server }));

const isOf = (target: ServiceRef) => (one: ServiceRef) =>
  one.project === target.project && one.service === target.service;

/** What an entry lets through, in few words. */
function openText({ t }: CommandContext, entry: Omit<CreateAllowlistEntryRequest, keyof ServiceRef>): string {
  const { kind, value, path } = entry as AllowlistEntry;
  return kind === "ip" ? t("exemptions.from", { value }) : kind === "method" ? `${value} ${path}` : value;
}

async function list(context: CommandContext, next: number): Promise<CommandResult> {
  const { t, positionals } = context;
  noMoreArguments(context, next + 1);
  const named = positionals[next];
  const isWanted = named === undefined ? () => true : isOf(parseTarget(context, named));
  const lists = await listsOf(context);
  const entries = lists.read.flatMap(({ server, state }) =>
    state.entries.filter(isWanted).map((entry) => ({ server, ...entry })),
  );
  return {
    data: { exemptions: entries, unread: lists.unread },
    text: () =>
      [
        entries.length === 0
          ? t("empty.exemptions")
          : renderTable(
              [t("col.exemptServer"), t("col.service"), t("col.open"), t("col.id")],
              entries.map((entry) => [entry.server, label(entry), openText(context, entry), entry.id]),
            ),
        ...unreadLines(context, lists),
      ].join("\n"),
  };
}

type Opening = { kind: "path"; value: string } | { kind: "ip"; value: string } | MethodOpening;
type MethodOpening = { kind: "method"; value: string; path: string };

function openingsOf(context: CommandContext): Opening[] {
  const { flags, t } = context;
  const paths = (flags.path as string[] | undefined) ?? [];
  const addresses = (flags.ip as string[] | undefined) ?? [];
  const method = textFlag(context, "method")?.toUpperCase();
  if ((paths.length === 0) === (addresses.length === 0) || (method !== undefined && paths.length === 0)) {
    throw usage(t("usage.exemption"));
  }
  return addresses.length > 0
    ? addresses.map((value) => ({ kind: "ip", value }))
    : paths.map((path) =>
        method === undefined ? { kind: "path", value: path } : { kind: "method", value: method, path },
      );
}

/** The server whose password the visitors of a service meet: the panel's own first, as they do. */
function listFor(context: CommandContext, lists: Lists, target: ServiceRef): ServerList {
  const { t } = context;
  const named = textFlag(context, "server");
  const found = lists.read.find(
    ({ server, state }) => (named === undefined || server === named) && state.services.some(isOf(target)),
  );
  if (found !== undefined) {
    return found;
  }
  throw new ClientError(
    "not_found",
    [
      t(named === undefined ? "exemptions.nowhere" : "exemptions.notThere", {
        target: label(target),
        server: named ?? "-",
      }),
      ...unreadLines(context, lists),
    ].join("\n"),
    404,
  );
}

const sameOpening = (target: ServiceRef, opening: Opening) => (entry: AllowlistEntry) =>
  isOf(target)(entry) &&
  entry.kind === opening.kind &&
  entry.value === opening.value &&
  entry.path === (opening.kind === "method" ? opening.path : undefined);

/** The panel's answer to each call, and what a person who was asked said. */
interface Changed {
  changed: AllowlistEntry[];
  /** Open already: nothing was asked for those. */
  already: AllowlistEntry[];
  approval: Awaited<ReturnType<typeof doOrAsk>>["approval"];
}

async function change(
  context: CommandContext,
  calls: AskedCall[],
  already: AllowlistEntry[] = [],
): Promise<Changed> {
  const { answers, approval } = await doOrAsk(context, calls);
  return { changed: answers as AllowlistEntry[], already, approval };
}

/** Who the calls are made as: the person signed in, when that was asked for. */
const caller = async (context: CommandContext): Promise<CommandContext> =>
  context.flags.person === true ? { ...context, ...(await asPerson(context)) } : context;

const isWaiting = ({ approval }: Changed): boolean => approval?.status === "waiting";

/** Somebody opened them while the request waited: nothing was left to do, and no answer names them. */
const openedMeanwhile = ({ approval }: Changed): CreateAllowlistEntryRequest[] =>
  (approval?.calls ?? [])
    .filter(({ outcome }) => outcome !== null && outcome.answer === null)
    .map(({ body }) => body as CreateAllowlistEntryRequest);

async function add(asked: CommandContext, next: number): Promise<CommandResult> {
  const { t, positionals } = asked;
  const targets = positionals.slice(next).map((value) => parseTarget(asked, value));
  if (targets.length === 0) {
    throw usage(t("usage.missingArgument", { name: "<project>/<service>" }));
  }
  const openings = openingsOf(asked);
  const context = await caller(asked);
  const lists = await listsOf(context);
  const already: AllowlistEntry[] = [];
  const calls: AskedCall[] = [];
  for (const target of targets) {
    const { server, state } = listFor(context, lists, target);
    for (const opening of openings) {
      const known = state.entries.find(sameOpening(target, opening));
      if (known !== undefined) {
        already.push(known);
      } else {
        calls.push({ method: "POST", path: pathOn(server), body: { ...target, ...opening } });
      }
    }
  }
  const data = await change(context, calls, already);
  return {
    data,
    text: () =>
      [
        ...[...already, ...openedMeanwhile(data)].map((entry) =>
          t("exemptions.already", { target: label(entry), what: openText(context, entry) }),
        ),
        ...(isWaiting(data)
          ? []
          : data.changed.map((entry) =>
              t("exemptions.added", { target: label(entry), what: openText(context, entry), id: entry.id }),
            )),
      ].join("\n"),
  };
}

async function remove(asked: CommandContext, next: number): Promise<CommandResult> {
  const { t, positionals } = asked;
  const ids = positionals.slice(next);
  if (ids.length === 0) {
    throw usage(t("usage.missingArgument", { name: "<id>" }));
  }
  const context = await caller(asked);
  const lists = await listsOf(context);
  const found = ids.map((id) => {
    for (const { server, state } of lists.read) {
      const entry = state.entries.find((one) => one.id === id);
      if (entry !== undefined) {
        return { server, entry };
      }
    }
    throw new ClientError(
      "not_found",
      [t("exemptions.unknown", { id }), ...unreadLines(context, lists)].join("\n"),
      404,
    );
  });
  const { approval } = await change(
    context,
    found.map(({ server, entry }) => ({ method: "DELETE", path: `${pathOn(server)}/${entry.id}` })),
  );
  const data = { removed: approval?.status === "waiting" ? [] : found.map(({ entry }) => entry), approval };
  return {
    data,
    text: () =>
      data.removed
        .map((entry) => t("exemptions.removed", { target: label(entry), what: openText(context, entry) }))
        .join("\n"),
  };
}

const CHANGE_FLAGS = ["person", ...Object.keys(askOptions)];

const FORMS: Record<string, Form> = {
  "": { run: list },
  add: { flags: ["path", "ip", "method", "server", ...CHANGE_FLAGS], run: add },
  remove: { flags: CHANGE_FLAGS, run: remove },
};

export const EXEMPTIONS_COMMAND: Command = {
  name: "exemptions",
  group: "other",
  args: "[<project>/<service>]",
  verbs: ["add", "remove"],
  more: [
    'exemptions add <project>/<service>… --path <path> [--method <METHOD>] --reason "…"',
    'exemptions add <project>/<service>… --ip <address> --reason "…"',
    'exemptions remove <id>… --reason "…"',
  ],
  options: {
    path: { type: "string", multiple: true, description: "flag.exemptPath" },
    ip: { type: "string", multiple: true, description: "flag.exemptIp" },
    method: { type: "string", description: "flag.exemptMethod" },
    server: { type: "string", description: "flag.exemptServer" },
    person: { type: "boolean", description: "flag.person" },
    ...askOptions,
  },
  run: (context) => runForm(context, "exemptions", FORMS),
};
