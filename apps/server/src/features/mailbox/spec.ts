import { z } from "zod";

/** The one volume of a mailbox: the messages it took. */
export const MAILBOX_VOLUME = "messages";
export const MAILBOX_DATA_PATH = "/mail";

/** What makes a mailbox of a service, next to the `source`, the `mounts` and the `resources` an App has. */
export const storedMailbox = z.object({
  /** The mail servers it answers for, among its project. */
  hosts: z.array(z.string()).default([]),
});
export type StoredMailbox = z.infer<typeof storedMailbox>;
