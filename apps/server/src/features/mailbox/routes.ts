import { createRoute, z } from "@hono/zod-openapi";
import {
  clearedMailbox,
  createMailboxRequest,
  heldAttachmentPath,
  heldMessageDetail,
  heldMessagePath,
  heldMessages,
  heldMessagesQuery,
  mailArrivals,
  mailArrivalsQuery,
  mailboxState,
  projectPath,
  serviceDetail,
  servicePath,
  updateMailboxRequest,
} from "@opsifier/contract";
import { requirePrincipal } from "../../core/auth";
import type { AppDeps, Feature } from "../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { requireService } from "../services/service";
import { asMailbox } from "./limits";
import { clearMessages, listArrivals, listMessages, readAttachment, readHeld, readRaw } from "./messages";
import { createMailbox, readMailbox, updateMailbox } from "./service";

const tags = ["Mailboxes"];
const BASE = "/api/v1/projects/{project}/services/{service}/mailbox";
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const forbidden = errorResponse("This takes an operator of the project.");
const unread = errorResponse(
  "This takes an operator of the project. What messages say is not for a key that only reads: `read_only_key`.",
);
const missing = errorResponse("No such mailbox.");
const noMessage = errorResponse("No such mailbox, or no such message in it.");
const binary = z.any().openapi({ type: "string", format: "binary" });

const createMailboxRoute = createRoute({
  method: "post",
  path: "/api/v1/projects/{project}/mailboxes",
  tags,
  summary: "Hold the mail of a project",
  description:
    "Creates a mailbox and starts deploying it at once. It takes every message that the services of the project send it, and sends none. It also answers, among this project alone, to the names in `hosts`: a service that is told to send its mail through `smtp.example.com` then sends it there, with nothing changed in it. Without `hosts`, those are the mail servers that the variables of the project's services name on that server. It only holds what is sent from its own server: without `node`, it goes on the one that runs the project's services, this panel's own when some of them are there, and `400 mailbox_server_needed` names the others when they are on several. A service that runs already may go on sending to the real servers until it is restarted, which nothing does by itself: once the mailbox runs, `GET .../mailbox` names those in `toRestart`. What sends its mail over the web, through the API of a provider, is not held.",
  request: { params: projectPath, body: jsonBody(createMailboxRequest) },
  responses: {
    201: jsonResponse(serviceDetail, "The service. Its deploy is under way as `activeAction`."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: errorResponse("No such project."),
    409: errorResponse("The name of the service, or that of a mail server, is taken in this project."),
  },
});

const readRoute = createRoute({
  method: "get",
  path: BASE,
  tags,
  summary: "What a mailbox answers for, and the mail servers the project names",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(
      mailboxState,
      "`found` says which variable of which service names a mail server, whether what is sent there is `held`, and the `reason` when it isn't. The rest of what the variable holds is never told. `toRestart` names the services that started before the mailbox answered: what they send may still leave until `POST /api/v1/projects/{project}/services/{service}/restart`.",
    ),
    401: denied,
    403: forbidden,
    404: missing,
  },
});

const updateRoute = createRoute({
  method: "put",
  path: BASE,
  tags,
  summary: "Change the mail servers a mailbox answers for",
  description:
    "It answers for them from its next deployment. What runs by then is to be restarted for a name that is new: see `toRestart`.",
  request: { params: servicePath, body: jsonBody(updateMailboxRequest) },
  responses: {
    200: jsonResponse(mailboxState, "As saved."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: missing,
    409: errorResponse("Another service of the project answers to one of these names."),
  },
});

const arrivalsRoute = createRoute({
  method: "get",
  path: `${BASE}/arrivals`,
  tags,
  summary: "When messages came and how large they are, the latest first",
  description:
    "Nothing of who they are for nor of what they say, so a key that only reads can be given it: to count them, or to see that something came.",
  request: { params: servicePath, query: mailArrivalsQuery },
  responses: {
    200: jsonResponse(mailArrivals, "As many as asked, how many came since then and how many there are."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: missing,
  },
});

const messagesRoute = createRoute({
  method: "get",
  path: `${BASE}/messages`,
  tags,
  summary: "The messages of a mailbox, the latest first",
  description:
    "`to` also looks among those in blind copy, which the message itself doesn't name. The oldest messages leave past 500, or 200 MiB. A key that only reads is refused, here and for each message: it has `GET .../mailbox/arrivals`.",
  request: { params: servicePath, query: heldMessagesQuery },
  responses: {
    200: jsonResponse(heldMessages, "As many as asked, and how many match in all."),
    400: invalid,
    401: denied,
    403: unread,
    404: missing,
  },
});

const messageRoute = createRoute({
  method: "get",
  path: `${BASE}/messages/{message}`,
  tags,
  summary: "One message, as its reader would have it",
  description:
    "What it says comes from whoever wrote to the mailbox. Show `html` where nothing in it can run or be fetched.",
  request: { params: heldMessagePath },
  responses: {
    200: jsonResponse(heldMessageDetail, "Its text, its page, where its links lead and its attachments."),
    401: denied,
    403: unread,
    404: noMessage,
  },
});

const rawRoute = createRoute({
  method: "get",
  path: `${BASE}/messages/{message}/raw`,
  tags,
  summary: "A message exactly as it was sent",
  request: { params: heldMessagePath },
  responses: {
    200: {
      content: { "message/rfc822": { schema: binary } },
      description: "A file that mail programs open.",
    },
    401: denied,
    403: unread,
    404: noMessage,
  },
});

const attachmentRoute = createRoute({
  method: "get",
  path: `${BASE}/messages/{message}/attachments/{index}`,
  tags,
  summary: "An attachment of a message",
  request: { params: heldAttachmentPath },
  responses: {
    200: {
      content: { "application/octet-stream": { schema: binary } },
      description: "To be saved: the panel never shows one, whatever it says it is.",
    },
    401: denied,
    403: unread,
    404: noMessage,
  },
});

const clearRoute = createRoute({
  method: "delete",
  path: `${BASE}/messages`,
  tags,
  summary: "Empty a mailbox",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(clearedMailbox, "How many messages it had."),
    401: denied,
    403: forbidden,
    404: missing,
  },
});

const actorEmailOf = (principal: ReturnType<typeof requirePrincipal>) =>
  principal.kind === "session" ? principal.user.email : undefined;

const targetOf = ({ project, service }: { project: string; service: string }) => ({
  projectName: project,
  serviceName: service,
});

/** Saved under its own name, written so that no header can be made out of it. */
const savedAs = (name: string): string =>
  `attachment; filename="${name.replace(/[^\w. -]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(
    name,
  ).replace(/['()*]/g, (letter) => `%${letter.charCodeAt(0).toString(16).toUpperCase()}`)}`;

export const feature: Feature = {
  register(app, deps: AppDeps) {
    const mailboxOf = (params: { project: string; service: string }) =>
      asMailbox(requireService(deps, targetOf(params)));

    app.openapi(createMailboxRoute, async (c) => {
      const actorEmail = actorEmailOf(requirePrincipal(c));
      const { project } = c.req.valid("param");
      return c.json(await createMailbox(deps, project, c.req.valid("json"), actorEmail), 201);
    });

    app.openapi(readRoute, async (c) => c.json(await readMailbox(deps, targetOf(c.req.valid("param"))), 200));

    app.openapi(updateRoute, async (c) => {
      const actorEmail = actorEmailOf(requirePrincipal(c));
      const target = targetOf(c.req.valid("param"));
      return c.json(await updateMailbox(deps, target, c.req.valid("json"), actorEmail), 200);
    });

    app.openapi(arrivalsRoute, async (c) =>
      c.json(await listArrivals(deps, mailboxOf(c.req.valid("param")), c.req.valid("query")), 200),
    );

    app.openapi(messagesRoute, async (c) =>
      c.json(await listMessages(deps, mailboxOf(c.req.valid("param")), c.req.valid("query")), 200),
    );

    app.openapi(messageRoute, async (c) => {
      const { message, ...at } = c.req.valid("param");
      return c.json(await readHeld(deps, mailboxOf(at), message), 200);
    });

    app.openapi(rawRoute, async (c) => {
      const { message, ...at } = c.req.valid("param");
      const content = await readRaw(deps, mailboxOf(at), message);
      return c.body(new Uint8Array(content), 200, {
        "Content-Type": "message/rfc822",
        "Content-Disposition": savedAs(`${message}.eml`),
      });
    });

    app.openapi(attachmentRoute, async (c) => {
      const { message, index, ...at } = c.req.valid("param");
      const { name, content } = await readAttachment(deps, mailboxOf(at), message, index);
      return c.body(new Uint8Array(content), 200, {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": savedAs(name),
      });
    });

    app.openapi(clearRoute, async (c) =>
      c.json(await clearMessages(deps, mailboxOf(c.req.valid("param"))), 200),
    );
  },
};
