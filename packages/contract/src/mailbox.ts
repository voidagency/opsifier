import { z } from "zod";
import { resourceName, wholeNumber } from "./common";
import { isDatabaseEngine } from "./databases";
import { nodeChoice } from "./panel-nodes";
import { REGISTRY_TYPE } from "./registry";
import { servicePath } from "./services";

/**
 * A mailbox: a service that takes every message its project sends, and sends none. A form can then be tried
 * on a copy, and what it writes read, without anybody hearing of it.
 */
export const MAILBOX_TYPE = "mailbox";
/**
 * Whether a service of this type can send mail of its own. A mailbox only holds that of its own server, so it
 * goes where some of these are.
 */
export const maySendMail = (type: string): boolean =>
  type !== MAILBOX_TYPE && type !== REGISTRY_TYPE && !isDatabaseEngine(type);
/** What one is called when nobody says otherwise. */
export const MAILBOX_NAME = "mail";
/** Where sites hand their mail in, and the one of its ports to give when only one can be. */
export const MAILBOX_PORT = 587;
/** Where it listens: the ports of mail servers, and the one that tools for developers use. */
export const MAILBOX_PORTS = [25, MAILBOX_PORT, 2525, 1025] as const;

/** Past either, the oldest messages leave. */
export const MAX_HELD_MESSAGES = 500;
export const MAX_HELD_BYTES = 200 * 1024 * 1024;
/** A larger one is refused, as a mail server would. */
export const MAX_MESSAGE_BYTES = 25 * 1024 * 1024;

export const MAX_MAILBOX_HOSTS = 20;
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOST = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`);

/** The name of a mail server, as a service is told of it. An address by numbers is no name: Docker answers to none. */
export const mailboxHost = z
  .string()
  .trim()
  .toLowerCase()
  .min(1, "Required")
  .max(253, "That name is too long")
  .regex(HOST, "Enter the name of a mail server, such as smtp.example.com")
  .refine((host) => !/^[\d.]+$/.test(host), "Enter a name: nothing can answer for an address in numbers")
  .refine((host) => host !== "localhost", "A service looks for localhost in itself");

export const mailboxHosts = z
  .array(mailboxHost)
  .max(MAX_MAILBOX_HOSTS, `At most ${MAX_MAILBOX_HOSTS} names`)
  .refine((hosts) => new Set(hosts).size === hosts.length, "Each name once");

/** POST /api/v1/projects/{project}/mailboxes */
export const createMailboxRequest = z.object({
  name: resourceName.default(MAILBOX_NAME),
  /** The mail servers it answers for. Left out, those found in the variables of the project's services. */
  hosts: mailboxHosts.optional(),
  /** Left out, the server that runs what can send mail in the project. */
  node: nodeChoice,
});
export type CreateMailboxRequest = z.input<typeof createMailboxRequest>;
export type CreateMailboxFields = z.output<typeof createMailboxRequest>;

/** PUT /api/v1/projects/{project}/services/{service}/mailbox */
export const updateMailboxRequest = z.object({ hosts: mailboxHosts });
export type UpdateMailboxRequest = z.infer<typeof updateMailboxRequest>;

export const mailAddress = z.object({
  /** Empty when the message gives an address alone. */
  name: z.string(),
  address: z.string(),
});
export type MailAddress = z.infer<typeof mailAddress>;

/** A message among the others. */
export const heldMessage = z.object({
  id: z.string(),
  receivedAt: z.iso.datetime(),
  from: mailAddress.nullable(),
  to: z.array(mailAddress),
  subject: z.string(),
  sizeBytes: z.number().int().min(0),
});
export type HeldMessage = z.infer<typeof heldMessage>;

/**
 * Why what a service sends to a mail server is not held.
 *
 * - `address`: it is given by its address in numbers, and a mailbox only takes the place of a name.
 * - `not_answered`: this mailbox was not told to answer for that name.
 * - `not_in_force`: it was, and doesn't yet: it doesn't run, or the name was added since it was deployed.
 * - `started_before`: the service runs since before this mailbox answered for that name, so it may still use the
 *   connection or the address of the real server. It is held once the service starts again.
 */
export const mailNotHeld = z.enum(["address", "not_answered", "not_in_force", "started_before"]);
export type MailNotHeld = z.infer<typeof mailNotHeld>;

/** A mail server that a variable of the project names, and whether what is sent there is held by this mailbox. */
export const foundMailHost = z.object({
  /** Its name, or its address when that is what the variable gives. */
  host: z.string(),
  service: z.string(),
  /** Empty when something else than a variable names it, such as a command. */
  variable: z.string(),
  held: z.boolean(),
  /** Null when it is held. */
  reason: mailNotHeld.nullable(),
});
export type FoundMailHost = z.infer<typeof foundMailHost>;

/** A service that runs since before the mailbox answered for these names, and may send there for real until it starts again. */
export const mailToRestart = z.object({ service: z.string(), hosts: z.array(z.string()) });
export type MailToRestart = z.infer<typeof mailToRestart>;

/** GET /api/v1/projects/{project}/services/{service}/mailbox */
export const mailboxState = z.object({
  /** What the services of its project call it. */
  address: z.string(),
  ports: z.array(z.number().int()),
  hosts: z.array(z.string()),
  /** Those of them that it answers to by now. None while it doesn't run, and one that was added waits for its next deployment. */
  inForce: z.array(z.string()),
  /** What the variables of the project's services on this server say of mail servers. */
  found: z.array(foundMailHost),
  /**
   * What still sends for real although the mailbox answers, until each is restarted. Nothing does that by itself. For a
   * name that no variable gives, nobody can say who uses it: every service that could is there.
   */
  toRestart: z.array(mailToRestart),
  /** How many it holds. Null when its folder can't be read. */
  total: z.number().int().min(0).nullable(),
});
export type MailboxState = z.infer<typeof mailboxState>;

/** What to look for. Each part is looked for anywhere in what it is about, whatever the case. */
export const heldMessagesQuery = z.object({
  /** In any of the three that follow. */
  search: z.string().trim().max(200).optional(),
  to: z.string().trim().max(200).optional(),
  from: z.string().trim().max(200).optional(),
  subject: z.string().trim().max(200).optional(),
  /** Only what came later than this. */
  since: z.iso.datetime({ offset: true }).optional(),
  limit: wholeNumber(1, MAX_HELD_MESSAGES).default(50),
});
export type HeldMessagesQuery = Partial<z.infer<typeof heldMessagesQuery>>;

/** GET /api/v1/projects/{project}/services/{service}/mailbox/messages, the latest first. */
export const heldMessages = z.object({
  messages: z.array(heldMessage),
  /** How many match, whether they are all here or not. */
  matching: z.number().int().min(0),
  total: z.number().int().min(0),
});
export type HeldMessages = z.infer<typeof heldMessages>;

/** GET /api/v1/projects/{project}/services/{service}/mailbox/arrivals, the latest first. */
export const mailArrivalsQuery = heldMessagesQuery.pick({ since: true, limit: true });
export type MailArrivalsQuery = Partial<z.infer<typeof mailArrivalsQuery>>;

/** What a key that only reads is told of a message: nothing of who it is for, nor of what it says. */
export const mailArrival = heldMessage.pick({ id: true, receivedAt: true, sizeBytes: true });
export type MailArrival = z.infer<typeof mailArrival>;

export const mailArrivals = z.object({
  arrivals: z.array(mailArrival),
  /** How many came since then, whether they are all here or not. */
  matching: z.number().int().min(0),
  total: z.number().int().min(0),
});
export type MailArrivals = z.infer<typeof mailArrivals>;

export const mailAttachment = z.object({
  /** Its place in the message, which its address ends with. */
  index: z.number().int().min(0),
  name: z.string(),
  type: z.string(),
  sizeBytes: z.number().int().min(0),
});
export type MailAttachment = z.infer<typeof mailAttachment>;

/** GET /api/v1/projects/{project}/services/{service}/mailbox/messages/{message} */
export const heldMessageDetail = heldMessage.extend({
  cc: z.array(mailAddress),
  replyTo: z.array(mailAddress),
  /** Who the mail server was told to hand it to, which also names those in blind copy. */
  recipients: z.array(z.string()),
  /** Who it was told it comes from, where a failure would be sent back. */
  sender: z.string(),
  port: z.number().int().nullable(),
  /** What the message says as text. Null when it only has a page. */
  text: z.string().nullable(),
  html: z.string().nullable(),
  /** Whether the text or the page was too long to be given whole. */
  cut: z.boolean(),
  /** Where its links lead, each once, in the order they come. */
  links: z.array(z.string()),
  attachments: z.array(mailAttachment),
  headers: z.array(z.object({ name: z.string(), value: z.string() })),
});
export type HeldMessageDetail = z.infer<typeof heldMessageDetail>;

/** As the catcher names them: the moment it came, then something drawn at random. */
export const heldMessageId = z.string().regex(/^\d{13}-[0-9a-f]{8}$/, "Invalid id");
export const heldMessagePath = servicePath.extend({ message: heldMessageId });
export const heldAttachmentPath = heldMessagePath.extend({ index: wholeNumber(0, 999) });

/** DELETE /api/v1/projects/{project}/services/{service}/mailbox/messages */
export const clearedMailbox = z.object({ removed: z.number().int().min(0) });
export type ClearedMailbox = z.infer<typeof clearedMailbox>;
