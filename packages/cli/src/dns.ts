import { ClientError } from "@opsifier/client";
import {
  type DnsAccountList,
  type DnsChange,
  type DnsName,
  type DnsNameDetail,
  type DnsNameList,
  type DnsTarget,
  type DnsZone,
  dnsTarget,
  MAIN_NODE,
} from "@opsifier/contract";
import { asPerson } from "./accounts";
import { formatTime, renderTable } from "./format";
import {
  type Command,
  type CommandContext,
  type CommandResult,
  type Form,
  noMoreArguments,
  oneArgument,
  requireYes,
  runForm,
  started,
  textFlag,
  waitOption,
  yesOption,
} from "./shared";

/**
 * Where the names of the panel's domains lead, and sending them to one of its servers. One name at a time:
 * a script that has several stops at the first that fails, with the others still where they were.
 */

const inWords = ({ t }: CommandContext, leads: readonly string[]): string =>
  leads.length === 0 ? t("dns.nowhere") : leads.join(", ");

function leadsText(context: CommandContext, { leadsTo, follows }: DnsName): string {
  const leads = inWords(context, leadsTo);
  return follows === null ? leads : context.t("dns.follows", { leads, name: follows });
}

function namesText(context: CommandContext, { names, problems }: DnsNameList): string {
  const { t } = context;
  const unread = problems.map(({ zone, message }) => t("dns.unread", { zone, message }));
  if (names.length === 0) {
    return [...unread, ...(problems.length === 0 ? [t("empty.dnsNames")] : [])].join("\n");
  }
  return [
    renderTable(
      [t("col.dnsName"), t("col.state"), t("col.leadsTo"), t("col.answeredBy"), t("col.note")],
      names.map((name) => [
        name.name,
        t(`dns.state.${name.state}`),
        leadsText(context, name),
        name.services.map(({ project, service }) => `${project}/${service}`).join(", ") || "-",
        name.locked === null ? "" : t(`dns.lock.${name.locked}`),
      ]),
    ),
    ...unread,
  ].join("\n");
}

/** What is there to know of one name before it goes anywhere. */
function detailLines(context: CommandContext, name: DnsNameDetail): string[] {
  const { t } = context;
  return [
    t("dns.now", { name: name.name, from: leadsText(context, name) }),
    ...(name.locked === null
      ? []
      : [t("dns.locked", { name: name.name, reason: t(`dns.lock.${name.locked}`) })]),
    ...(name.followers.length === 0 ? [] : [t("dns.followers", { names: name.followers.join(", ") })]),
  ];
}

/** `--to`: an address, or a server of the panel along with the address it is known by. */
function targetOf(context: CommandContext, { servers }: DnsNameDetail): { to: DnsTarget; address: string } {
  const value = textFlag(context, "to") ?? MAIN_NODE;
  const outside = dnsTarget.safeParse({ address: value });
  if (outside.success) {
    return { to: outside.data, address: value };
  }
  const server = servers.find(({ node }) => node === value);
  if (server === undefined) {
    const known = servers.map(({ node }) => node).join(", ") || "-";
    throw new ClientError(
      "dns_unknown_server",
      context.t("dns.unknownServer", { server: value, servers: known }),
      400,
    );
  }
  return { to: { node: server.node }, address: server.address };
}

async function point(context: CommandContext, next: number): Promise<CommandResult> {
  const { t, api, flags } = context;
  const looked = await api.dnsName(oneArgument(context, next, "<name>"));
  const { name, leadsTo, locked } = looked;
  const { to, address } = targetOf(context, looked);
  const isThere = leadsTo.length === 1 && leadsTo[0] === address;
  const said = [
    ...detailLines(context, looked),
    ...(locked === null
      ? [
          t(isThere ? "dns.already" : "dns.then", { to: address }),
          ...(isThere || leadsTo.length === 0 ? [] : [t("dns.kept", { seconds: looked.keptFor })]),
          ...("node" in to && !looked.answered && looked.followers.length === 0
            ? [t("dns.notAnswered", { name })]
            : []),
        ]
      : []),
  ].join("\n");
  if (flags.check === true) {
    return { data: looked, text: () => said };
  }
  if (locked !== null) {
    throw new ClientError(`dns_${locked}`, said, 409);
  }
  // A name that leads nowhere has no visitors to take from anybody.
  if (!isThere && leadsTo.length > 0) {
    requireYes(context, `${said}\n${t("confirm.dnsPoint")}`);
  }
  // A key only sends a name something here answers on, and only to this panel's servers.
  const isForAPerson = name.startsWith("*.") || "address" in to || !looked.answered;
  const { api: caller } = isForAPerson ? await asPerson(context) : context;
  return started(context, await caller.pointDnsName(name, { to, seen: looked.seen }), "dns.queued", name);
}

function changesText(context: CommandContext, changes: readonly DnsChange[]): string {
  const { t } = context;
  return changes.length === 0
    ? t("empty.dnsChanges")
    : renderTable(
        [t("col.changed"), t("col.dnsName"), t("col.from"), t("col.leftFor"), t("col.by"), t("col.note")],
        changes.map(({ changedAt, name, from, to, changedBy, undone }) => [
          formatTime(changedAt),
          name,
          inWords(context, from),
          inWords(context, to),
          changedBy ?? "-",
          undone ? t("dns.undone") : "",
        ]),
      );
}

async function undo(context: CommandContext, next: number): Promise<CommandResult> {
  const { t, api } = context;
  const name = oneArgument(context, next, "<name>").trim().toLowerCase().replace(/\.$/, "");
  const change = (await api.dnsChanges()).changes.find((one) => one.name === name && one.canUndo);
  if (change === undefined) {
    throw new ClientError("not_found", t("dns.nothingToUndo", { name }), 404);
  }
  requireYes(
    context,
    [
      t("dns.now", { name, from: inWords(context, change.to) }),
      t("dns.back", { to: inWords(context, change.from) }),
      t("confirm.dnsUndo"),
    ].join("\n"),
  );
  return started(context, await api.undoDnsChange(change.id), "dns.queued", name);
}

const usesText = ({ t }: CommandContext, { inCharge, otherNameServers }: DnsZone): string =>
  inCharge === null
    ? t("dns.zone.unknown")
    : inCharge
      ? t("dns.zone.yes")
      : t("dns.zone.no", { servers: otherNameServers.join(", ") || "-" });

function accountsText(context: CommandContext, { accounts }: DnsAccountList): string {
  const { t } = context;
  return accounts.length === 0
    ? t("empty.dnsAccounts")
    : renderTable(
        [t("col.account"), t("col.domain"), t("col.zoneState"), t("col.note")],
        accounts.flatMap(({ name, zones, lastCheckError }) =>
          zones.map((zone) => [name, zone.name, usesText(context, zone), lastCheckError ?? ""]),
        ),
      );
}

const FORMS: Readonly<Record<string, Form>> = {
  "": {
    async run(context, next) {
      noMoreArguments(context, next);
      const list = await context.api.dnsNames();
      return { data: list, text: () => namesText(context, list) };
    },
  },
  show: {
    async run(context, next) {
      const name = await context.api.dnsName(oneArgument(context, next, "<name>"));
      return { data: name, text: () => detailLines(context, name).join("\n") };
    },
  },
  point: { flags: ["to", "check", "yes", "wait"], run: point },
  changes: {
    async run(context, next) {
      noMoreArguments(context, next);
      const list = await context.api.dnsChanges();
      return { data: list, text: () => changesText(context, list.changes) };
    },
  },
  undo: { flags: ["yes", "wait"], run: undo },
  accounts: {
    async run(context, next) {
      noMoreArguments(context, next);
      // What holds the keys to every domain is a person's business.
      const list = await (await asPerson(context)).api.dnsAccounts();
      return { data: list, text: () => accountsText(context, list) };
    },
  },
};

export const DNS_COMMAND: Command = {
  name: "dns",
  group: "everyday",
  args: "",
  verbs: ["show", "point", "changes", "undo", "accounts"],
  more: [
    "dns show <name>",
    "dns point <name> [--to <main | node | address>] --yes [--wait]",
    "dns point <name> --check",
    "dns changes",
    "dns undo <name> --yes [--wait]",
    "dns accounts",
  ],
  options: {
    to: { type: "string", description: "flag.dnsTo" },
    check: { type: "boolean", description: "flag.dnsCheck" },
    ...yesOption,
    ...waitOption,
  },
  run: (context) => runForm(context, "dns", FORMS),
};
