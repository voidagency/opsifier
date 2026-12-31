import { createRoute } from "@hono/zod-openapi";
import {
  pipelineProjectList,
  pipelineProjectsQuery,
  pipelineServicePath,
  pipelineSettings,
  projectPath,
  projectPipeline,
  savePipelineRequest,
  saveProjectPipelineRequest,
  saveServiceEnvironmentRequest,
} from "@opsifier/contract";
import type { AppDeps, Feature } from "../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { requestAccess } from "../access/guard";
import { holdProduction } from "./barrier";
import { registerPipelineEngine } from "./link";
import { followPipelines } from "./requests";
import {
  findProjects,
  readEverywhere,
  readHere,
  readSettings,
  saveEnvironment,
  saveProject,
  saveSettings,
} from "./service";

const tags = ["Delivery pipelines"];
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const refused = errorResponse("Only an administrator can do this, signed in: no key can.");
const noProject = errorResponse("No such project.");
const noService = errorResponse("No such service.");

const PROJECT = "/api/v1/projects/{project}/pipeline";

const readRoute = createRoute({
  method: "get",
  path: "/api/v1/pipeline",
  tags,
  summary: "Whether delivery pipelines may act on this panel",
  description:
    "The switch of the whole panel, which starts off, the hours at which nothing is put in place, and the projects in reach where something was declared.",
  responses: { 200: jsonResponse(pipelineSettings, "The settings as they are now."), 401: denied },
});

const saveRoute = createRoute({
  method: "put",
  path: "/api/v1/pipeline",
  tags,
  summary: "Let delivery pipelines act on this panel, or stop them all",
  description:
    "What is sent changes, and the rest stays. Off, every pipeline is refused what it asks for, in every project. What runs already goes to its end, and what waits for its turn is refused when it comes.",
  request: { body: jsonBody(savePipelineRequest) },
  responses: {
    200: jsonResponse(pipelineSettings, "The settings as they are now."),
    400: invalid,
    401: denied,
    403: refused,
  },
});

const listRoute = createRoute({
  method: "get",
  path: "/api/v1/pipeline/projects",
  tags,
  summary: "The projects a delivery pipeline can work in",
  description:
    "All those in reach, by name, whether or not somebody declared anything in them. A program that only knows a repository, or what an issue tracker calls the project, finds it here, with the images it can ask for.",
  request: { query: pipelineProjectsQuery },
  responses: {
    200: jsonResponse(pipelineProjectList, "The projects, or none when nothing in reach answers to that."),
    400: invalid,
    401: denied,
  },
});

const readProjectRoute = createRoute({
  method: "get",
  path: PROJECT,
  tags,
  summary: "What a delivery pipeline may do in a project",
  description:
    "Whether it may act there, why the panel stopped it when it did, what each service is for, and all that would keep it from deploying each of them now.",
  request: { params: projectPath },
  responses: {
    200: jsonResponse(projectPipeline, "The project, with the services of every server."),
    400: invalid,
    401: denied,
    404: noProject,
  },
});

const saveProjectRoute = createRoute({
  method: "put",
  path: PROJECT,
  tags,
  summary: "Let delivery pipelines act in a project, or stop them there",
  description:
    "Turned on, it also says that somebody looked at what had stopped them: a version of theirs that was taken back stops them by itself, though they were turned off meanwhile.",
  request: { params: projectPath, body: jsonBody(saveProjectPipelineRequest) },
  responses: {
    200: jsonResponse(projectPipeline, "The project as it is now."),
    400: invalid,
    401: denied,
    403: refused,
    404: noProject,
  },
});

const environmentRoute = createRoute({
  method: "put",
  path: `${PROJECT}/services/{service}`,
  tags,
  summary: "Say what a service is for",
  description:
    "`staging`: a delivery pipeline may deploy it, once it may act in the project. `production`: no program changes it, whatever its key, nor does the command line, a push to its repository deploys nothing, and people work on it from the panel's pages. Null, as every service starts: no pipeline touches it, and nothing else changes for as long as the project has nothing in production. Once it has, programs change what is in staging there and nothing else, nor the project as a whole. It follows the service to another name, project or server, and never goes to a copy of it.",
  request: { params: pipelineServicePath, body: jsonBody(saveServiceEnvironmentRequest) },
  responses: {
    200: jsonResponse(projectPipeline, "The project as it is now."),
    400: invalid,
    401: denied,
    403: refused,
    404: noService,
  },
});

const following = new WeakMap<AppDeps, () => void>();

export const feature: Feature = {
  boot(deps) {
    holdProduction(deps);
  },

  ready(deps) {
    if (deps.config.link === null && deps.config.demo === null) {
      following.set(deps, followPipelines(deps));
    }
  },

  shutdown(deps) {
    following.get(deps)?.();
    following.delete(deps);
  },

  register(app, deps) {
    if (deps.config.link !== null) {
      registerPipelineEngine(app, deps);
      app.openapi(readProjectRoute, async (c) =>
        c.json(await readHere(deps, c.req.valid("param").project), 200),
      );
      return;
    }

    app.openapi(readRoute, (c) => c.json(readSettings(deps, requestAccess(deps, c)), 200));

    app.openapi(saveRoute, (c) =>
      c.json(saveSettings(deps, requestAccess(deps, c), c.req.valid("json")), 200),
    );

    app.openapi(listRoute, (c) =>
      c.json(findProjects(deps, requestAccess(deps, c), c.req.valid("query")), 200),
    );

    app.openapi(readProjectRoute, async (c) =>
      c.json(await readEverywhere(deps, c, c.req.valid("param").project), 200),
    );

    app.openapi(saveProjectRoute, async (c) => {
      const { project } = c.req.valid("param");
      saveProject(deps, requestAccess(deps, c), project, c.req.valid("json").on);
      return c.json(await readEverywhere(deps, c, project), 200);
    });

    app.openapi(environmentRoute, async (c) => {
      const { project, service } = c.req.valid("param");
      saveEnvironment(
        deps,
        requestAccess(deps, c),
        { projectName: project, serviceName: service },
        c.req.valid("json").environment,
      );
      return c.json(await readEverywhere(deps, c, project), 200);
    });
  },
};
