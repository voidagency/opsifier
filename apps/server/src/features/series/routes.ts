import { createRoute } from "@hono/zod-openapi";
import { seriesDetail, seriesList, seriesPath, seriesRecipe } from "@opsifier/contract";
import type { Context } from "hono";
import { requirePrincipal } from "../../core/auth";
import type { AppDeps, AppEnv, Feature } from "../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { cameFrom } from "../requests/self";
import {
  createSeries,
  deleteSeries,
  followSeries,
  readAll,
  readSeries,
  resumeSeries,
  stopSeries,
} from "./service";

const tags = ["Series"];
const PATH = "/api/v1/series";
const denied = errorResponse("Not signed in.");
const refused = errorResponse("Only an administrator can do this.");
const missing = errorResponse("No such series.");

const listRoute = createRoute({
  method: "get",
  path: PATH,
  tags,
  summary: "The series of checks, the newest first",
  responses: {
    200: jsonResponse(seriesList, "Each with how many of its projects are in each state."),
    401: denied,
    403: refused,
  },
});

const createSeriesRoute = createRoute({
  method: "post",
  path: PATH,
  tags,
  summary: "Run the same checks on several projects, one after the other",
  description:
    "By default each project is copied first, data included, into a project whose network is closed, and the copy goes with all it holds once its turn is over. `prepare` gets the copy ready, `checks` look at it, and with a `change` they look at it again after that. With `on: services`, the services themselves are checked, by their own scripts and by opening their pages, and nothing in them changes. Everything the series does is asked for in the name of whoever asked for it, with their rights. A recipe that could not be followed in one of the projects is refused before anything is done. Write no password in it: it is kept with the results.",
  request: { body: jsonBody(seriesRecipe) },
  responses: {
    202: jsonResponse(seriesDetail, "The series, which begins as soon as the one before it is over."),
    400: errorResponse("The recipe can't be followed: each field says why."),
    401: denied,
    403: refused,
  },
});

const readRoute = createRoute({
  method: "get",
  path: `${PATH}/{series}`,
  tags,
  summary: "A series, its recipe and what was found in each project",
  request: { params: seriesPath },
  responses: {
    200: jsonResponse(seriesDetail, "What is known by now."),
    401: denied,
    403: refused,
    404: missing,
  },
});

const stopRoute = createRoute({
  method: "post",
  path: `${PATH}/{series}/stop`,
  tags,
  summary: "Stop a series where it is",
  description: "What it found is kept, and the copy it was at goes.",
  request: { params: seriesPath },
  responses: {
    200: jsonResponse(seriesDetail, "The series, which ends in a moment."),
    401: denied,
    403: refused,
    404: missing,
    409: errorResponse("It is over."),
  },
});

const resumeRoute = createRoute({
  method: "post",
  path: `${PATH}/{series}/resume`,
  tags,
  summary: "Go on with what a series did not get to the end of",
  description:
    "The projects it never got to the end of are taken again, and those it could tell nothing of. What it found in the others stays as it is.",
  request: { params: seriesPath },
  responses: {
    202: jsonResponse(seriesDetail, "The series, which begins as soon as the one before it is over."),
    400: errorResponse("The recipe can't be followed any more: each field says why."),
    401: denied,
    403: refused,
    404: missing,
    409: errorResponse("It is not over, or has nothing left to look at."),
  },
});

const deleteRoute = createRoute({
  method: "delete",
  path: `${PATH}/{series}`,
  tags,
  summary: "Forget a series and what it found",
  request: { params: seriesPath },
  responses: {
    204: { description: "Forgotten." },
    401: denied,
    403: refused,
    404: missing,
    409: errorResponse("It is not over."),
  },
});

const following = new WeakMap<AppDeps, () => void>();

export const feature: Feature = {
  ready(deps) {
    if (deps.config.link === null && deps.config.demo === null) {
      following.set(deps, followSeries(deps));
    }
  },

  shutdown(deps) {
    following.get(deps)?.();
    following.delete(deps);
  },

  register(app, deps) {
    const askerIn = (c: Context<AppEnv>) => ({ app, from: cameFrom(c), principal: requirePrincipal(c) });

    app.openapi(listRoute, (c) => c.json(readAll(deps), 200));
    app.openapi(createSeriesRoute, (c) => c.json(createSeries(deps, c.req.valid("json"), askerIn(c)), 202));
    app.openapi(readRoute, (c) => c.json(readSeries(deps, c.req.valid("param").series), 200));
    app.openapi(stopRoute, (c) => c.json(stopSeries(deps, c.req.valid("param").series), 200));
    app.openapi(resumeRoute, (c) => c.json(resumeSeries(deps, c.req.valid("param").series, askerIn(c)), 202));
    app.openapi(deleteRoute, (c) => {
      deleteSeries(deps, c.req.valid("param").series);
      return c.body(null, 204);
    });
  },
};
