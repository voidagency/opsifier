import { createRoute } from "@hono/zod-openapi";
import {
  actionEntry,
  outsideLogCountList,
  outsideLogQuery,
  outsideLogRequest,
  outsideSitePath,
} from "@opsifier/contract";
import { toActionEntry } from "../../core/actions";
import { requirePrincipal } from "../../core/auth";
import type { Feature } from "../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { askCount, concludeInterrupted, countsOf } from "./service";

const tags = ["Sites elsewhere"];
const PATH = "/api/v1/outside-sites/{site}/log-counts";
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const refused = errorResponse("Only an administrator can do this.");

const listRoute = createRoute({
  method: "get",
  path: PATH,
  tags,
  summary: "What the access log of the site said, in numbers",
  description:
    "Newest first. Days are those of the time zone that was asked for. A log that doesn't go back far enough gives small numbers: `first` and `last` say what it holds, and `seen` how many of its lines are of each day.",
  request: { params: outsideSitePath, query: outsideLogQuery },
  responses: {
    200: jsonResponse(outsideLogCountList, "The counts, and how the program of the site stands."),
    400: invalid,
    401: denied,
    403: refused,
    404: errorResponse("No such site."),
  },
});

const askRoute = createRoute({
  method: "post",
  path: PATH,
  tags,
  summary: "Count what the access log of the site says of some days",
  description:
    "The program on the server of the site reads the log there, and changes nothing. No line of it is sent: only how many answers of each kind there were, and the addresses that were not found most often, without what follows their `?`. A name or a code in one of them is replaced by `*`.",
  request: { params: outsideSitePath, body: jsonBody(outsideLogRequest) },
  responses: {
    202: jsonResponse(actionEntry, "The Action that is counting."),
    400: invalid,
    401: denied,
    403: refused,
    404: errorResponse("No such site, or nobody has written its program yet."),
    409: errorResponse("Its program reads no log, is not there to be asked, or is at work."),
  },
});

export const feature: Feature = {
  ready(deps) {
    if (deps.config.link === null && deps.config.demo === null) {
      concludeInterrupted(deps);
    }
  },

  register(app, deps) {
    app.openapi(listRoute, (c) =>
      c.json(countsOf(deps, c.req.valid("param").site, c.req.valid("query").limit), 200),
    );
    app.openapi(askRoute, (c) => {
      const { email } = requirePrincipal(c).user;
      return c.json(
        toActionEntry(askCount(deps, c.req.valid("param").site, c.req.valid("json"), email)),
        202,
      );
    });
  },
};
