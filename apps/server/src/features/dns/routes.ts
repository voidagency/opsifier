import { createRoute } from "@hono/zod-openapi";
import {
  actionEntry,
  createDnsAccountRequest,
  dnsAccount,
  dnsAccountList,
  dnsAccountPath,
  dnsChangeList,
  dnsChangePath,
  dnsNameDetail,
  dnsNameList,
  dnsNamePath,
  pointDnsNameRequest,
  updateDnsAccountRequest,
} from "@opsifier/contract";
import type { Context } from "hono";
import { toActionEntry } from "../../core/actions";
import { requirePrincipal, requireSessionPrincipal } from "../../core/auth";
import type { AppEnv, Feature } from "../../core/context";
import { notFound } from "../../core/errors";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { checkAccount, createAccount, listAccounts, removeAccount, updateAccount } from "./accounts";
import { listChanges, type Requester, startPoint, startUndo } from "./change";
import { listNames, lookAt, toDetail } from "./names";

const BASE = "/api/v1/dns";
const tags = ["DNS"];
const invalid = errorResponse("The request failed validation, or the provider does not accept the key.");
const denied = errorResponse("Not signed in.");
const refused = errorResponse("Only an administrator can do this.");
const provider = errorResponse("The provider did not answer.");
const missingAccount = errorResponse("No such DNS account.");
const notHeld = errorResponse("No connected account holds a zone for this name.");
const accepted = jsonResponse(actionEntry, "The Action doing the work.");

const listAccountsRoute = createRoute({
  method: "get",
  path: `${BASE}/accounts`,
  tags,
  summary: "List the DNS accounts",
  description: "With the zones each one held when it was last checked. Never their secret.",
  responses: { 200: jsonResponse(dnsAccountList, "By name."), 401: denied, 403: refused },
});

const createAccountRoute = createRoute({
  method: "post",
  path: `${BASE}/accounts`,
  tags,
  summary: "Connect a DNS account",
  description:
    "The key is tried first, and nothing is kept of one that doesn't work. It needs to read the zones, and to create and delete their A, AAAA and CNAME records.",
  request: { body: jsonBody(createDnsAccountRequest) },
  responses: {
    201: jsonResponse(dnsAccount, "The account and its zones."),
    400: invalid,
    401: denied,
    403: refused,
    409: errorResponse("The name or a zone is taken, or the key lacks a right."),
    503: provider,
  },
});

const updateAccountRoute = createRoute({
  method: "put",
  path: `${BASE}/accounts/{id}`,
  tags,
  summary: "Change a DNS account",
  description: "A secret left out stays as it is. Until the new settings work, the ones before stay.",
  request: { params: dnsAccountPath, body: jsonBody(updateDnsAccountRequest) },
  responses: {
    200: jsonResponse(dnsAccount, "The account as it is now."),
    400: invalid,
    401: denied,
    403: refused,
    404: missingAccount,
    409: errorResponse("The name or a zone is taken, or the key lacks a right."),
    503: provider,
  },
});

const deleteAccountRoute = createRoute({
  method: "delete",
  path: `${BASE}/accounts/{id}`,
  tags,
  summary: "Forget a DNS account",
  description: "The records stay as they are. What was changed with it can no longer be put back from here.",
  request: { params: dnsAccountPath },
  responses: { 204: { description: "Forgotten." }, 401: denied, 403: refused, 404: missingAccount },
});

const checkAccountRoute = createRoute({
  method: "post",
  path: `${BASE}/accounts/{id}/check`,
  tags,
  summary: "Read the zones of a DNS account again",
  description: "What went wrong, if anything did, is in `lastCheckError`.",
  request: { params: dnsAccountPath },
  responses: {
    200: jsonResponse(dnsAccount, "As just read."),
    401: denied,
    403: refused,
    404: missingAccount,
  },
});

const listNamesRoute = createRoute({
  method: "get",
  path: `${BASE}/names`,
  tags,
  summary: "Say where names lead",
  description:
    "Every name something of this panel answers on, among those a connected account holds a zone for.",
  responses: { 200: jsonResponse(dnsNameList, "By name."), 401: denied, 403: refused },
});

const getNameRoute = createRoute({
  method: "get",
  path: `${BASE}/names/{name}`,
  tags,
  summary: "Say where one name leads",
  description: "Read from its zone at this moment, whether or not something here answers on it.",
  request: { params: dnsNamePath },
  responses: {
    200: jsonResponse(dnsNameDetail, "Where it leads."),
    400: errorResponse("This is not a name."),
    401: denied,
    403: refused,
    404: notHeld,
    409: errorResponse("The key lacks a right."),
    503: provider,
  },
});

const pointRoute = createRoute({
  method: "post",
  path: `${BASE}/names/{name}/point`,
  tags,
  summary: "Send a name somewhere else",
  description:
    "Replaces the records that say where it leads by one address, all at once, and leaves its other records alone. Then waits for the zone's servers, passes its visitors on where that is needed and asks for its certificate. A wildcard takes along every name under it that has no record of its own. An API key can only send single names to this panel's servers, and only names something here answers on.",
  request: { params: dnsNamePath, body: jsonBody(pointDnsNameRequest) },
  responses: {
    202: accepted,
    400: errorResponse("The request failed validation, or the panel knows no address for that server."),
    401: denied,
    403: refused,
    404: notHeld,
    409: errorResponse("The records changed, or are not the panel's to change. The code says why."),
    503: provider,
  },
});

const listChangesRoute = createRoute({
  method: "get",
  path: `${BASE}/changes`,
  tags,
  summary: "List the records this panel changed",
  description: "With what each name had before.",
  responses: { 200: jsonResponse(dnsChangeList, "Newest first."), 401: denied, 403: refused },
});

const undoRoute = createRoute({
  method: "post",
  path: `${BASE}/changes/{id}/undo`,
  tags,
  summary: "Put back the records a name had",
  description: "Only for its last change, and only while the records are still those this panel wrote.",
  request: { params: dnsChangePath },
  responses: {
    202: accepted,
    401: denied,
    403: refused,
    404: errorResponse("No such change."),
    409: errorResponse("The records changed since. The code says why."),
    503: provider,
  },
});

const requesterOf = (c: Context<AppEnv>): Requester => {
  const principal = requirePrincipal(c);
  return { actorEmail: principal.user.email, isPerson: principal.kind === "session" };
};

/** Sends names to the panel's servers, in the zones of the DNS accounts it was given: see `docs/DOMAINS.md`. */
export const feature: Feature = {
  register(app, deps) {
    app.openapi(listAccountsRoute, (c) => c.json(listAccounts(deps), 200));

    app.openapi(createAccountRoute, async (c) =>
      c.json(await createAccount(deps, c.req.valid("json"), requireSessionPrincipal(c).user.email), 201),
    );

    app.openapi(updateAccountRoute, async (c) => {
      const { email } = requireSessionPrincipal(c).user;
      return c.json(await updateAccount(deps, c.req.valid("param").id, c.req.valid("json"), email), 200);
    });

    app.openapi(deleteAccountRoute, (c) => {
      removeAccount(deps, c.req.valid("param").id, requireSessionPrincipal(c).user.email);
      return c.body(null, 204);
    });

    app.openapi(checkAccountRoute, async (c) =>
      c.json(await checkAccount(deps, c.req.valid("param").id), 200),
    );

    app.openapi(listNamesRoute, async (c) => c.json(await listNames(deps), 200));

    app.openapi(getNameRoute, async (c) => {
      const looked = await lookAt(deps, c.req.valid("param").name);
      if (looked === null) {
        throw notFound("No connected DNS account holds a zone for this name.");
      }
      return c.json(toDetail(looked), 200);
    });

    app.openapi(pointRoute, async (c) =>
      c.json(
        toActionEntry(await startPoint(deps, c.req.valid("param").name, c.req.valid("json"), requesterOf(c))),
        202,
      ),
    );

    app.openapi(listChangesRoute, (c) => c.json(listChanges(deps), 200));

    app.openapi(undoRoute, async (c) =>
      c.json(toActionEntry(await startUndo(deps, c.req.valid("param").id, requesterOf(c))), 202),
    );
  },
};
