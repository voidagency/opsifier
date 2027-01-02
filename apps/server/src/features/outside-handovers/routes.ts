import { createRoute } from "@hono/zod-openapi";
import {
  actionEntry,
  handOverRequest,
  lookForHandoversRequest,
  outsideHandover,
  outsideHandoverList,
  outsideHandoverPath,
  outsideHandoverSettings,
  outsideHandoverTable,
  outsideSitePath,
  saveOutsideHandoverRequest,
} from "@opsifier/contract";
import { toActionEntry } from "../../core/actions";
import { type Principal, requirePrincipal } from "../../core/auth";
import type { Feature } from "../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { requireSite } from "../outside-sites/service";
import {
  handOver,
  handoversOf,
  handoverTable,
  outsideHandoversOf,
  removeHandover,
  saveHandover,
  saveHandoverSettings,
} from "./service";

const tags = ["Sites elsewhere"];
const ALL = "/api/v1/outside-handovers";
const PATH = "/api/v1/outside-sites/{site}/handovers";
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const refused = errorResponse("Only an administrator can do this.");
const personOnly = errorResponse("Only an administrator can do this, signed in: no key can.");
const missing = errorResponse("No such site, or no such version was written down for it.");

const tableRoute = createRoute({
  method: "get",
  path: ALL,
  tags,
  summary: "What was handed over, for every site, and whether it is online",
  description:
    "The longest ago first. `late` says that it was handed over longer ago than somebody has to install it, and is not known to be online.",
  responses: { 200: jsonResponse(outsideHandoverTable, "The versions."), 401: denied, 403: refused },
});

const settingsRoute = createRoute({
  method: "put",
  path: `${ALL}/settings`,
  tags,
  summary: "Say when the sites are looked at for what was handed over",
  description:
    "On that day of each month, in one message for all the sites: what was handed over long enough ago, and is not online. Nothing is sent when there is nothing to say. Without a `day`, they are only looked at when somebody asks for it.",
  request: { body: jsonBody(outsideHandoverSettings) },
  responses: {
    200: jsonResponse(outsideHandoverTable, "As it is now."),
    400: invalid,
    401: denied,
    403: personOnly,
  },
});

const lookRoute = createRoute({
  method: "post",
  path: `${ALL}/look`,
  tags,
  summary: "Look now whether what was handed over is online",
  description:
    "As any visitor could, one address at a time, and through the program on the server of the site when it has one. With a `site`, only there. The Action succeeds once they were looked at, whatever was found.",
  request: { body: jsonBody(lookForHandoversRequest) },
  responses: {
    202: jsonResponse(actionEntry, "The Action that is looking."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
    409: errorResponse("They are being looked at already, or nothing was handed over for this site."),
  },
});

const listRoute = createRoute({
  method: "get",
  path: PATH,
  tags,
  summary: "The versions that were handed over for this site",
  description: "Those still being written first, then the last handed over.",
  request: { params: outsideSitePath },
  responses: {
    200: jsonResponse(outsideHandoverList, "The versions."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
  },
});

const writeRoute = createRoute({
  method: "post",
  path: PATH,
  tags,
  summary: "Write how somebody else installs a version",
  description:
    "Nothing is sent to anybody: a person takes the document and gives it to them. A text that looks like it holds a secret is refused. `signs` is what is only true of the site once this version is there.",
  request: { params: outsideSitePath, body: jsonBody(saveOutsideHandoverRequest) },
  responses: {
    201: jsonResponse(outsideHandover, "The version, not handed over yet."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
    409: errorResponse("As many versions as can be are kept for this site."),
  },
});

const changeRoute = createRoute({
  method: "put",
  path: `${PATH}/{handover}`,
  tags,
  summary: "Change what was written of it",
  description:
    "Replaces all of it. Once it was handed over, only its `signs` can change: what somebody was given stays as they have it.",
  request: { params: outsideHandoverPath, body: jsonBody(saveOutsideHandoverRequest) },
  responses: {
    200: jsonResponse(outsideHandover, "The version as it is now."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
    409: errorResponse("It was handed over as it is."),
  },
});

const handRoute = createRoute({
  method: "post",
  path: `${PATH}/{handover}/handed`,
  tags,
  summary: "Say that it was given to them",
  description: "`at` is for one that was given to them some time ago. Said again, it changes the day.",
  request: { params: outsideHandoverPath, body: jsonBody(handOverRequest) },
  responses: {
    200: jsonResponse(outsideHandover, "The version as it is now."),
    400: invalid,
    401: denied,
    403: personOnly,
    404: missing,
  },
});

const removeRoute = createRoute({
  method: "delete",
  path: `${PATH}/{handover}`,
  tags,
  summary: "Remove what was written of it",
  description: "The site itself is not touched, whatever runs there.",
  request: { params: outsideHandoverPath },
  responses: {
    204: { description: "It is gone." },
    400: invalid,
    401: denied,
    403: personOnly,
    404: missing,
  },
});

/** Whoever wrote it: the key that did, or the person. */
const nameOf = (principal: Principal): string =>
  principal.kind === "token" ? principal.tokenName : principal.user.email;

export const feature: Feature = {
  ready(deps) {
    // A node has no site of its own to look at: its panel does all of it.
    if (deps.config.link === null && deps.config.demo === null) {
      outsideHandoversOf(deps).start();
    }
  },

  shutdown: (deps) => outsideHandoversOf(deps).stop(),

  register(app, deps) {
    app.openapi(tableRoute, (c) => c.json(handoverTable(deps), 200));
    app.openapi(settingsRoute, (c) =>
      c.json(saveHandoverSettings(deps, c.req.valid("json"), requirePrincipal(c).user.email), 200),
    );
    app.openapi(lookRoute, (c) => {
      const { site } = c.req.valid("json");
      const action = outsideHandoversOf(deps).ask(site === null ? null : requireSite(deps, site));
      return c.json(toActionEntry(action), 202);
    });
    app.openapi(listRoute, (c) => c.json({ handovers: handoversOf(deps, c.req.valid("param").site) }, 200));
    app.openapi(writeRoute, (c) => {
      const { site } = c.req.valid("param");
      return c.json(saveHandover(deps, site, null, c.req.valid("json"), nameOf(requirePrincipal(c))), 201);
    });
    app.openapi(changeRoute, (c) => {
      const { site, handover } = c.req.valid("param");
      const by = nameOf(requirePrincipal(c));
      return c.json(saveHandover(deps, site, handover, c.req.valid("json"), by), 200);
    });
    app.openapi(handRoute, (c) => {
      const { site, handover } = c.req.valid("param");
      const { email } = requirePrincipal(c).user;
      return c.json(handOver(deps, site, handover, c.req.valid("json"), email), 200);
    });
    app.openapi(removeRoute, (c) => {
      const { site, handover } = c.req.valid("param");
      removeHandover(deps, site, handover, requirePrincipal(c).user.email);
      return c.body(null, 204);
    });
  },
};
