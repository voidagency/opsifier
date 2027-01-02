import {
  actionEntry,
  type CreateMailboxRequest,
  clearedMailbox,
  heldMessageDetail,
  heldMessages,
  mailboxState,
  serviceDetail,
} from "@opsifier/contract";
import { queryOptions } from "@tanstack/react-query";
import { api, apiUrl } from "../../lib/api";
import { withBinding } from "../../lib/session-binding";
import { serviceKey } from "../services/api";

const base = (project: string, service: string) => `/projects/${project}/services/${service}/mailbox`;

export const mailboxKey = (project: string, service: string) =>
  [...serviceKey(project, service), "mailbox"] as const;

/** Somebody who tries a form looks here for what it sent: it shows up with nobody reloading the page. */
export const SOON_MS = 4_000;
/** What a page lists. An older message is found by looking for it. */
export const LISTED = 100;

export const mailboxQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: [...mailboxKey(project, service), "state"] as const,
    queryFn: ({ signal }) => api.get(base(project, service), { schema: mailboxState, signal }),
    staleTime: 0,
  });

export const messagesQuery = (project: string, service: string, search: string) =>
  queryOptions({
    queryKey: [...mailboxKey(project, service), "messages", search] as const,
    queryFn: ({ signal }) =>
      api.get(`${base(project, service)}/messages`, {
        query: { limit: LISTED, ...(search === "" ? {} : { search }) },
        schema: heldMessages,
        signal,
      }),
    staleTime: 0,
    refetchInterval: SOON_MS,
  });

/** What a message says never changes. */
export const messageQuery = (project: string, service: string, message: string) =>
  queryOptions({
    queryKey: [...mailboxKey(project, service), "message", message] as const,
    queryFn: ({ signal }) =>
      api.get(`${base(project, service)}/messages/${message}`, { schema: heldMessageDetail, signal }),
    staleTime: Number.POSITIVE_INFINITY,
  });

/**
 * What the browser saves by itself. They are plain links: the session cookie goes with them, and over plain HTTP
 * the session's second secret is in the address.
 */
export const fileOf = {
  message: (project: string, service: string, message: string) =>
    withBinding(apiUrl(`${base(project, service)}/messages/${message}/raw`)),
  attachment: (project: string, service: string, message: string, index: number) =>
    withBinding(apiUrl(`${base(project, service)}/messages/${message}/attachments/${index}`)),
};

export const mailboxApi = {
  create: (project: string, body: CreateMailboxRequest) =>
    api.post(`/projects/${project}/mailboxes`, { body, schema: serviceDetail }),
  /** It answers to them from its next deployment, which follows at once. */
  answerFor: async (project: string, service: string, hosts: string[]) => {
    await api.put(base(project, service), { body: { hosts }, schema: mailboxState });
    return api.post(`/projects/${project}/services/${service}/deploy`, { schema: actionEntry });
  },
  clear: (project: string, service: string) =>
    api.delete(`${base(project, service)}/messages`, { schema: clearedMailbox }),
};
