import { createRoute } from "@hono/zod-openapi";
import {
  createWatchExceptionRequest,
  nodePath,
  projectPath,
  projectVulnerabilities,
  projectVulnerabilitiesQuery,
  projectWatch,
  securityOverview,
  securityProjectPath,
  servicePath,
  setNodeWatchRequest,
  setProjectWatchRequest,
  startedWatchSurvey,
  watchDiff,
  watchDiffQuery,
  watchException,
  watchExceptionList,
  watchExceptionPath,
  watchExceptionsQuery,
  watchHistory,
  watchHistoryQuery,
  watchSettings,
  watchSurvey,
  watchSurveyList,
  watchSurveyPath,
  watchSurveysQuery,
} from "@opsifier/contract";
import { toActionEntry } from "../../core/actions";
import { requirePrincipal } from "../../core/auth";
import type { AppDeps, Feature } from "../../core/context";
import { errorResponse, jsonResponse } from "../../core/openapi";
import { announceMissedSchedules } from "./events";
import {
  exceptionsEverywhere,
  overviewEverywhere,
  projectEverywhere,
  vulnerabilitiesEverywhere,
} from "./everywhere";
import { registerWatchEngine } from "./link";
import { watchFinishedActions } from "./listener";
import { startWatchScheduler, stopWatchScheduler } from "./scheduler";
import {
  createExceptions,
  endExceptionNow,
  readAllExceptions,
  readDiff,
  readHistory,
  readOverview,
  readProjectVulnerabilities,
  readProjectWatch,
  readServiceExceptions,
  readSurvey,
  readSurveys,
  saveSettings,
  setNodeWatched,
  setWatched,
  toSurvey,
} from "./service";
import { enqueueSurvey, settleInterruptedSurveys } from "./survey";

const tags = ["Security watch"];
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const refused = errorResponse("Not allowed.");
const noProject = errorResponse("No such project.");
const noService = errorResponse("No such service.");
const SERVICE = "/api/v1/projects/{project}/services/{service}/vulnerabilities";

const overviewRoute = createRoute({
  method: "get",
  path: "/api/v1/security",
  tags,
  summary: "Known vulnerabilities across every project",
  responses: {
    200: jsonResponse(
      securityOverview,
      "What waits for somebody in each project, its last survey and the next, the survey under way, and the watch's settings.",
    ),
    401: denied,
    403: refused,
  },
});

const settingsRoute = createRoute({
  method: "put",
  path: "/api/v1/security/settings",
  tags,
  summary: "Change when projects are surveyed and what is announced",
  request: { body: { content: { "application/json": { schema: watchSettings } }, required: true } },
  responses: {
    200: jsonResponse(securityOverview, "The overview, with the new settings."),
    400: invalid,
    401: denied,
    403: refused,
  },
});

const watchProjectRoute = createRoute({
  method: "put",
  path: "/api/v1/security/projects/{project}",
  tags,
  summary: "Survey a project every night, or leave it out",
  request: {
    params: securityProjectPath,
    body: { content: { "application/json": { schema: setProjectWatchRequest } }, required: true },
  },
  responses: {
    200: jsonResponse(projectWatch, "The project, as the watch now sees it."),
    400: invalid,
    401: denied,
    403: refused,
    404: noProject,
  },
});

const watchNodeRoute = createRoute({
  method: "put",
  path: "/api/v1/security/nodes/{node}",
  tags,
  summary: "Have the watch look at the services of another server, or stop",
  request: {
    params: nodePath,
    body: { content: { "application/json": { schema: setNodeWatchRequest } }, required: true },
  },
  responses: {
    200: jsonResponse(securityOverview, "The overview, as the watch now sees it."),
    400: invalid,
    401: denied,
    403: refused,
    404: errorResponse("There is no such server."),
  },
});

const allExceptionsRoute = createRoute({
  method: "get",
  path: "/api/v1/security/exceptions",
  tags,
  summary: "Every false positive and accepted risk",
  request: { query: watchExceptionsQuery },
  responses: {
    200: jsonResponse(watchExceptionList, "Newest first: those in force, or all that are kept."),
    400: invalid,
    401: denied,
    403: refused,
  },
});

const projectRoute = createRoute({
  method: "get",
  path: "/api/v1/projects/{project}/security",
  tags,
  summary: "Known vulnerabilities of a project",
  request: { params: projectPath },
  responses: {
    200: jsonResponse(projectWatch, "What waits for somebody, the last survey and when the next starts."),
    400: invalid,
    401: denied,
    403: refused,
    404: noProject,
  },
});

const projectVulnerabilitiesRoute = createRoute({
  method: "get",
  path: "/api/v1/projects/{project}/vulnerabilities",
  tags,
  summary: "Every known vulnerability of a project",
  request: { params: projectPath, query: projectVulnerabilitiesQuery },
  responses: {
    200: jsonResponse(
      projectVulnerabilities,
      "What its services have now, the worst first, those under an exception included. Each service says whether it was ever looked at, and when: one whose state is `never` or `unknown` may have vulnerabilities nobody has seen.",
    ),
    400: invalid,
    401: denied,
    403: refused,
    404: noProject,
  },
});

const startSurveyRoute = createRoute({
  method: "post",
  path: "/api/v1/projects/{project}/security/surveys",
  tags,
  summary: "Survey a project now",
  request: { params: projectPath },
  responses: {
    202: jsonResponse(
      startedWatchSurvey,
      "The survey and its Action: every image scanned and every linked box's packages checked, one after the other, on each server the project has services on. A survey of the project already under way is returned instead of a second one. It waits while the memory of the server it is about to look at is at its limit.",
    ),
    400: invalid,
    401: denied,
    403: refused,
    404: noProject,
  },
});

const surveysRoute = createRoute({
  method: "get",
  path: "/api/v1/projects/{project}/security/surveys",
  tags,
  summary: "Surveys of a project",
  request: { params: projectPath, query: watchSurveysQuery },
  responses: {
    200: jsonResponse(watchSurveyList, "Newest first, missed ones included."),
    400: invalid,
    401: denied,
    403: refused,
    404: noProject,
  },
});

const surveyRoute = createRoute({
  method: "get",
  path: "/api/v1/projects/{project}/security/surveys/{survey}",
  tags,
  summary: "One survey",
  request: { params: watchSurveyPath },
  responses: {
    200: jsonResponse(watchSurvey, "The survey, service by service."),
    400: invalid,
    401: denied,
    403: refused,
    404: errorResponse("No such project, or no such survey kept."),
  },
});

const historyRoute = createRoute({
  method: "get",
  path: `${SERVICE}/history`,
  tags,
  summary: "Results of a service over time",
  request: { params: servicePath, query: watchHistoryQuery },
  responses: {
    200: jsonResponse(
      watchHistory,
      "Newest first: what each scan or check found, how it differs from the one before, and the date of the advisories it was judged against.",
    ),
    400: invalid,
    401: denied,
    404: noService,
  },
});

const diffRoute = createRoute({
  method: "get",
  path: `${SERVICE}/diff`,
  tags,
  summary: "What changed between two results",
  request: { params: servicePath, query: watchDiffQuery },
  responses: {
    200: jsonResponse(
      watchDiff,
      "New, fixed and unchanged vulnerabilities, by advisory, package, installed version and place. By default, between the newest result and the one before.",
    ),
    400: invalid,
    401: denied,
    404: errorResponse("No such service, or no such result kept."),
  },
});

const exceptionsRoute = createRoute({
  method: "get",
  path: `${SERVICE}/exceptions`,
  tags,
  summary: "False positives and accepted risks of a service",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(watchExceptionList, "Newest first, ended ones included while they are kept."),
    400: invalid,
    401: denied,
    404: noService,
  },
});

const createExceptionRoute = createRoute({
  method: "post",
  path: `${SERVICE}/exceptions`,
  tags,
  summary: "Mark a vulnerability as a false positive, or accept its risk",
  request: {
    params: servicePath,
    body: { content: { "application/json": { schema: createWatchExceptionRequest } }, required: true },
  },
  responses: {
    201: jsonResponse(
      watchExceptionList,
      "One exception per vulnerability the service has now that matches. Each ends at its date, at most a year ahead; then the vulnerability counts again.",
    ),
    400: invalid,
    401: denied,
    403: refused,
    404: errorResponse("No such service, or it has no such vulnerability now."),
  },
});

const endExceptionRoute = createRoute({
  method: "delete",
  path: `${SERVICE}/exceptions/{exception}`,
  tags,
  summary: "End an exception now",
  request: { params: watchExceptionPath },
  responses: {
    200: jsonResponse(watchException, "The exception, ended. The vulnerability counts again from now."),
    400: invalid,
    401: denied,
    403: refused,
    404: errorResponse("No such service, or no such exception kept."),
  },
});

/** API tokens are not people, so what one does has no actor to show. */
const actorEmailOf = (principal: ReturnType<typeof requirePrincipal>) =>
  principal.kind === "session" ? principal.user.email : undefined;

const unsubscribes = new WeakMap<AppDeps, () => void>();

export const feature: Feature = {
  boot(deps) {
    settleInterruptedSurveys(deps);
    // Every scan and check is written down, however it was started.
    unsubscribes.set(deps, watchFinishedActions(deps));
  },

  ready(deps) {
    // Tests drive the schedule themselves: nothing starts on a timer there. Nor on a node: its panel has
    // its services looked at, and tells people what changed there.
    if (deps.config.environment === "test" || deps.config.link !== null) {
      return;
    }
    announceMissedSchedules(deps, deps.now());
    startWatchScheduler(deps);
  },

  shutdown(deps) {
    stopWatchScheduler(deps);
    unsubscribes.get(deps)?.();
    unsubscribes.delete(deps);
  },

  register(app, deps) {
    if (deps.config.link !== null) {
      registerWatchEngine(app, deps);
    }

    app.openapi(overviewRoute, async (c) =>
      c.json(await overviewEverywhere(deps, c, readOverview(deps)), 200),
    );

    app.openapi(settingsRoute, async (c) => {
      const saved = saveSettings(deps, c.req.valid("json"), actorEmailOf(requirePrincipal(c)));
      return c.json(await overviewEverywhere(deps, c, saved), 200);
    });

    app.openapi(watchProjectRoute, async (c) => {
      const { project } = c.req.valid("param");
      const { watched } = c.req.valid("json");
      const changed = setWatched(deps, project, watched, actorEmailOf(requirePrincipal(c)));
      return c.json(await projectEverywhere(deps, c, changed), 200);
    });

    app.openapi(watchNodeRoute, async (c) => {
      const { node } = c.req.valid("param");
      const { watched } = c.req.valid("json");
      const changed = setNodeWatched(deps, node, watched, actorEmailOf(requirePrincipal(c)));
      return c.json(await overviewEverywhere(deps, c, changed), 200);
    });

    app.openapi(allExceptionsRoute, async (c) => {
      const items = readAllExceptions(deps, c.req.valid("query").state);
      return c.json(await exceptionsEverywhere(deps, c, { items }), 200);
    });

    app.openapi(projectRoute, async (c) => {
      const own = readProjectWatch(deps, c.req.valid("param").project);
      return c.json(await projectEverywhere(deps, c, own), 200);
    });

    app.openapi(projectVulnerabilitiesRoute, async (c) => {
      const { project } = c.req.valid("param");
      const own = readProjectVulnerabilities(deps, project, c.req.valid("query").severity);
      return c.json(await vulnerabilitiesEverywhere(deps, c, own), 200);
    });

    app.openapi(startSurveyRoute, (c) => {
      const { project } = c.req.valid("param");
      const { survey, action } = enqueueSurvey(deps, project, "manual", {
        actorEmail: actorEmailOf(requirePrincipal(c)),
      });
      return c.json({ survey: toSurvey(survey), action: toActionEntry(action) }, 202);
    });

    app.openapi(surveysRoute, (c) => {
      const { project } = c.req.valid("param");
      const { limit, before } = c.req.valid("query");
      return c.json(readSurveys(deps, project, limit, before), 200);
    });

    app.openapi(surveyRoute, (c) => {
      const { project, survey } = c.req.valid("param");
      return c.json(readSurvey(deps, project, survey), 200);
    });

    app.openapi(historyRoute, (c) => {
      const { project, service } = c.req.valid("param");
      return c.json(
        readHistory(deps, { projectName: project, serviceName: service }, c.req.valid("query")),
        200,
      );
    });

    app.openapi(diffRoute, (c) => {
      const { project, service } = c.req.valid("param");
      return c.json(
        readDiff(deps, { projectName: project, serviceName: service }, c.req.valid("query")),
        200,
      );
    });

    app.openapi(exceptionsRoute, (c) => {
      const { project, service } = c.req.valid("param");
      return c.json(
        { items: readServiceExceptions(deps, { projectName: project, serviceName: service }) },
        200,
      );
    });

    app.openapi(createExceptionRoute, (c) => {
      const { project, service } = c.req.valid("param");
      const items = createExceptions(
        deps,
        { projectName: project, serviceName: service },
        c.req.valid("json"),
        actorEmailOf(requirePrincipal(c)),
      );
      return c.json({ items }, 201);
    });

    app.openapi(endExceptionRoute, (c) => {
      const { project, service, exception } = c.req.valid("param");
      return c.json(
        endExceptionNow(
          deps,
          { projectName: project, serviceName: service },
          exception,
          actorEmailOf(requirePrincipal(c)),
        ),
        200,
      );
    });
  },
};
