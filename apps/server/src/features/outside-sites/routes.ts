import { createRoute } from "@hono/zod-openapi";
import {
  actionEntry,
  outsideReadingPage,
  outsideReadingsQuery,
  outsideSite,
  outsideSiteList,
  outsideSitePath,
  saveOutsideSiteRequest,
} from "@opsifier/contract";
import { toActionEntry } from "../../core/actions";
import { requirePrincipal } from "../../core/auth";
import type { Feature } from "../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import {
  askReading,
  findOutsideSite,
  listOutsideSites,
  outsideSitesOf,
  readingsOf,
  removeOutsideSite,
  saveOutsideSite,
} from "./service";

const tags = ["Sites elsewhere"];
const PATH = "/api/v1/outside-sites";
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const refused = errorResponse("Only an administrator can do this.");
const personOnly = errorResponse("Only an administrator can do this, signed in: no key can.");
const missing = errorResponse("No such site.");

const listRoute = createRoute({
  method: "get",
  path: PATH,
  tags,
  summary: "The sites that run elsewhere, and how each was found last",
  description:
    "The panel looks at each as any visitor could, over https, and changes nothing there. What is expected of one is measured one thing at a time: `held`, `broken`, or `unmeasured` when nobody can tell, as when the site is down.",
  responses: {
    200: jsonResponse(outsideSiteList, "The sites, by name."),
    401: denied,
    403: refused,
  },
});

const addRoute = createRoute({
  method: "post",
  path: PATH,
  tags,
  summary: "Look at a site that runs elsewhere",
  description:
    "Without a `schedule`, it is only read when somebody asks for it. The name has to lead to public addresses. Add a site only if its owner lets you.",
  request: { body: jsonBody(saveOutsideSiteRequest) },
  responses: {
    201: jsonResponse(outsideSite, "The site. Nothing was read of it yet."),
    400: invalid,
    401: denied,
    403: personOnly,
    409: errorResponse("This panel looks at as many sites as it can."),
  },
});

const readRoute = createRoute({
  method: "get",
  path: `${PATH}/{site}`,
  tags,
  summary: "One of them, and what is expected of it",
  request: { params: outsideSitePath },
  responses: {
    200: jsonResponse(outsideSite, "The site."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
  },
});

const changeRoute = createRoute({
  method: "put",
  path: `${PATH}/{site}`,
  tags,
  summary: "Change what is expected of it",
  description:
    "Replaces all of it. What was found before stays, unless `host` changes: it is then another site, whose history begins again.",
  request: { params: outsideSitePath, body: jsonBody(saveOutsideSiteRequest) },
  responses: {
    200: jsonResponse(outsideSite, "The site as it is now."),
    400: invalid,
    401: denied,
    403: personOnly,
    404: missing,
  },
});

const removeRoute = createRoute({
  method: "delete",
  path: `${PATH}/{site}`,
  tags,
  summary: "Look at it no more",
  description: "What was found of it goes as well. The site itself is not touched.",
  request: { params: outsideSitePath },
  responses: {
    204: { description: "The panel doesn't look at it any more." },
    400: invalid,
    401: denied,
    403: personOnly,
    404: missing,
  },
});

const historyRoute = createRoute({
  method: "get",
  path: `${PATH}/{site}/readings`,
  tags,
  summary: "What was found of it, and when",
  description:
    "Newest first. Readings one after the other that found the same are one entry, from its `at` to its `until`. `before` goes further back, with the `next` of the answer before.",
  request: { params: outsideSitePath, query: outsideReadingsQuery },
  responses: {
    200: jsonResponse(outsideReadingPage, "What was found."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
  },
});

const askRoute = createRoute({
  method: "post",
  path: `${PATH}/{site}/readings`,
  tags,
  summary: "Read it now",
  description:
    "Asks for each address once, half a second apart, and a second time for what is not as expected. The Action succeeds once the site was read, whatever was found: the readings say what.",
  request: { params: outsideSitePath },
  responses: {
    202: jsonResponse(actionEntry, "The Action that is reading it."),
    400: invalid,
    401: denied,
    403: refused,
    404: missing,
    409: errorResponse("It is being read already."),
    429: errorResponse("It was read less than a minute ago."),
  },
});

export const feature: Feature = {
  ready(deps) {
    // A node has no site of its own to look at: its panel does all of it.
    if (deps.config.link === null && deps.config.demo === null) {
      outsideSitesOf(deps).start();
    }
  },

  shutdown: (deps) => outsideSitesOf(deps).stop(),

  register(app, deps) {
    app.openapi(listRoute, (c) => c.json({ sites: listOutsideSites(deps) }, 200));
    app.openapi(addRoute, (c) =>
      c.json(saveOutsideSite(deps, null, c.req.valid("json"), requirePrincipal(c).user.email), 201),
    );
    app.openapi(readRoute, (c) => c.json(findOutsideSite(deps, c.req.valid("param").site), 200));
    app.openapi(changeRoute, (c) =>
      c.json(
        saveOutsideSite(deps, c.req.valid("param").site, c.req.valid("json"), requirePrincipal(c).user.email),
        200,
      ),
    );
    app.openapi(removeRoute, (c) => {
      removeOutsideSite(deps, c.req.valid("param").site, requirePrincipal(c).user.email);
      return c.body(null, 204);
    });
    app.openapi(historyRoute, (c) =>
      c.json(readingsOf(deps, c.req.valid("param").site, c.req.valid("query")), 200),
    );
    app.openapi(askRoute, (c) => {
      const principal = requirePrincipal(c);
      const askedBy = principal.kind === "token" ? principal.tokenName : principal.user.email;
      return c.json(toActionEntry(askReading(deps, c.req.valid("param").site, askedBy)), 202);
    });
  },
};
