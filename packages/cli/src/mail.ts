import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { ClientError, type ServiceRef } from "@opsifier/client";
import {
  type ActionEntry,
  type FoundMailHost,
  type HeldMessage,
  type HeldMessageDetail,
  type HeldMessagesQuery,
  MAILBOX_NAME,
  MAILBOX_PORT,
  MAILBOX_TYPE,
  MAIN_NODE,
  MAX_MAILBOX_HOSTS,
  type MailAddress,
  type MailArrivalsQuery,
  type MailboxState,
  type MailNotHeld,
  maySendMail,
  type ServiceSummary,
} from "@opsifier/contract";
import { durationMs } from "./ephemeral";
import { formatTime, renderFields, renderTable, sizeText } from "./format";
import { chosenNode } from "./nodes";
import {
  argument,
  type Command,
  type CommandContext,
  type CommandResult,
  label,
  namesFlag,
  noMoreArguments,
  type OptionSpec,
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
import { pollUntil, waitForAction } from "./wait";

/**
 * The mail of a project, held by a mailbox instead of leaving: what came, one message in full, and waiting for
 * the one that something was to send.
 */

/** How long `wait` goes on, and how far back it looks: what sent the message was often started just before it. */
const WAIT_SECONDS = 60;
const LOOK_BACK_MS = 60_000;

const searchOptions: Record<string, OptionSpec> = {
  to: { type: "string", description: "flag.mailTo" },
  from: { type: "string", description: "flag.mailFrom" },
  subject: { type: "string", description: "flag.mailSubject" },
  since: { type: "string", description: "flag.mailSince" },
};
const SEARCH = Object.keys(searchOptions);

/** A message is written by anybody, and a terminal obeys some of what it is shown. */
const shown = (text: string): string => text.replace(/[^\P{Cc}\n\t]/gu, "");

const addressText = ({ name, address }: MailAddress): string =>
  name === "" ? address : `${name} <${address}>`;
const addressesText = (addresses: readonly MailAddress[]): string => addresses.map(addressText).join(", ");

const mailboxesOf = async (context: CommandContext, project: string): Promise<ServiceSummary[]> =>
  (await context.api.project(project)).services.filter(({ type }) => type === MAILBOX_TYPE);

/** The one named, or the only one of the project. */
async function mailboxAt(context: CommandContext, index: number): Promise<ServiceRef> {
  const named = argument(context, index, "<project>[/<mailbox>]");
  if (named.includes("/")) {
    return parseTarget(context, named);
  }
  const [only, ...others] = await mailboxesOf(context, named);
  if (only === undefined) {
    throw new ClientError("not_found", context.t("mail.none", { project: named }), 404);
  }
  if (others.length > 0) {
    throw usage(severalText(context, named, [only, ...others]));
  }
  return { project: named, service: only.name };
}

const severalText = ({ t }: CommandContext, project: string, mailboxes: readonly ServiceSummary[]): string =>
  t("usage.mailSeveral", {
    project,
    mailboxes: mailboxes.map(({ name }) => `${project}/${name}`).join(", "),
  });

/** `10m` ago, or a moment. */
function momentOf(context: CommandContext, value: string): string {
  const ago = durationMs(value);
  const at = ago === undefined ? Date.parse(value) : Date.now() - ago;
  if (Number.isNaN(at)) {
    throw usage(context.t("usage.mailSince", { value }));
  }
  return new Date(at).toISOString();
}

function searchOf(context: CommandContext): HeldMessagesQuery {
  const since = textFlag(context, "since");
  return Object.fromEntries(
    Object.entries({
      to: textFlag(context, "to"),
      from: textFlag(context, "from"),
      subject: textFlag(context, "subject"),
      since: since === undefined ? undefined : momentOf(context, since),
    }).filter(([, value]) => value !== undefined),
  );
}

const sentTo = ({ found }: MailboxState, ...reasons: MailNotHeld[]): FoundMailHost[] =>
  found.filter(({ reason }) => reason !== null && reasons.includes(reason));

/** The names it is to answer for and doesn't yet: it doesn't run, or they were added since it was deployed. */
const waiting = ({ hosts, inForce }: MailboxState): string[] =>
  hosts.filter((host) => !inForce.includes(host));

/** What is sent to the mail servers that the project names and still leaves, with what to do about it. */
function leavingText({ t }: CommandContext, target: ServiceRef, state: MailboxState): string[] {
  const toHold = sentTo(state, "not_answered", "not_in_force");
  const byAddress = sentTo(state, "address");
  // Given by hand, for a place where the panel doesn't look: nobody can say who sends there.
  const unnamed = waiting(state).filter((host) => !state.found.some((one) => one.host === host));
  const line = ({ host, service, variable }: FoundMailHost) =>
    t("mail.leaving", { service, host, variable: variable === "" ? "?" : variable });
  return [
    ...toHold.map(line),
    ...(unnamed.length === 0
      ? []
      : [t("mail.notInForce", { target: label(target), hosts: unnamed.join(", ") })]),
    ...(toHold.length + unnamed.length === 0 ? [] : [t("mail.nextHold", { target: label(target) })]),
    ...byAddress.map(line),
    ...(byAddress.length === 0
      ? []
      : [t("mail.nextAddress", { address: state.address, port: MAILBOX_PORT })]),
    ...state.toRestart.map(({ service, hosts }) =>
      t("mail.ranBefore", { service, target: label(target), hosts: hosts.join(", ") }),
    ),
    ...(state.toRestart.length === 0 ? [] : [t("mail.nextRestart", { target: label(target) })]),
  ];
}

/**
 * Says which servers run services of the project with no mailbox beside them: what those send leaves for real,
 * whatever the other mailboxes hold.
 */
async function otherServers({ api, t }: CommandContext, project: string): Promise<string[]> {
  const { services } = await api.project(project);
  const serverOf = ({ node }: ServiceSummary): string => node ?? MAIN_NODE;
  const held = new Set(services.filter(({ type }) => type === MAILBOX_TYPE).map(serverOf));
  const senders = services.filter((one) => maySendMail(one.type) && !held.has(serverOf(one)));
  const taken = new Set(services.map(({ name }) => name));
  return [...new Set(senders.map(serverOf))].map((node) => {
    let name: string = MAILBOX_NAME;
    for (let count = 2; taken.has(name); count += 1) {
      name = `${MAILBOX_NAME}-${count}`;
    }
    taken.add(name);
    const there = senders.filter((one) => serverOf(one) === node).map((one) => one.name);
    return t("mail.otherServer", { node, services: there.join(", "), target: `${project}/${name}` });
  });
}

const isReadOnly = (error: unknown): boolean =>
  error instanceof ClientError && error.code === "read_only_key";

/** What a key that only reads is told: that messages came, and nothing of what they say. */
async function arrivals(
  context: CommandContext,
  target: ServiceRef,
  query: MailArrivalsQuery,
): Promise<CommandResult> {
  const { api, t } = context;
  const [came, state] = await Promise.all([api.mail.arrivals(target, query), api.mail.state(target)]);
  return {
    data: came,
    text: () =>
      [
        t("mail.onlyArrivals"),
        came.arrivals.length === 0
          ? t(came.total === 0 ? "empty.mail" : "empty.mailMatching", {
              target: label(target),
              total: came.total,
            })
          : renderTable(
              [t("col.id"), t("mail.col.came"), t("mail.col.size")],
              came.arrivals.map(({ id, receivedAt, sizeBytes }) => [
                id,
                formatTime(receivedAt),
                sizeText(sizeBytes),
              ]),
            ),
        ...(came.arrivals.length < came.matching && came.arrivals.length > 0
          ? [t("mail.more", { shown: came.arrivals.length, matching: came.matching })]
          : []),
        ...leavingText(context, target, state),
      ].join("\n"),
  };
}

async function list(context: CommandContext): Promise<CommandResult> {
  const { api, t } = context;
  onlyFlags(context, "mail", [...SEARCH, "limit"]);
  const target = await mailboxAt(context, 0);
  noMoreArguments(context, 1);
  const limit = textFlag(context, "limit");
  const query = searchOf(context);
  const size = limit === undefined ? {} : { limit: positiveInteger(context, limit) };
  const held = await api.mail.messages(target, { ...query, ...size }).catch((error: unknown) => {
    const { since, ...words } = query;
    // A script is handed what it asked for or the refusal, and so is who looks for what this key can't see.
    if (!isReadOnly(error) || context.mode === "json" || Object.keys(words).length > 0) {
      throw error;
    }
    return arrivals(context, target, { ...(since === undefined ? {} : { since }), ...size });
  });
  for (const line of await otherServers(context, target.project)) {
    context.warn(line);
  }
  if ("text" in held) {
    return held;
  }
  const state = context.mode === "json" ? undefined : await api.mail.state(target);
  return {
    data: held,
    text: () =>
      [
        held.messages.length === 0
          ? t(held.total === 0 ? "empty.mail" : "empty.mailMatching", {
              target: label(target),
              total: held.total,
            })
          : renderTable(
              [t("col.id"), t("mail.col.came"), t("mail.col.to"), t("mail.col.subject"), t("mail.col.size")],
              held.messages.map(({ id, receivedAt, to, subject, sizeBytes }: HeldMessage) => [
                id,
                formatTime(receivedAt),
                shown(to.map(({ address }) => address).join(", ")),
                shown(subject),
                sizeText(sizeBytes),
              ]),
            ),
        ...(held.messages.length < held.matching && held.messages.length > 0
          ? [t("mail.more", { shown: held.messages.length, matching: held.matching })]
          : []),
        ...(state === undefined ? [] : leavingText(context, target, state)),
      ].join("\n"),
  };
}

function messageText(
  { t, styles }: CommandContext,
  target: ServiceRef,
  message: HeldMessageDetail,
  page: boolean,
): string {
  const { id, from, to, cc, replyTo, recipients, subject, receivedAt, text, html, links, attachments } =
    message;
  const said = new Set([...to, ...cc].map(({ address }) => address.toLowerCase()));
  const hidden = recipients.filter((address) => !said.has(address.toLowerCase()));
  const fields: Array<[string, string]> = [
    [t("mail.field.came"), formatTime(receivedAt)],
    [t("mail.field.from"), from === null ? "-" : addressText(from)],
    [t("mail.field.to"), to.length === 0 ? "-" : addressesText(to)],
    ...(cc.length === 0 ? [] : [[t("mail.field.cc"), addressesText(cc)] as [string, string]]),
    ...(hidden.length === 0 ? [] : [[t("mail.field.hidden"), hidden.join(", ")] as [string, string]]),
    ...(replyTo.length === 0 ? [] : [[t("mail.field.replyTo"), addressesText(replyTo)] as [string, string]]),
    [t("mail.field.subject"), subject],
  ];
  const body = page ? html : (text ?? html);
  const lines = [
    renderFields(fields),
    "",
    (body ?? t(page ? "mail.noPage" : "mail.nothing")).trimEnd(),
    ...(links.length === 0 ? [] : ["", t("mail.links"), ...links.map((link) => `  ${link}`)]),
    ...(attachments.length === 0
      ? []
      : [
          "",
          t("mail.attachments"),
          ...attachments.map(({ name, type, sizeBytes }) => `  ${name} (${type}, ${sizeText(sizeBytes)})`),
        ]),
    ...(message.cut ? ["", t("mail.cut")] : []),
  ];
  const next = styles.dim(t("mail.nextSave", { target: label(target), id }));
  return [...lines.map(shown), "", next].join("\n");
}

async function show(context: CommandContext): Promise<CommandResult> {
  const { api, t, flags } = context;
  onlyFlags(context, "mail show", ["html", "output"]);
  const target = await mailboxAt(context, 1);
  const named = context.positionals[2];
  noMoreArguments(context, 3);
  const [latest] = named === undefined ? (await api.mail.messages(target, { limit: 1 })).messages : [];
  const id = named ?? latest?.id;
  if (id === undefined) {
    throw new ClientError("not_found", t("empty.mail", { target: label(target) }), 404);
  }
  const output = textFlag(context, "output");
  if (output !== undefined) {
    const file = resolve(context.cwd, output);
    const content = await api.mail.raw(target, id, context.signal);
    try {
      await writeFile(file, content, { flag: "wx", mode: 0o600 });
    } catch (error) {
      throw usage(t("usage.mailOutput", { file, reason: (error as Error).message }));
    }
    return { data: { id, file }, text: () => t("mail.saved", { file }) };
  }
  const message = await api.mail.message(target, id);
  return { data: message, text: () => messageText(context, target, message, flags.html === true) };
}

/** Ends with the first message that matches, in full. */
async function wait(context: CommandContext): Promise<CommandResult> {
  const { api, t } = context;
  onlyFlags(context, "mail wait", [...SEARCH, "timeout"]);
  const target = await mailboxAt(context, 1);
  noMoreArguments(context, 2);
  const given = textFlag(context, "timeout");
  const seconds = given === undefined ? WAIT_SECONDS : positiveInteger(context, given);
  const query = { since: new Date(Date.now() - LOOK_BACK_MS).toISOString(), ...searchOf(context), limit: 1 };
  const until = Date.now() + seconds * 1000;
  const { messages } = await pollUntil(
    context,
    "",
    (signal) => api.mail.messages(target, query, signal),
    (held) => held.messages.length > 0 || Date.now() >= until,
    () => undefined,
    { detached: "mail.waitStopped", gaveUp: "mail.waitStopped" },
  );
  const [message] = messages;
  if (message === undefined) {
    const state = await api.mail.state(target);
    const leaving = leavingText(context, target, state);
    const others = await otherServers(context, target.project);
    throw new ClientError(
      "mail_not_come",
      [
        t("mail.notCome", { target: label(target), seconds, total: state.total ?? "?" }),
        ...leaving,
        ...others,
      ].join("\n"),
    );
  }
  const detail = await api.mail.message(target, message.id);
  return { data: detail, text: () => messageText(context, target, detail, false) };
}

async function clear(context: CommandContext): Promise<CommandResult> {
  const { api, t } = context;
  onlyFlags(context, "mail clear", ["yes"]);
  const target = await mailboxAt(context, 1);
  noMoreArguments(context, 2);
  const { total } = await api.mail.state(target);
  requireYes(context, t("confirm.mailClear", { target: label(target), total: total ?? "?" }));
  const cleared = await api.mail.clear(target);
  return { data: cleared, text: () => t("mail.cleared", { target: label(target), count: cleared.removed }) };
}

/** What `mail hold --restart` ends with: the Action of each service it restarted, and what is held by then. */
export interface MailHeldResult {
  restarted: ActionEntry[];
  mailbox: MailboxState;
}

/** Starts again what runs since before the mailbox answered: until then, it may send to the real servers. */
async function restartLate(context: CommandContext, target: ServiceRef): Promise<CommandResult> {
  const { api, t } = context;
  const { toRestart } = await api.mail.state(target);
  const asked: ActionEntry[] = [];
  const refusals: unknown[] = [];
  for (const { service } of toRestart) {
    try {
      asked.push(await api.restart({ project: target.project, service }));
    } catch (error) {
      // One that can't be restarted now is no reason to have the mail of the others leave.
      refusals.push(error);
    }
  }
  const restarted: ActionEntry[] = [];
  for (const action of asked) {
    const of = `${target.project}/${action.serviceName}`;
    restarted.push(
      context.flags.wait === true ? ((await waitForAction(context, action, of)).data as ActionEntry) : action,
    );
  }
  if (refusals.length > 0) {
    throw refusals[0];
  }
  const mailbox = await api.mail.state(target);
  const services = toRestart.map(({ service }) => service).join(", ");
  return {
    data: { restarted, mailbox } satisfies MailHeldResult,
    text: () => {
      if (restarted.length > 0 && context.flags.wait !== true) {
        return t("mail.restarting", { services, target: label(target) });
      }
      return [
        ...(restarted.length === 0 ? [] : [t("mail.restarted", { services })]),
        answersText(context, target, mailbox),
        ...leavingText(context, target, mailbox),
      ].join("\n");
    },
  };
}

const answersText = ({ t }: CommandContext, target: ServiceRef, { hosts }: MailboxState): string =>
  t("mail.answersAlready", { target: label(target), hosts: hosts.join(", ") || "-" });

/** Follows the deployment of a mailbox when it is asked to, then says what it holds and what it doesn't yet. */
async function deployed(
  context: CommandContext,
  target: ServiceRef,
  action: ActionEntry,
  hosts: readonly string[],
): Promise<CommandResult> {
  if (context.flags.restart === true) {
    await waitForAction(context, action, label(target));
    return restartLate(context, target);
  }
  const result = await started(context, action, "mail.holdingMore", label(target), {
    hosts: hosts.join(", "),
  });
  if (context.flags.wait !== true || context.mode === "json") {
    return result;
  }
  const state = await context.api.mail.state(target);
  return {
    data: result.data,
    text: () => [result.text(), ...leavingText(context, target, state)].join("\n"),
  };
}

async function hold(context: CommandContext): Promise<CommandResult> {
  onlyFlags(context, "mail hold", ["host", "node", "restart", "wait"]);
  const named = argument(context, 1, "<project>[/<mailbox>]");
  noMoreArguments(context, 2);
  const result = await holdMail(context, named);
  for (const line of await otherServers(context, named.split("/")[0] ?? named)) {
    context.warn(line);
  }
  return result;
}

/** Gives the project a mailbox, or has the one it has answer for more mail servers. */
async function holdMail(context: CommandContext, named: string): Promise<CommandResult> {
  const { api, t } = context;
  const hosts = namesFlag(context, "host");
  const node = await chosenNode(context);
  const wanted = named.includes("/") ? parseTarget(context, named) : undefined;
  const project = wanted?.project ?? named;
  const there = (await mailboxesOf(context, project)).filter(
    (one) =>
      (wanted === undefined || one.name === wanted.service) &&
      (node === undefined || (one.node ?? MAIN_NODE) === node),
  );
  const [mailbox, ...others] = there;
  if (others.length > 0) {
    throw usage(severalText(context, project, there));
  }

  if (mailbox === undefined) {
    const made = await api.mail.hold(project, {
      name: wanted?.service ?? MAILBOX_NAME,
      ...(hosts.length === 0 ? {} : { hosts }),
      node,
    });
    const target = { project, service: made.name };
    const state = await api.mail.state(target);
    const said =
      state.hosts.length === 0
        ? t("mail.madeForNone", { target: label(target), address: state.address, port: MAILBOX_PORT })
        : t("mail.made", { target: label(target), hosts: state.hosts.join(", ") });
    if ((context.flags.wait === true || context.flags.restart === true) && made.activeAction !== null) {
      if (context.mode === "text") {
        context.print(said);
      }
      return deployed(context, target, await api.action(made.activeAction.id), state.hosts);
    }
    // It doesn't answer yet, which is no reason to say that it never will.
    const coming = {
      ...state,
      inForce: state.hosts,
      found: state.found.filter(({ reason }) => reason !== "not_in_force"),
    };
    return {
      data: made,
      text: () =>
        [
          said,
          ...leavingText(context, target, coming),
          ...(state.hosts.length === 0 ? [] : [t("mail.thenRestart", { target: label(target) })]),
        ].join("\n"),
    };
  }

  const target = { project, service: mailbox.name };
  const state = await api.mail.state(target);
  const more = hosts.length > 0 ? hosts : sentTo(state, "not_answered").map(({ host }) => host);
  const all = [...new Set([...state.hosts, ...more.map((host) => host.toLowerCase())])].slice(
    0,
    MAX_MAILBOX_HOSTS,
  );
  if (all.length > state.hosts.length) {
    await api.mail.answerFor(target, all);
  } else if (waiting(state).length === 0) {
    return context.flags.restart === true
      ? restartLate(context, target)
      : {
          data: state,
          text: () =>
            [answersText(context, target, state), ...leavingText(context, target, state)].join("\n"),
        };
  }
  // Another name on the network is a matter of starting it again: what it holds is on its volume.
  return deployed(context, target, await api.deploy(target, { force: false }), all);
}

const VERBS = ["show", "wait", "clear", "hold"] as const;

export const MAIL_COMMAND: Command = {
  name: "mail",
  group: "everyday",
  verbs: [...VERBS],
  args: "<project>[/<mailbox>] [--to <text>] [--from <text>] [--subject <text>] [--since 10m] [--limit 50]",
  more: [
    "mail show <project>[/<mailbox>] [<message>] [--html | --output <file.eml>]",
    "mail wait <project>[/<mailbox>] [--to <text>] [--from <text>] [--subject <text>] [--since 10m] [--timeout 60]",
    "mail hold <project>[/<mailbox>] [--host smtp.example.com] [--node <name>] [--restart] [--wait]",
    "mail clear <project>[/<mailbox>] --yes",
  ],
  options: {
    ...searchOptions,
    limit: { type: "string", description: "flag.mailLimit" },
    html: { type: "boolean", description: "flag.mailHtml" },
    output: { type: "string", description: "flag.mailOutput" },
    timeout: { type: "string", description: "flag.mailTimeout" },
    host: { type: "string", multiple: true, description: "flag.mailHost" },
    node: { type: "string", description: "flag.onNode" },
    restart: { type: "boolean", description: "flag.mailRestart" },
    ...waitOption,
    ...yesOption,
  },
  run(context) {
    const { verb } = verbOf(context, VERBS);
    return { show, wait, clear, hold, list }[verb ?? "list"](context);
  },
};
