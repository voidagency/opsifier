import { hostname } from "node:os";
import type {
  NotificationChannel,
  NotificationDelivery,
  NotificationEvents,
  NotificationSettings,
  SaveNotificationChannelRequest,
  TestNotificationRequest,
  TestNotificationResult,
} from "@opsifier/contract";
import {
  backupActionTypes,
  defaultNotificationEvents,
  isDeploymentAction,
  notificationEvents,
  rollbackActionType,
} from "@opsifier/contract";
import { nanoid } from "nanoid";
import type { z } from "zod";
import type { ActionRow } from "../../core/actions";
import type { Principal } from "../../core/auth";
import type { AppDeps } from "../../core/context";
import { badRequest, notFound } from "../../core/errors";
import { assertOwner } from "../access/service";
import { panelUpdates } from "../panel-update/service";
import { isBeingRestored } from "../server-backup/service";
import { getSetting, putSetting } from "../system/repo";
import { DestinationError, resolveDestination } from "./destinations";
import * as repo from "./repo";
import {
  DeliveryError,
  type OutgoingMessage,
  redact,
  type SenderOptions,
  sendDiscord,
  sendSlack,
  sendSmtp,
  sendTelegram,
  sendWebhook,
} from "./senders";

const SETTINGS_KEY = "notification_settings";
const SECRETS_CONTEXT = "notification-channel";
const MINUTE_MS = 60_000;
/** Tried again at once: after a second, then five. */
export const RETRY_DELAYS_MS = [1000, 5000];
/** Then further and further apart, for a day in all: a channel that was away hears of it once it is back. */
export const LATER_DELAYS_MS = [1, 5, 15, 60, 120, 240, 360, 600].map((minutes) => minutes * MINUTE_MS);
const MAX_ATTEMPTS = 1 + RETRY_DELAYS_MS.length + LATER_DELAYS_MS.length;

type Config = Record<string, unknown>;

/** The fields of a channel that are secrets, sealed together. */
const SECRET_FIELDS: Record<string, string[]> = {
  discord: ["webhookUrl"],
  slack: ["webhookUrl"],
  telegram: ["botToken"],
  smtp: ["password"],
  webhook: ["url", "secret"],
};

function splitConfig(config: Config): { open: Config; secrets: Record<string, string> } {
  const secretFields = new Set(SECRET_FIELDS[String(config.type)] ?? []);
  const open: Config = {};
  const secrets: Record<string, string> = {};
  for (const [key, value] of Object.entries(config)) {
    if (secretFields.has(key)) {
      if (typeof value === "string" && value !== "") {
        secrets[key] = value;
      }
    } else {
      open[key] = value;
    }
  }
  return { open, secrets };
}

const sealContext = (id: string) => `${SECRETS_CONTEXT}:${id}`;

function sealSecrets(deps: AppDeps, id: string, secrets: Record<string, string>): string | null {
  return Object.keys(secrets).length === 0
    ? null
    : deps.secrets.seal(JSON.stringify(secrets), sealContext(id));
}

function unsealSecrets(deps: AppDeps, row: repo.ChannelRow): Record<string, string> {
  return row.sealedSecrets === null
    ? {}
    : JSON.parse(deps.secrets.unseal(row.sealedSecrets, sealContext(row.id)));
}

/** Enough to recognise a destination, and never anything that would let someone use it. */
function targetOf(config: Config, secrets: Record<string, string>): string {
  switch (config.type) {
    case "discord":
      return "discord.com";
    case "slack":
      return "hooks.slack.com";
    case "telegram":
      return `Chat ${String(config.chatId)}`;
    case "smtp":
      return `${String(config.host)}:${String(config.port)}`;
    case "webhook": {
      try {
        return new URL(secrets.url ?? "").host;
      } catch {
        return "";
      }
    }
    default:
      return "";
  }
}

function toChannel(deps: AppDeps, row: repo.ChannelRow): NotificationChannel {
  const last = repo.lastDeliveryOf(deps.db, row.id);
  const secrets = unsealSecrets(deps, row);
  return {
    id: row.id,
    name: row.name,
    type: row.type as NotificationChannel["type"],
    target: targetOf(row.config, secrets),
    hasSecret: Object.keys(secrets).length > 0,
    config: row.config,
    events: notificationEvents.catch(defaultNotificationEvents).parse(row.events),
    createdAt: row.createdAt.toISOString(),
    lastDeliveryAt: last?.updatedAt.toISOString() ?? null,
    lastDeliveryOk: last === undefined ? null : last.status === "sent",
  };
}

export function readSettings(deps: Pick<AppDeps, "db">): NotificationSettings {
  const stored = getSetting(deps.db, SETTINGS_KEY) as Partial<NotificationSettings> | undefined;
  return { allowPrivateDestinations: stored?.allowPrivateDestinations === true };
}

export function listChannelsView(deps: AppDeps): NotificationChannel[] {
  return repo.listChannels(deps.db).map((row) => toChannel(deps, row));
}

export function saveSettings(
  deps: AppDeps,
  principal: Extract<Principal, { kind: "session" }>,
  settings: NotificationSettings,
): void {
  assertOwner(principal);
  putSetting(deps.db, SETTINGS_KEY, settings, new Date(deps.now()));
  deps.actions.record({
    type: "notification.settings",
    title: `${settings.allowPrivateDestinations ? "Allow" : "Block"} notifications to private addresses`,
    actorEmail: principal.user.email,
  });
}

const senderOptions = (deps: AppDeps): SenderOptions => ({
  allowPrivate: readSettings(deps).allowPrivateDestinations,
  telegramApi: deps.config.telegramApiUrl,
});

function destinationHost(config: Config): string | null {
  if (config.type === "webhook" && typeof config.url === "string") {
    return new URL(config.url).hostname;
  }
  if (config.type === "smtp") {
    return String(config.host);
  }
  return null;
}

/** A private address is refused when it is saved, and again when anything is sent to it. */
async function assertDestinationAllowed(deps: AppDeps, config: Config): Promise<void> {
  const host = destinationHost(config);
  if (host === null) {
    return;
  }
  try {
    await resolveDestination(host, { allowPrivate: readSettings(deps).allowPrivateDestinations });
  } catch (error) {
    if (error instanceof DestinationError) {
      // A name that doesn't resolve yet is a typo or a future record, and is reported at the test send.
      if (error.message.includes("could not be resolved")) {
        return;
      }
      throw badRequest("destination_forbidden", error.message, {
        [config.type === "webhook" ? "url" : "host"]: error.message,
      });
    }
    throw error;
  }
}

function requireSecrets(config: Config): void {
  const needed: Record<string, string> = {
    discord: "webhookUrl",
    slack: "webhookUrl",
    telegram: "botToken",
    webhook: "url",
  };
  const field = needed[String(config.type)];
  if (field !== undefined && (typeof config[field] !== "string" || config[field] === "")) {
    throw badRequest("validation_failed", "Some fields need attention.", { [field]: "Required" });
  }
}

export async function createChannel(
  deps: AppDeps,
  request: z.output<typeof import("@opsifier/contract").saveNotificationChannelRequest>,
  actorEmail: string | undefined,
): Promise<NotificationChannel> {
  requireSecrets(request.config);
  await assertDestinationAllowed(deps, request.config);
  const id = nanoid();
  const { open, secrets } = splitConfig(request.config);
  const now = new Date(deps.now());
  repo.insertChannel(deps.db, {
    id,
    name: request.name,
    type: request.config.type,
    config: open,
    sealedSecrets: sealSecrets(deps, id, secrets),
    events: request.events,
    createdAt: now,
    updatedAt: now,
  });
  deps.actions.record({
    type: "notification.create",
    title: `Add the notification channel ${request.name}`,
    actorEmail,
  });
  return toChannel(deps, repo.findChannel(deps.db, id) as repo.ChannelRow);
}

function requireChannel(deps: AppDeps, id: string): repo.ChannelRow {
  const row = repo.findChannel(deps.db, id);
  if (row === undefined) {
    throw notFound("This channel does not exist.");
  }
  return row;
}

/** The stored secret of each type that belongs to one destination. */
const BOUND_SECRET: Record<string, string> = { smtp: "password", webhook: "secret" };

function sameUrl(given: string, stored: string | undefined): boolean {
  try {
    return stored !== undefined && new URL(given).href === new URL(stored).href;
  } catch {
    return given === stored;
  }
}

/**
 * Whether a channel still points where its stored secret was saved for: an SMTP password belongs to one
 * host, port and username, a webhook's signing secret to one URL. A Discord or Slack URL is the
 * destination itself, and a Telegram token only ever goes to Telegram's API, whatever the chat.
 */
function sameDestination(
  row: repo.ChannelRow,
  stored: Record<string, string>,
  open: Config,
  given: Record<string, string>,
): boolean {
  switch (row.type) {
    case "smtp":
      return (
        String(open.host).toLowerCase() === String(row.config.host).toLowerCase() &&
        Number(open.port) === Number(row.config.port) &&
        String(open.username ?? "") === String(row.config.username ?? "")
      );
    case "webhook":
      return given.url === undefined || sameUrl(given.url, stored.url);
    default:
      return true;
  }
}

/**
 * The secrets given, with the stored ones filling in any left empty, as long as the channel still points
 * where they were saved for. Otherwise whoever can edit a channel could aim it at a server of their own
 * and have the stored password sent there, by a test send or by the next event.
 */
function withStoredSecrets(
  deps: AppDeps,
  row: repo.ChannelRow,
  open: Config,
  given: Record<string, string>,
): Record<string, string> {
  const stored = unsealSecrets(deps, row);
  const field = BOUND_SECRET[row.type];
  if (
    field === undefined ||
    given[field] !== undefined ||
    stored[field] === undefined ||
    sameDestination(row, stored, open, given)
  ) {
    return { ...stored, ...given };
  }
  // An SMTP channel with no username never signs in, so the password it no longer needs is dropped.
  if (row.type === "smtp" && String(open.username ?? "") === "") {
    const { [field]: _dropped, ...rest } = stored;
    return { ...rest, ...given };
  }
  throw badRequest(
    "secret_destination_changed",
    row.type === "smtp"
      ? "The stored password belongs to another host, port or username, so it is not sent to this one."
      : "The stored signing secret belongs to another URL, so it is not used for this one.",
    {
      [field]:
        row.type === "smtp"
          ? "Enter the password for this server again"
          : "Enter the signing secret for this URL again",
    },
  );
}

export async function updateChannel(
  deps: AppDeps,
  id: string,
  request: z.output<typeof import("@opsifier/contract").saveNotificationChannelRequest>,
  actorEmail: string | undefined,
): Promise<NotificationChannel> {
  const row = requireChannel(deps, id);
  if (row.type !== request.config.type) {
    throw badRequest("validation_failed", "Some fields need attention.", {
      type: "A channel's type can't change",
    });
  }
  const { open, secrets } = splitConfig(request.config);
  // A secret left empty stays as it is while the destination does, so editing a name never means
  // typing a token again.
  const merged = withStoredSecrets(deps, row, open, secrets);
  requireSecrets({ ...open, ...merged });
  await assertDestinationAllowed(deps, { ...open, ...merged });
  repo.updateChannel(deps.db, id, {
    name: request.name,
    config: open,
    sealedSecrets: sealSecrets(deps, id, merged),
    events: request.events,
    updatedAt: new Date(deps.now()),
  });
  deps.actions.record({
    type: "notification.update",
    title: `Update the notification channel ${request.name}`,
    actorEmail,
  });
  return toChannel(deps, repo.findChannel(deps.db, id) as repo.ChannelRow);
}

export function deleteChannel(deps: AppDeps, id: string, actorEmail: string | undefined): void {
  const row = requireChannel(deps, id);
  repo.deleteChannel(deps.db, id);
  deps.actions.record({
    type: "notification.delete",
    title: `Delete the notification channel ${row.name}`,
    actorEmail,
  });
}

const allSecrets = (secrets: Record<string, string>) => Object.values(secrets);

function smtpConfigOf(config: Config, secrets: Record<string, string>, recipients: readonly string[]) {
  return {
    host: String(config.host),
    port: Number(config.port),
    username: String(config.username ?? ""),
    password: secrets.password,
    from: String(config.from),
    recipients,
  };
}

async function dispatch(
  config: Config,
  secrets: Record<string, string>,
  message: OutgoingMessage,
  options: SenderOptions,
): Promise<string> {
  switch (config.type) {
    case "discord":
      return sendDiscord(secrets.webhookUrl ?? "", message, options);
    case "slack":
      return sendSlack(secrets.webhookUrl ?? "", message, options);
    case "telegram":
      return sendTelegram(secrets.botToken ?? "", String(config.chatId), message, options);
    case "smtp":
      return sendSmtp(smtpConfigOf(config, secrets, config.recipients as string[]), message, options);
    case "webhook":
      return sendWebhook(secrets.url ?? "", secrets.secret, message, options);
    default:
      throw new DeliveryError("This channel type can't send anything.");
  }
}

/**
 * A test send from what the form holds right now, with stored secrets filling in any left empty while
 * the destination is the one they were saved for.
 */
export async function testChannel(
  deps: AppDeps,
  request: z.output<typeof import("@opsifier/contract").testNotificationRequest>,
): Promise<TestNotificationResult> {
  const { open, secrets } = splitConfig(request.config);
  let merged = secrets;
  if (request.id !== undefined) {
    const row = repo.findChannel(deps.db, request.id);
    if (row !== undefined && row.type === request.config.type) {
      merged = withStoredSecrets(deps, row, open, secrets);
    }
  }
  requireSecrets({ ...open, ...merged });
  await assertDestinationAllowed(deps, { ...open, ...merged });

  const message: OutgoingMessage = {
    eventId: `test:${nanoid()}`,
    event: "test",
    title: "Opsifier test notification",
    body: `This is a test from ${hostname()}. If you can read it, this channel works.`,
    at: new Date(deps.now()).toISOString(),
  };
  try {
    const detail = await dispatch(open, merged, message, senderOptions(deps));
    return { ok: true, detail: redact(detail, allSecrets(merged)) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "The test could not be sent.";
    return { ok: false, detail: redact(reason, allSecrets(merged)) };
  }
}

/** An SMTP channel that can carry e-mail for another feature, or nothing if there is none by that id. */
export function findSmtpChannel(deps: Pick<AppDeps, "db">, id: string): { id: string; name: string } | null {
  const row = repo.findChannel(deps.db, id);
  return row === undefined || row.type !== "smtp" ? null : { id: row.id, name: row.name };
}

export interface Mail {
  /** Names this message in the mail server's log. Never a secret. */
  id: string;
  subject: string;
  body: string;
}

/**
 * Sends one e-mail through an SMTP channel to an address of the caller's choosing, instead of the
 * channel's own recipients, over exactly the path a notification takes. An error never holds a secret.
 */
export async function sendMailThrough(
  deps: AppDeps,
  channelId: string,
  to: string,
  mail: Mail,
): Promise<string> {
  const row = repo.findChannel(deps.db, channelId);
  if (row === undefined || row.type !== "smtp") {
    throw new DeliveryError("This e-mail channel no longer exists.");
  }
  const secrets = unsealSecrets(deps, row);
  const message: OutgoingMessage = {
    eventId: mail.id,
    event: "mail",
    title: mail.subject,
    body: mail.body,
    at: new Date(deps.now()).toISOString(),
  };
  try {
    return redact(
      await sendSmtp(smtpConfigOf(row.config, secrets, [to]), message, senderOptions(deps)),
      allSecrets(secrets),
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : "The e-mail could not be sent.";
    throw new DeliveryError(redact(reason, allSecrets(secrets)));
  }
}

export function listDeliveries(deps: AppDeps): NotificationDelivery[] {
  return repo.listDeliveries(deps.db).map((row) => ({
    id: row.id,
    eventId: row.eventId,
    channelId: row.channelId,
    channelName: row.channelName,
    event: row.event,
    title: row.title,
    status: row.status,
    attempts: row.attempts,
    lastError: row.lastError,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
}

export interface PanelEvent {
  /** The same across any repeat of this event, which is what makes a duplicate a duplicate. */
  id: string;
  name: keyof Omit<NotificationEvents, "diskUsage"> | "diskUsage";
  title: string;
  body: string;
}

function wantsEvent(channel: repo.ChannelRow, name: PanelEvent["name"]): boolean {
  const events = notificationEvents.catch(defaultNotificationEvents).parse(channel.events);
  return name === "diskUsage" ? events.diskUsage.enabled : events[name];
}

export interface DeliverOptions {
  /** Waited between attempts. Replaced in tests. */
  sleep?: (ms: number) => Promise<void>;
  channelId?: string;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });

/** One event to every channel that asked for it. A failure here never touches the job it reports on. */
export function emitEvent(deps: AppDeps, event: PanelEvent, options: DeliverOptions = {}): void {
  for (const channel of repo.listChannels(deps.db)) {
    if (
      (options.channelId === undefined || options.channelId === channel.id) &&
      wantsEvent(channel, event.name)
    ) {
      void deliverToChannel(deps, channel, event, options).catch((error: unknown) => {
        deps.logger.warn({ err: error, eventId: event.id }, "Could not deliver a notification");
      });
    }
  }
}

type Delivery = Pick<repo.DeliveryRow, "id" | "eventId" | "event" | "title" | "body" | "createdAt">;

/** Past this, a message says when what it tells of happened: it may no longer be so. */
const LATE_MS = 10 * 60_000;

function outgoing(deps: AppDeps, delivery: Delivery): OutgoingMessage {
  const at = delivery.createdAt.toISOString();
  const late = deps.now() - delivery.createdAt.getTime() >= LATE_MS;
  const note = `Told late: this was on ${at.slice(0, 16).replace("T", " at ")} UTC, and this channel could not be reached since.`;
  return {
    eventId: delivery.eventId,
    event: delivery.event,
    title: delivery.title,
    body: late ? `${delivery.body}${delivery.body === "" ? "" : "\n"}${note}` : delivery.body,
    at,
  };
}

/** Writes how a delivery goes. A panel that can't write, on a full disk for one, goes on telling people. */
function noteDelivery(
  deps: AppDeps,
  id: string,
  changes: Parameters<typeof repo.updateDelivery>[2],
): boolean {
  try {
    repo.updateDelivery(deps.db, id, { ...changes, updatedAt: new Date(deps.now()) });
    return true;
  } catch (error) {
    deps.logger.warn({ err: error, deliveryId: id }, "Could not write down how a notification went");
    return false;
  }
}

/** Notes that a channel took one. Until that can be written, it is this that keeps it from going out again. */
function noteSent(deps: AppDeps, id: string, attempts: number): void {
  const taken = setFor(sent, deps);
  taken.add(id);
  if (noteDelivery(deps, id, { status: "sent", attempts, lastError: null })) {
    taken.delete(id);
  }
}

/** One try. Says whether the channel took it. */
async function attemptDelivery(
  deps: AppDeps,
  channel: repo.ChannelRow,
  delivery: Delivery,
  attempt: number,
): Promise<boolean> {
  const secrets = unsealSecrets(deps, channel);
  try {
    await dispatch(channel.config, secrets, outgoing(deps, delivery), senderOptions(deps));
  } catch (error) {
    const reason = redact(error instanceof Error ? error.message : "Delivery failed.", allSecrets(secrets));
    noteDelivery(deps, delivery.id, {
      status: attempt >= MAX_ATTEMPTS ? "failed" : "pending",
      attempts: attempt,
      lastError: reason.slice(0, 500),
    });
    return false;
  }
  noteSent(deps, delivery.id, attempt);
  return true;
}

/** Deliveries this process is busy with, by id, and those it could not write down, by event and channel. */
const underWay = new WeakMap<AppDeps, Set<string>>();
const unwritten = new WeakMap<AppDeps, Set<string>>();
/** Those a channel took and the database does not know of yet, by id. */
const sent = new WeakMap<AppDeps, Set<string>>();

function setFor(map: WeakMap<AppDeps, Set<string>>, deps: AppDeps): Set<string> {
  const known = map.get(deps) ?? new Set<string>();
  map.set(deps, known);
  return known;
}

export async function deliverToChannel(
  deps: AppDeps,
  channel: repo.ChannelRow,
  event: PanelEvent,
  options: DeliverOptions = {},
): Promise<void> {
  const createdAt = new Date(deps.now());
  const delivery: Delivery = {
    id: nanoid(),
    eventId: event.id,
    event: event.name,
    title: event.title,
    body: event.body,
    createdAt,
  };
  try {
    const inserted = repo.insertDelivery(deps.db, {
      ...delivery,
      channelId: channel.id,
      channelName: channel.name,
      status: "pending",
      attempts: 0,
      updatedAt: createdAt,
    });
    // A panel that is stopping would be cut off halfway, and send it again: its next start does it, once.
    if (!inserted || deps.actions.isStopping()) {
      return;
    }
  } catch (error) {
    // The disk is full, for one, which is what this message may be about: it goes out all the same, once.
    const key = `${event.id}\0${channel.id}`;
    if (setFor(unwritten, deps).has(key)) {
      return;
    }
    setFor(unwritten, deps).add(key);
    deps.logger.warn(
      { err: error, eventId: event.id },
      "Could not write a notification down before sending it",
    );
  }

  const sleep = options.sleep ?? defaultSleep;
  const busy = setFor(underWay, deps);
  busy.add(delivery.id);
  try {
    for (let attempt = 1; attempt <= RETRY_DELAYS_MS.length + 1; attempt += 1) {
      if (attempt > 1) {
        await sleep(RETRY_DELAYS_MS[attempt - 2] as number);
      }
      if (await attemptDelivery(deps, channel, delivery, attempt)) {
        return;
      }
    }
  } finally {
    busy.delete(delivery.id);
  }
}

/**
 * Tries again what a channel has not taken yet, and what the last process was in the middle of. Read
 * from the database each time, so a restart forgets none of it, and a channel corrected since is used
 * as it is now.
 */
export async function retryDeliveries(deps: AppDeps): Promise<void> {
  const busy = setFor(underWay, deps);
  const due = repo.listPendingDeliveries(deps.db).filter((row) => {
    const wait = LATER_DELAYS_MS[Math.max(0, row.attempts - RETRY_DELAYS_MS.length - 1)] ?? 0;
    return !busy.has(row.id) && row.updatedAt.getTime() + wait <= deps.now();
  });
  await Promise.all(
    due.map(async (row) => {
      if (setFor(sent, deps).has(row.id)) {
        noteSent(deps, row.id, row.attempts + 1);
        return;
      }
      const channel = row.channelId === null ? undefined : repo.findChannel(deps.db, row.channelId);
      if (channel === undefined) {
        noteDelivery(deps, row.id, { status: "failed", lastError: "This channel was deleted." });
        return;
      }
      busy.add(row.id);
      try {
        await attemptDelivery(deps, channel, row, row.attempts + 1);
      } finally {
        busy.delete(row.id);
      }
    }),
  );
}

const BACKUP_TYPES: ReadonlySet<string> = new Set(Object.values(backupActionTypes));

export function describeAction(row: ActionRow): PanelEvent | null {
  const succeeded = row.status === "succeeded";
  if (row.status === "cancelled") {
    return null;
  }
  const ended = succeeded ? "succeeded" : row.status === "uncertain" ? "may not have finished" : "failed";
  const where = row.serviceName === null ? (row.projectName ?? "") : `${row.projectName}/${row.serviceName}`;
  // A service names one place already. What a server does for itself has to say which server.
  const server = row.node === null || row.serviceName !== null ? "" : ` on ${row.node}`;
  if (isDeploymentAction(row.type)) {
    return {
      id: `action:${row.id}`,
      name: "deploy",
      title: `${row.type === rollbackActionType ? "Rollback" : "Deployment"} of ${where} ${ended}`,
      body: succeeded ? row.title : `${row.title}${row.error === null ? "" : `\n${row.error}`}`,
    };
  }
  if (BACKUP_TYPES.has(row.type)) {
    return {
      id: `action:${row.id}`,
      name: "backup",
      title: `${row.title}${server} ${ended}`,
      body: succeeded ? "" : (row.error ?? ""),
    };
  }
  if (row.type === "docker.cleanup") {
    return {
      id: `action:${row.id}`,
      name: "dockerCleanup",
      title: `${row.title}${server} ${succeeded ? "finished" : ended}`,
      body: succeeded ? "" : (row.error ?? ""),
    };
  }
  return null;
}

const timers = new WeakMap<AppDeps, NodeJS.Timeout>();
/** Six hours in minute ticks. The panel's own check is what actually asks the release feed. */
const UPDATE_CHECK_EVERY_TICKS = 360;
let updateChecks = 0;

async function checkForUpdate(deps: AppDeps): Promise<void> {
  const status = await panelUpdates(deps).status();
  if (status.updateAvailable && status.latest !== null) {
    emitEvent(deps, {
      id: `update:${status.latest.version}`,
      name: "updateAvailable",
      title: `Opsifier ${status.latest.version} is available`,
      body: `This server runs ${status.activeVersion}.`,
    });
  }
}

export function startNotifications(deps: AppDeps): void {
  const tell = (row: ActionRow) => {
    // Bringing a whole server back deploys everything it has. Its end says what did not come back.
    const event = row.node === null && isBeingRestored(deps) ? null : describeAction(row);
    if (event !== null) {
      emitEvent(deps, event);
    }
  };
  // For as long as there are Actions: the last to end are those that stopping the panel cuts short.
  deps.actions.onFinished(tell);
  deps.actions.onEndedElsewhere(tell);
  const timer = setInterval(() => {
    void retryDeliveries(deps).catch((error: unknown) => {
      deps.logger.warn({ err: error }, "Could not try again what a channel had not taken");
    });
    try {
      repo.pruneDeliveries(deps.db);
    } catch (error) {
      deps.logger.warn({ err: error }, "Could not prune notification deliveries");
    }
    updateChecks += 1;
    if (updateChecks % UPDATE_CHECK_EVERY_TICKS === 0) {
      void checkForUpdate(deps).catch((error: unknown) => {
        deps.logger.debug({ err: error }, "Could not check for a panel update");
      });
    }
  }, MINUTE_MS);
  timer.unref();
  timers.set(deps, timer);
}

export function stopNotifications(deps: AppDeps): void {
  clearInterval(timers.get(deps));
  timers.delete(deps);
}

export type { SaveNotificationChannelRequest, TestNotificationRequest };
