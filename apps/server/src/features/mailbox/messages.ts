import { constants } from "node:fs";
import { type FileHandle, open, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  type ClearedMailbox,
  type HeldMessage,
  type HeldMessageDetail,
  type HeldMessages,
  type heldMessagesQuery,
  MAX_MESSAGE_BYTES,
  type MailAddress,
  type MailArrival,
  type MailArrivals,
  type mailArrivalsQuery,
} from "@opsifier/contract";
import { z } from "zod";
import type { AppDeps } from "../../core/context";
import { notFound } from "../../core/errors";
import { volumeDirectory } from "../backups/run";
import { simulateMail } from "./fake";
import type { MailboxRecord } from "./limits";
import { type MessageFile, readHead, readMessage } from "./mime";
import { MAILBOX_DATA_PATH } from "./spec";

/**
 * The messages of a mailbox, read where its program writes them. What is in that folder comes from whoever can
 * reach the mailbox, so a file is only opened by a name of the right shape, when it is a plain file, and up to a
 * size.
 */

const MESSAGE_FILE = /^(\d{13}-[0-9a-f]{8})\.eml$/;
const ANY_FILE = /^\d{13}-[0-9a-f]{8}\.(?:eml|json)$/;
/** Where a message says what it is about. One with longer headers shows less of itself in a list. */
const HEAD_BYTES = 64 * 1024;
const MAX_ENVELOPE_BYTES = 1024 * 1024;
/** Opened together, to fill a list. */
const AT_ONCE = 20;

const envelopeFile = z.object({
  from: z.string().catch(""),
  to: z.array(z.string()).catch([]),
  port: z.number().int().nullable().catch(null),
});
type Envelope = z.infer<typeof envelopeFile>;
const NO_ENVELOPE: Envelope = { from: "", to: [], port: null };

function folderOf(deps: Pick<AppDeps, "config">, { projectName, name, spec }: MailboxRecord): string | null {
  const mount = spec.mounts.find((one) => one.type === "volume" && one.mountPath === MAILBOX_DATA_PATH);
  return mount?.type === "volume"
    ? volumeDirectory(deps, { projectName, serviceName: name }, mount.name)
    : null;
}

/** The files of the folder. None when it was never deployed, null when the folder can't be read. */
async function filesOf(deps: AppDeps, record: MailboxRecord): Promise<string[] | null> {
  const folder = folderOf(deps, record);
  if (folder === null) {
    return [];
  }
  await simulateMail(deps, record, folder);
  return readdir(folder).catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? [] : null));
}

/** The latest first. */
const idsIn = (files: readonly string[]): string[] =>
  files
    .flatMap((file) => MESSAGE_FILE.exec(file)?.[1] ?? [])
    .sort()
    .reverse();

export const countMessages = async (deps: AppDeps, record: MailboxRecord): Promise<number | null> => {
  const files = await filesOf(deps, record);
  return files === null ? null : idsIn(files).length;
};

/** The start of a plain file, and how large all of it is. Null when it is gone, or is anything else. */
async function readStart(path: string, limit: number): Promise<{ start: Buffer; sizeBytes: number } | null> {
  let file: FileHandle;
  try {
    // Nothing waits on what is no file, and no link is followed out of the folder.
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const info = await file.stat();
    if (!info.isFile()) {
      return null;
    }
    const start = Buffer.alloc(Math.min(info.size, limit));
    const { bytesRead } = await file.read(start, 0, start.length, 0);
    return { start: start.subarray(0, bytesRead), sizeBytes: info.size };
  } finally {
    await file.close();
  }
}

async function readEnvelope(folder: string, id: string): Promise<Envelope> {
  const read = await readStart(join(folder, `${id}.json`), MAX_ENVELOPE_BYTES);
  try {
    return envelopeFile.parse(JSON.parse(read?.start.toString("utf8") ?? ""));
  } catch {
    return NO_ENVELOPE;
  }
}

const receivedAt = (id: string): string => new Date(Number(id.slice(0, 13))).toISOString();

const asAddress = (address: string): MailAddress => ({ name: "", address });

async function summaryOf(folder: string, id: string): Promise<(HeldMessage & { all: string[] }) | null> {
  const [read, envelope] = await Promise.all([
    readStart(join(folder, `${id}.eml`), HEAD_BYTES),
    readEnvelope(folder, id),
  ]);
  if (read === null) {
    return null;
  }
  const { from, to, subject } = readHead(read.start);
  return {
    id,
    receivedAt: receivedAt(id),
    from: from ?? (envelope.from === "" ? null : asAddress(envelope.from)),
    to: to.length > 0 ? to : envelope.to.map(asAddress),
    subject,
    sizeBytes: read.sizeBytes,
    all: envelope.to,
  };
}

const says = (looked: string | undefined, ...texts: string[]): boolean =>
  looked === undefined ||
  looked === "" ||
  texts.some((text) => text.toLowerCase().includes(looked.toLowerCase()));

const written = ({ name, address }: MailAddress): string => `${name} ${address}`;

const cameAfter = (ids: readonly string[], since: string | undefined): string[] => {
  const after = since === undefined ? Number.NEGATIVE_INFINITY : Date.parse(since);
  return ids.filter((id) => Number(id.slice(0, 13)) > after);
};

/** What is known of each without reading it. */
export async function listArrivals(
  deps: AppDeps,
  record: MailboxRecord,
  { since, limit }: z.output<typeof mailArrivalsQuery>,
): Promise<MailArrivals> {
  const folder = folderOf(deps, record) ?? "";
  const ids = idsIn((await filesOf(deps, record)) ?? []);
  const recent = cameAfter(ids, since);
  const asked = recent.slice(0, limit);
  const arrivals: MailArrival[] = [];
  for (let index = 0; index < asked.length; index += AT_ONCE) {
    const read = await Promise.all(
      asked.slice(index, index + AT_ONCE).map(async (id) => {
        const file = await readStart(join(folder, `${id}.eml`), 0);
        return file === null ? [] : [{ id, receivedAt: receivedAt(id), sizeBytes: file.sizeBytes }];
      }),
    );
    arrivals.push(...read.flat());
  }
  return { arrivals, matching: recent.length, total: ids.length };
}

export async function listMessages(
  deps: AppDeps,
  record: MailboxRecord,
  { search, to, from, subject, since, limit }: z.output<typeof heldMessagesQuery>,
): Promise<HeldMessages> {
  const folder = folderOf(deps, record) ?? "";
  const ids = idsIn((await filesOf(deps, record)) ?? []);
  const recent = cameAfter(ids, since);
  const messages: HeldMessage[] = [];
  let matching = 0;
  for (let index = 0; index < recent.length; index += AT_ONCE) {
    const read = await Promise.all(recent.slice(index, index + AT_ONCE).map((id) => summaryOf(folder, id)));
    for (const one of read) {
      if (one === null) {
        continue;
      }
      const { all, ...message } = one;
      const receivers = [...message.to.map(written), ...all];
      const sender = message.from === null ? "" : written(message.from);
      if (
        says(search, message.subject, sender, ...receivers) &&
        says(to, ...receivers) &&
        says(from, sender) &&
        says(subject, message.subject)
      ) {
        matching += 1;
        if (messages.length < limit) {
          messages.push(message);
        }
      }
    }
  }
  return { messages, matching, total: ids.length };
}

async function requireContent(
  deps: AppDeps,
  record: MailboxRecord,
  id: string,
): Promise<{ folder: string; content: Buffer; sizeBytes: number }> {
  const folder = folderOf(deps, record);
  const read = folder === null ? null : await readStart(join(folder, `${id}.eml`), MAX_MESSAGE_BYTES);
  if (folder === null || read === null) {
    throw notFound("This message is not in the mailbox, or not any more: the oldest leave when it is full.");
  }
  return { folder, content: read.start, sizeBytes: read.sizeBytes };
}

export async function readHeld(deps: AppDeps, record: MailboxRecord, id: string): Promise<HeldMessageDetail> {
  const { folder, content, sizeBytes } = await requireContent(deps, record, id);
  const envelope = await readEnvelope(folder, id);
  const { files, from, to, ...message } = readMessage(content);
  return {
    ...message,
    id,
    receivedAt: receivedAt(id),
    from: from ?? (envelope.from === "" ? null : asAddress(envelope.from)),
    to: to.length > 0 ? to : envelope.to.map(asAddress),
    sizeBytes,
    sender: envelope.from,
    recipients: envelope.to,
    port: envelope.port,
    attachments: files.map(({ name, type, content }, index) => ({
      index,
      name,
      type,
      sizeBytes: content.length,
    })),
  };
}

export const readRaw = async (deps: AppDeps, record: MailboxRecord, id: string): Promise<Buffer> =>
  (await requireContent(deps, record, id)).content;

export async function readAttachment(
  deps: AppDeps,
  record: MailboxRecord,
  id: string,
  index: number,
): Promise<MessageFile> {
  const file = readMessage(await readRaw(deps, record, id)).files[index];
  if (file === undefined) {
    throw notFound("This message has no such attachment.");
  }
  return file;
}

/** Takes away what is there now. A message that comes meanwhile stays. */
export async function clearMessages(deps: AppDeps, record: MailboxRecord): Promise<ClearedMailbox> {
  const folder = folderOf(deps, record);
  const files = (await filesOf(deps, record)) ?? [];
  const ids = new Set(idsIn(files));
  if (folder === null) {
    return { removed: 0 };
  }
  for (const file of files) {
    // What a message that is being written has so far is left to its program.
    if (ANY_FILE.test(file) && ids.has(file.slice(0, file.lastIndexOf(".")))) {
      await unlink(join(folder, file)).catch(() => {});
    }
  }
  return { removed: ids.size };
}
