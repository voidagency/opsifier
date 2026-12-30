import { createRoute } from "@hono/zod-openapi";
import {
  approval,
  approvalList,
  approvalListQuery,
  approvalPath,
  approveApprovalRequest,
  askApprovalRequest,
  refuseApprovalRequest,
} from "@opsifier/contract";
import { requirePrincipal } from "../../core/auth";
import type { Feature } from "../../core/context";
import { errorResponse, jsonBody, jsonResponse, optionalJsonBody } from "../../core/openapi";
import {
  approve,
  askForApproval,
  concludeInterrupted,
  getApproval,
  listApprovals,
  refuse,
  withdraw,
} from "./service";

const BASE = "/api/v1/approvals";
const ONE = `${BASE}/{approval}`;
const tags = ["Approvals"];
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const missing = errorResponse("No such request, or not one the caller has a part in.");
const answered = errorResponse("`approval_not_waiting`: it was answered or taken back, or its time is up.");

const listRoute = createRoute({
  method: "get",
  path: BASE,
  tags,
  summary: "List what programs asked a person to approve",
  description: "Those the caller asked for, and those they could answer: calls they could make themselves.",
  request: { query: approvalListQuery },
  responses: { 200: jsonResponse(approvalList, "The newest first."), 400: invalid, 401: denied },
});

const askRoute = createRoute({
  method: "post",
  path: BASE,
  tags,
  summary: "Ask a person to approve calls an API key can't make",
  description:
    "Names the exact calls, which the panel puts into plain words. A person who could make them approves the request in their browser, and the panel then makes them, once, as that person. It can be asked for: letting a path, an address or a method through a server's password or no longer, restarting a server's proxy, and which way the visitors of a node take. Nothing that gives access to anything can. The caller needs every other right on those calls.",
  request: { body: jsonBody(askApprovalRequest) },
  responses: {
    200: jsonResponse(approval, "The same request, which waits for an answer already."),
    201: jsonResponse(approval, "It waits for an answer. `page` is where to give it."),
    400: errorResponse(
      "The request failed validation, or one of its calls can't be asked for: `not_askable`.",
    ),
    401: denied,
    403: errorResponse("The caller lacks a right of its own on one of the calls."),
    404: errorResponse("One of the calls is about something that does not exist."),
    409: errorResponse("One of the calls would be refused as things are, or too many requests wait already."),
    429: errorResponse("Too many requests."),
  },
});

const getRoute = createRoute({
  method: "get",
  path: ONE,
  tags,
  summary: "Read a request: what it asks for, and what came of it",
  request: { params: approvalPath },
  responses: {
    200: jsonResponse(approval, "The request, with the answer of each call once it was made."),
    400: invalid,
    401: denied,
    404: missing,
  },
});

const approveRoute = createRoute({
  method: "post",
  path: `${ONE}/approve`,
  tags,
  summary: "Approve a request, and make its calls",
  description:
    "For a person in a browser: neither an API key nor a session of the command line can. The calls are made now, as this person, up to the first that fails. Send the `revision` of the request as they read it: `approval_changed` says that it is no longer the same, and the request goes on waiting with what its calls say now.",
  request: { params: approvalPath, body: jsonBody(approveApprovalRequest) },
  responses: {
    200: jsonResponse(approval, "`done`, or `failed` with the answer of the call that failed."),
    400: invalid,
    401: denied,
    403: errorResponse("The caller is a program, or could not make these calls."),
    404: missing,
    409: errorResponse(
      "`approval_not_waiting`: it was answered or taken back, or its time is up. `approval_changed`: it says something else now.",
    ),
  },
});

const refuseRoute = createRoute({
  method: "post",
  path: `${ONE}/refuse`,
  tags,
  summary: "Refuse a request",
  request: { params: approvalPath, body: optionalJsonBody(refuseApprovalRequest) },
  responses: {
    200: jsonResponse(approval, "Refused: nothing was done."),
    400: invalid,
    401: denied,
    403: errorResponse("The caller is a program, or could not make these calls."),
    404: missing,
    409: answered,
  },
});

const withdrawRoute = createRoute({
  method: "delete",
  path: ONE,
  tags,
  summary: "Take a request back",
  request: { params: approvalPath },
  responses: {
    200: jsonResponse(approval, "Withdrawn: nobody can approve it any more."),
    400: invalid,
    401: denied,
    403: errorResponse("Somebody else asked for it."),
    404: missing,
    409: answered,
  },
});

export const feature: Feature = {
  boot(deps) {
    concludeInterrupted(deps);
  },

  register(app, deps) {
    app.openapi(listRoute, (c) =>
      c.json(listApprovals(deps, requirePrincipal(c), c.req.valid("query").waiting === "true"), 200),
    );

    app.openapi(askRoute, async (c) => {
      const { approval: asked, isNew } = await askForApproval(deps, app, c, c.req.valid("json"));
      return isNew ? c.json(asked, 201) : c.json(asked, 200);
    });

    app.openapi(getRoute, (c) =>
      c.json(getApproval(deps, requirePrincipal(c), c.req.valid("param").approval), 200),
    );

    app.openapi(approveRoute, async (c) =>
      c.json(await approve(deps, app, c, c.req.valid("param").approval, c.req.valid("json").revision), 200),
    );

    app.openapi(refuseRoute, (c) =>
      c.json(refuse(deps, c, c.req.valid("param").approval, c.req.valid("json")?.comment), 200),
    );

    app.openapi(withdrawRoute, (c) =>
      c.json(withdraw(deps, requirePrincipal(c), c.req.valid("param").approval), 200),
    );
  },
};
