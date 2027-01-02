import { conflict, notFound } from "../../core/errors";
import type { ServiceRecord } from "../services/repo";
import type { StoredMailbox } from "./spec";

export type MailboxRecord = ServiceRecord & { spec: ServiceRecord["spec"] & { mailbox: StoredMailbox } };

export const isMailboxRecord = (record: ServiceRecord): record is MailboxRecord =>
  record.spec.mailbox !== null;

export function asMailbox(record: ServiceRecord): MailboxRecord {
  if (!isMailboxRecord(record)) {
    throw notFound("This service is not a mailbox.");
  }
  return record;
}

/**
 * A mailbox runs the panel's own program on the settings the panel writes for it. What else an App can be given
 * would be ignored, or keep it from taking the mail, so it is refused with the reason.
 */
export function assertNotMailbox({ spec }: Pick<ServiceRecord, "spec">, reason: string): void {
  if (spec.mailbox !== null) {
    throw conflict("mailbox_managed", reason);
  }
}
