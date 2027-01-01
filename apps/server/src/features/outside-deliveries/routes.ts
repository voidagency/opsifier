import { createRoute, z } from "@hono/zod-openapi";
import {
  actionEntry,
  OUTSIDE_PROGRAM_PATH,
  OUTSIDE_TURN_PATH,
  outsideDeliveriesQuery,
  outsideDeliveryList,
  outsideDeliveryPath,
  outsideDeliveryRequest,
  outsideProgram,
  outsideProgramKey,
  outsideSitePath,
  saveOutsideProgramRequest,
} from "@opsifier/contract";
import type { Context } from "hono";
import { toActionEntry } from "../../core/actions";
import { requirePrincipal } from "../../core/auth";
import type { AppEnv, Feature } from "../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import {
  askDelivery,
  askReturn,
  askVersion,
  deliveriesOf,
  outsideDeliveriesOf,
  programOfKey,
  readProgram,
  removeProgram,
  renewKey,
  saveProgram,
} from "./service";

const tags = ["Sites elsewhere"];
const PATH = "/api/v1/outside-sites/{site}";
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const refused = errorResponse("Only an administrator can do this.");
const personOnly = errorResponse("Only an administrator can do this, signed in: no key can.");
const missing = errorResponse("No such site, or nothing puts its versions online yet.");
const busy = errorResponse("It is being read, or a version of it is being put online.");
const text = (description: string) => ({
  description,
  content: { "text/plain": { schema: z.string() } },
});

const programRoute = createRoute({
  method: "get",
  path: `${PATH}/program`,
  tags,
  summary: "What puts its new versions online",
  description:
    "The panel never goes into the server of a site elsewhere. A program that runs there asks it once a minute whether there is something to do, and holds the commands itself. This is that program, to be read before it is put there, and whether it was heard of.",
  request: { params: outsideSitePath },
  responses: {
    200: jsonResponse(outsideProgram, "The program."),
    400: invalid,
    401: denied,
    403: personOnly,
    404: missing,
  },
});

const saveRoute = createRoute({
  method: "put",
  path: `${PATH}/program`,
  tags,
  summary: "Say how its new versions are put online",
  description:
    "Writes the program from the commands of each step. When what it does changes, the one on the server of the site has to be replaced: until then, the panel asks nothing of it.",
  request: { params: outsideSitePath, body: jsonBody(saveOutsideProgramRequest) },
  responses: {
    200: jsonResponse(outsideProgram, "The program as it is now."),
    400: invalid,
    401: denied,
    403: personOnly,
    404: errorResponse("No such site."),
    409: errorResponse("The panel has no address yet, or a version of the site is being put online."),
  },
});

const removeRoute = createRoute({
  method: "delete",
  path: `${PATH}/program`,
  tags,
  summary: "Put no more versions of it online",
  description:
    "Its key is worth nothing from then on. The program stays on the server of the site until somebody takes it away.",
  request: { params: outsideSitePath },
  responses: {
    204: { description: "The panel puts nothing online there any more." },
    400: invalid,
    401: denied,
    403: personOnly,
    404: missing,
    409: busy,
  },
});

const keyRoute = createRoute({
  method: "post",
  path: `${PATH}/program/key`,
  tags,
  summary: "Make a key for its program",
  description:
    "The answer is the whole file that goes next to the program, under the name `key`. It is shown once. The key before it is worth nothing any more.",
  request: { params: outsideSitePath },
  responses: {
    201: jsonResponse(outsideProgramKey, "The file."),
    400: invalid,
    401: denied,
    403: personOnly,
    404: missing,
    409: busy,
  },
});

const versionRoute = createRoute({
  method: "post",
  path: `${PATH}/program/version`,
  tags,
  summary: "Ask which version runs",
  description:
    "Changes nothing: it is how the program is tried once it is there. The answer comes with the next minute, in `state` of the program.",
  request: { params: outsideSitePath },
  responses: {
    202: jsonResponse(actionEntry, "The Action that is asking."),
    400: invalid,
    401: denied,
    403: personOnly,
    404: missing,
    409: errorResponse("Its program is not there to be asked, or is at work."),
  },
});

const listRoute = createRoute({
  method: "get",
  path: `${PATH}/deliveries`,
  tags,
  summary: "The versions that were put online, and how each went",
  description:
    "Newest first. `delivered`: the version is there, and the site is as it was before. `undone`: it did not stay, and the one before is back. `stopped`: nothing was changed. `stuck`: somebody has to look.",
  request: { params: outsideSitePath, query: outsideDeliveriesQuery },
  responses: {
    200: jsonResponse(outsideDeliveryList, "The versions, and whether another can be asked for."),
    400: invalid,
    401: denied,
    403: refused,
    404: errorResponse("No such site."),
  },
});

const deliverRoute = createRoute({
  method: "post",
  path: `${PATH}/deliveries`,
  tags,
  summary: "Put a version of it online",
  description:
    "Reads the site, has the version put there, and reads the site again until it is as it was. When it isn't in the time it is given, the version before is brought back. The Action succeeds when the version stays. Cancelling it goes back too, once something was changed. A key can ask a person for it.",
  request: { params: outsideSitePath, body: jsonBody(outsideDeliveryRequest) },
  responses: {
    202: jsonResponse(actionEntry, "The Action that is doing it."),
    400: invalid,
    401: denied,
    403: personOnly,
    404: missing,
    409: errorResponse("Its program is not there to be asked, or the site is being read."),
  },
});

const returnRoute = createRoute({
  method: "post",
  path: `${PATH}/deliveries/{delivery}/back`,
  tags,
  summary: "Bring the version before it back",
  description:
    "Only for the last version that was put online. When its steps bring a copy of the data back as well, what the site was given since is lost.",
  request: { params: outsideDeliveryPath },
  responses: {
    202: jsonResponse(actionEntry, "The Action that is doing it."),
    400: invalid,
    401: denied,
    403: personOnly,
    404: missing,
    409: errorResponse("There is no way back from it, or its program is not there to be asked."),
  },
});

const word = z.string().regex(/^[A-Za-z0-9_-]{0,80}$/);

const turnRoute = createRoute({
  method: "post",
  path: OUTSIDE_TURN_PATH,
  tags,
  summary: "For the program of a site elsewhere: what is there to do?",
  description:
    "Asked with the key of that program. The answer is a word and a value on each line: `rest`, `wait`, or `do` with a job, its step and what it is given. How the last job ended comes with the next question, and what it said in its body.",
  request: {
    query: z.object({ digest: word, who: word, known: word, code: z.string().regex(/^\d{0,3}$/) }),
    body: { content: { "text/plain": { schema: z.string() } } },
  },
  responses: {
    200: text("What to do."),
    400: invalid,
    401: errorResponse("This key is not valid."),
  },
});

const ownRoute = createRoute({
  method: "get",
  path: OUTSIDE_PROGRAM_PATH,
  tags,
  summary: "For whoever puts it there: the program, as it was written",
  description: "Asked with the key of that program. Read it before it runs.",
  responses: {
    200: text("The program."),
    401: errorResponse("This key is not valid."),
  },
});

const isForPrograms = (path: string): boolean => path.startsWith("/api/v1/outside-programs/");

const BEARER = /^Bearer (\S+)$/i;
const keyOf = (c: Context<AppEnv>): string | undefined =>
  BEARER.exec(c.req.header("authorization") ?? "")?.[1];

export const feature: Feature = {
  // The key of a program is checked by its routes, and is worth nothing to any other.
  isPublicPath: isForPrograms,
  readsOwnBearer: isForPrograms,

  ready(deps) {
    if (deps.config.link === null && deps.config.demo === null) {
      outsideDeliveriesOf(deps).concludeInterrupted();
    }
  },

  register(app, deps) {
    app.openapi(programRoute, (c) => c.json(readProgram(deps, c.req.valid("param").site), 200));
    app.openapi(saveRoute, (c) => {
      const { email } = requirePrincipal(c).user;
      return c.json(saveProgram(deps, c.req.valid("param").site, c.req.valid("json"), email), 200);
    });
    app.openapi(removeRoute, (c) => {
      removeProgram(deps, c.req.valid("param").site, requirePrincipal(c).user.email);
      return c.body(null, 204);
    });
    app.openapi(keyRoute, (c) => {
      c.header("Cache-Control", "no-store");
      return c.json(renewKey(deps, c.req.valid("param").site, requirePrincipal(c).user.email), 201);
    });
    app.openapi(versionRoute, (c) => c.json(toActionEntry(askVersion(deps, c.req.valid("param").site)), 202));
    app.openapi(listRoute, (c) =>
      c.json(deliveriesOf(deps, c.req.valid("param").site, c.req.valid("query").limit), 200),
    );
    app.openapi(deliverRoute, (c) => {
      const { email } = requirePrincipal(c).user;
      return c.json(
        toActionEntry(askDelivery(deps, c.req.valid("param").site, c.req.valid("json"), email)),
        202,
      );
    });
    app.openapi(returnRoute, (c) => {
      const { site, delivery } = c.req.valid("param");
      return c.json(toActionEntry(askReturn(deps, site, delivery, requirePrincipal(c).user.email)), 202);
    });

    app.openapi(turnRoute, async (c) => {
      const program = programOfKey(deps, keyOf(c));
      const { code, ...told } = c.req.valid("query");
      const said = await c.req.text();
      const ended = { code: code === "" ? null : Number(code), said };
      return c.text(outsideDeliveriesOf(deps).turn(program, { ...told, ...ended }), 200);
    });
    app.openapi(ownRoute, (c) => c.text(programOfKey(deps, keyOf(c)).text, 200));
  },
};
