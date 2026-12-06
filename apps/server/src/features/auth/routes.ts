import { createRoute, z } from "@hono/zod-openapi";
import {
  accountSessionList,
  accountSessionPath,
  changeCredentialsRequest,
  cliLoginAnswered,
  cliLoginApprove,
  cliLoginCollect,
  cliLoginPath,
  cliLoginPending,
  cliLoginRequest,
  cliLoginSession,
  cliLoginStart,
  cliLoginStarted,
  demoAccount,
  loginRequest,
  openedSession,
  sessionState,
  setupRequest,
  twoFactorBegin,
  twoFactorConfirm,
  twoFactorDisable,
  twoFactorEnabled,
  twoFactorSetup,
} from "@opsifier/contract";
import {
  clearSessionCookie,
  prepareDecoyHash,
  requestMeta,
  requireSessionPrincipal,
  setSessionCookie,
} from "../../core/auth";
import type { Feature } from "../../core/context";
import { notFound } from "../../core/errors";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { nextDemoReset } from "../demo/schedule";
import { adoptClaimAddress } from "../server/host";
import { createAuthService, prepareSetupToken } from "./service";

const PREFIX = "/api/v1/auth";
const tags = ["Authentication"];

const stateResponse = jsonResponse(sessionState, "The session after this request.");
const openedResponse = jsonResponse(openedSession, "The new session, and over plain HTTP its second secret.");
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const rateLimited = errorResponse("Too many attempts.");

const demoRoute = createRoute({
  method: "get",
  path: `${PREFIX}/demo`,
  tags,
  description:
    "The account of a public demonstration, which anyone may sign in with: its password is public on purpose. Every other panel answers 404.",
  responses: {
    200: jsonResponse(demoAccount, "The demonstration's account."),
    404: errorResponse("This panel is not a demonstration."),
  },
});

const sessionRoute = createRoute({
  method: "get",
  path: `${PREFIX}/session`,
  tags,
  security: [],
  responses: { 200: stateResponse },
});

const setupRoute = createRoute({
  method: "post",
  path: `${PREFIX}/setup`,
  tags,
  security: [],
  request: { body: jsonBody(setupRequest) },
  responses: {
    201: openedResponse,
    400: invalid,
    403: errorResponse("The setup code is not the one this server issued."),
    409: errorResponse("A user already exists."),
    429: rateLimited,
  },
});

const loginRoute = createRoute({
  method: "post",
  path: `${PREFIX}/login`,
  tags,
  security: [],
  request: { body: jsonBody(loginRequest) },
  responses: {
    200: openedResponse,
    400: invalid,
    401: errorResponse("Wrong credentials, or `two_factor_required` when a code is needed."),
    429: rateLimited,
  },
});

const logoutRoute = createRoute({
  method: "post",
  path: `${PREFIX}/logout`,
  tags,
  security: [],
  responses: { 200: stateResponse },
});

const credentialsRoute = createRoute({
  method: "post",
  path: `${PREFIX}/credentials`,
  tags,
  request: { body: jsonBody(changeCredentialsRequest) },
  responses: {
    200: stateResponse,
    400: invalid,
    401: denied,
    409: errorResponse("The email is taken."),
    429: rateLimited,
  },
});

const beginTwoFactorRoute = createRoute({
  method: "post",
  path: `${PREFIX}/two-factor/begin`,
  tags,
  request: { body: jsonBody(twoFactorBegin) },
  responses: {
    200: jsonResponse(
      twoFactorSetup,
      "The key of the setup under way, or a new one. It stays inactive until confirmed.",
    ),
    400: invalid,
    401: denied,
    409: errorResponse("Two-factor authentication is already on."),
    429: rateLimited,
  },
});

const enableTwoFactorRoute = createRoute({
  method: "post",
  path: `${PREFIX}/two-factor/enable`,
  tags,
  request: { body: jsonBody(twoFactorConfirm) },
  responses: {
    200: jsonResponse(twoFactorEnabled, "The session, and recovery codes that are never shown again."),
    400: invalid,
    401: denied,
    409: errorResponse("Setup was not started, or is already complete."),
    429: rateLimited,
  },
});

const disableTwoFactorRoute = createRoute({
  method: "post",
  path: `${PREFIX}/two-factor/disable`,
  tags,
  request: { body: jsonBody(twoFactorDisable) },
  responses: {
    200: stateResponse,
    400: invalid,
    401: denied,
    409: errorResponse("Two-factor authentication is not on."),
    429: rateLimited,
  },
});

const cliStartRoute = createRoute({
  method: "post",
  path: `${PREFIX}/cli/start`,
  tags,
  security: [],
  summary: "Ask to sign the command line in as a person",
  description:
    "Returns a secret device code for the command line and a short code for the person, who approves the request in a signed-in browser within ten minutes. The Opsifier app asks the same way, with `kind: mobile`.",
  request: { body: jsonBody(cliLoginStart) },
  responses: {
    201: jsonResponse(cliLoginStarted, "The request, waiting for a person to approve it."),
    400: invalid,
    429: rateLimited,
    503: errorResponse("Too many requests are waiting."),
  },
});

const cliTokenRoute = createRoute({
  method: "post",
  path: `${PREFIX}/cli/token`,
  tags,
  security: [],
  summary: "Collect the command line's session",
  description:
    "Asked every few seconds with the device code. Pending until a person answers; once approved, the session is handed over once.",
  request: { body: jsonBody(cliLoginCollect) },
  responses: {
    200: jsonResponse(
      cliLoginSession,
      "The session: a day for the command line, 30 days for the app, started over each day it is used.",
    ),
    202: jsonResponse(cliLoginPending, "Nobody has answered yet."),
    400: invalid,
    410: errorResponse("Refused, expired or unknown: start again."),
  },
});

const cliRequestPath = `${PREFIX}/cli/requests/{code}`;

const cliRequestRoute = createRoute({
  method: "get",
  path: cliRequestPath,
  tags,
  summary: "Show a command line sign-in request",
  request: { params: cliLoginPath },
  responses: {
    200: jsonResponse(cliLoginRequest, "The request, still waiting."),
    401: denied,
    403: errorResponse("Only a person signed in can answer."),
    404: errorResponse("Expired, already answered, or unknown."),
  },
});

const cliApproveRoute = createRoute({
  method: "post",
  path: `${cliRequestPath}/approve`,
  tags,
  summary: "Approve a command line sign-in request",
  description:
    "Gives the command line a session of this account for a day, or the Opsifier app one for 30 days. The person proves who they are again: with their two-factor code when they have one, else with their password.",
  request: { params: cliLoginPath, body: jsonBody(cliLoginApprove) },
  responses: {
    200: jsonResponse(cliLoginAnswered, "Approved: the command line receives its session."),
    400: invalid,
    401: denied,
    403: errorResponse("Only a person signed in can answer."),
    404: errorResponse("Expired, already answered, or unknown."),
    429: rateLimited,
  },
});

const cliDenyRoute = createRoute({
  method: "post",
  path: `${cliRequestPath}/deny`,
  tags,
  summary: "Refuse a command line sign-in request",
  request: { params: cliLoginPath },
  responses: {
    200: jsonResponse(cliLoginAnswered, "Refused: the command line is told so."),
    401: denied,
    403: errorResponse("Only a person signed in can answer."),
    404: errorResponse("Expired, already answered, or unknown."),
  },
});

const sessionsPath = "/api/v1/me/sessions";
const sessionOnly = errorResponse("Only a person signed in can do this, never an API key.");

const listSessionsRoute = createRoute({
  method: "get",
  path: sessionsPath,
  tags,
  summary: "List where you are signed in",
  description:
    "The browsers, command lines and phones holding a session of your account, without their secrets.",
  responses: {
    200: jsonResponse(accountSessionList, "Your sessions, the most recently used first."),
    401: denied,
    403: sessionOnly,
  },
});

const endSessionRoute = createRoute({
  method: "delete",
  path: `${sessionsPath}/{session}`,
  tags,
  summary: "Sign one of your sessions out",
  description:
    "Ends it at once and closes its open connections: a lost phone, say. The session making the request is refused: sign out instead.",
  request: { params: accountSessionPath },
  responses: {
    200: jsonResponse(z.object({ ok: z.literal(true) }), "Signed out."),
    400: invalid,
    401: denied,
    403: sessionOnly,
    404: errorResponse("Already ended, or not one of yours."),
    409: errorResponse("`current_session`: the session making the request."),
  },
});

export const feature: Feature = {
  publicPaths: [
    `${PREFIX}/session`,
    `${PREFIX}/setup`,
    `${PREFIX}/login`,
    `${PREFIX}/logout`,
    `${PREFIX}/cli/start`,
    `${PREFIX}/cli/token`,
    `${PREFIX}/demo`,
  ],
  boot: async (deps) => {
    await prepareDecoyHash();
    prepareSetupToken(deps);
  },

  register(app, deps) {
    const service = createAuthService(deps);

    app.openapi(sessionRoute, (c) => c.json(service.sessionState(c.get("principal")), 200));

    app.openapi(demoRoute, (c) => {
      const demo = deps.config.demo;
      if (demo === null) {
        throw notFound("This panel is not a demonstration.");
      }
      const resetsAt = nextDemoReset(deps.now(), demo.resetAt).toISOString();
      return c.json({ email: demo.email, password: demo.password, resetsAt }, 200);
    });

    app.openapi(setupRoute, async (c) => {
      const input = c.req.valid("json");
      const signedIn = await service.setup(input, requestMeta(c, deps.config));
      setSessionCookie(c, deps.config, signedIn.token, signedIn.persistent);
      // Behind NAT, the address the owner typed is the one known to reach the server: generated names use it.
      await adoptClaimAddress(deps, new URL(c.req.url).host, signedIn.state.user.email);
      return c.json(signedIn.state, 201);
    });

    app.openapi(loginRoute, async (c) => {
      const signedIn = await service.login(c.req.valid("json"), requestMeta(c, deps.config));
      setSessionCookie(c, deps.config, signedIn.token, signedIn.persistent);
      return c.json(signedIn.state, 200);
    });

    app.openapi(logoutRoute, (c) => {
      const principal = c.get("principal");
      // Only the session this request opens ends, the command line's included: a cookie caught on
      // another port of the server, without the page's second secret, opens nothing and ends nothing.
      if (principal?.kind === "session") {
        service.endSession(principal.sessionId);
      }
      clearSessionCookie(c, deps.config);
      return c.json({ status: "signed-out" as const }, 200);
    });

    app.openapi(cliStartRoute, (c) =>
      c.json(service.startCliLogin(c.req.valid("json"), requestMeta(c, deps.config)), 201),
    );

    app.openapi(cliTokenRoute, (c) => {
      const result = service.collectCliLogin(c.req.valid("json").deviceCode, requestMeta(c, deps.config));
      return result.status === "pending" ? c.json(result, 202) : c.json(result, 200);
    });

    app.openapi(cliRequestRoute, (c) => {
      requireSessionPrincipal(c);
      return c.json(service.viewCliLogin(c.req.valid("param").code, requestMeta(c, deps.config)), 200);
    });

    app.openapi(cliApproveRoute, async (c) => {
      await service.approveCliLogin(
        requireSessionPrincipal(c),
        c.req.valid("param").code,
        c.req.valid("json"),
      );
      return c.json({ status: "approved" as const }, 200);
    });

    app.openapi(cliDenyRoute, (c) => {
      requireSessionPrincipal(c);
      service.denyCliLogin(c.req.valid("param").code);
      return c.json({ status: "denied" as const }, 200);
    });

    app.openapi(listSessionsRoute, (c) =>
      c.json({ sessions: service.listSessions(requireSessionPrincipal(c)) }, 200),
    );

    app.openapi(endSessionRoute, (c) => {
      service.endOwnSession(requireSessionPrincipal(c), c.req.valid("param").session);
      return c.json({ ok: true as const }, 200);
    });

    app.openapi(credentialsRoute, async (c) => {
      const user = await service.changeCredentials(requireSessionPrincipal(c), c.req.valid("json"));
      // Kept to turning on two-factor sign-in, an account never gets this far.
      return c.json({ status: "signed-in" as const, user, twoFactorSetupRequired: false }, 200);
    });

    app.openapi(beginTwoFactorRoute, async (c) => {
      const principal = requireSessionPrincipal(c);
      const { currentPassword, newKey } = c.req.valid("json");
      return c.json(await service.beginTwoFactor(principal, currentPassword, newKey === true), 200);
    });

    app.openapi(enableTwoFactorRoute, (c) => {
      const { user, recoveryCodes } = service.enableTwoFactor(
        requireSessionPrincipal(c),
        c.req.valid("json").code,
      );
      return c.json({ status: "signed-in" as const, user, recoveryCodes }, 200);
    });

    app.openapi(disableTwoFactorRoute, async (c) => {
      const user = await service.disableTwoFactor(requireSessionPrincipal(c), c.req.valid("json"));
      // Turning it off is refused while it is required, so nothing is required of this account now.
      return c.json({ status: "signed-in" as const, user, twoFactorSetupRequired: false }, 200);
    });
  },
};
