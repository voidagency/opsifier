import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { createRoute, z } from "@hono/zod-openapi";
import {
  actionEntry,
  servicePath,
  serviceTests,
  siteTestSettings,
  startTestRunRequest,
  testRunDetail,
  testRunFilePath,
  testRunPath,
  uploadedSuite,
  workspaceSuites,
} from "@opsifier/contract";
import type { Context } from "hono";
import { toActionEntry } from "../../../core/actions";
import { requirePrincipal } from "../../../core/auth";
import type { AppDeps, AppEnv, Feature } from "../../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../../core/openapi";
import { requestAccess } from "../../access/guard";
import type { Upload } from "../../data-import/receive";
import {
  announceFailure,
  announceFailureElsewhere,
  checkAfterDeployment,
  listSuites,
  type Requester,
  readRunFile,
  readTestRun,
  readTests,
  saveTestSettings,
  startTestRun,
  sweepTestFiles,
  uploadSuite,
} from "./service";

const PATH = "/api/v1/projects/{project}/services/{service}/tests";
const tags = ["Service tests"];
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const missing = errorResponse("No such service.");
const missingRun = errorResponse("No such service, or no such run kept.");
const reachRefused = errorResponse(
  "The service runs with access to the server, and running programs beside it takes an administrator.",
);

const binary = z.string().openapi({ type: "string", format: "binary" });

const getRoute = createRoute({
  method: "get",
  path: PATH,
  tags,
  description:
    "What can be tested on this service, the pages its checks open, and the runs that are kept, the newest in full.",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(serviceTests, "The service's tests."),
    400: invalid,
    401: denied,
    404: missing,
  },
});

const settingsRoute = createRoute({
  method: "put",
  path: `${PATH}/settings`,
  tags,
  description:
    "Sets the pages a check opens, whether each deployment that succeeds is followed by one, and the folder of a box's own suite.",
  request: { params: servicePath, body: jsonBody(siteTestSettings) },
  responses: {
    200: jsonResponse(siteTestSettings, "The settings as they are now."),
    400: errorResponse("The request failed validation, or names a folder on a service without a workspace."),
    401: denied,
    404: missing,
  },
});

const suitesRoute = createRoute({
  method: "get",
  path: `${PATH}/suites`,
  tags,
  description: "The folders of a running box's workspace that hold a Playwright configuration.",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(workspaceSuites, "The suites, those closest to the top of the workspace first."),
    400: invalid,
    401: denied,
    403: reachRefused,
    404: errorResponse("No such box."),
    409: errorResponse("The box is not running."),
  },
});

const uploadRoute = createRoute({
  method: "post",
  path: `${PATH}/uploads`,
  tags,
  description:
    "Receives a Playwright suite for one run, to be named in it. The request body is the suite's folder itself, as a tar file compressed with gzip, without its packages. It waits half an hour for its run, and goes with it.",
  request: {
    params: servicePath,
    body: { required: true, content: { "application/octet-stream": { schema: binary } } },
  },
  responses: {
    201: jsonResponse(uploadedSuite, "The suite, until its run."),
    400: errorResponse("The request failed validation, or its body is not a compressed tar file."),
    401: denied,
    403: reachRefused,
    404: missing,
    409: errorResponse("No suite can run beside this service, or the server has no room for it."),
    413: errorResponse("The suite is larger than the panel accepts."),
  },
});

const runRoute = createRoute({
  method: "post",
  path: `${PATH}/runs`,
  tags,
  description:
    "Tests the service in a container of its own, with Chromium and Playwright. `pages` opens pages of its site on a computer's screen and on a phone's, and reports what is wrong with them. `suite` runs the project's own Playwright tests: those of a box's workspace, or those sent for this run. Three checks are ready to use, and say a point at a time what holds: `first-visit` looks at what a site keeps and sends before its visitor has chosen, once they refused, and once they accepted; `sign-in` at what opens with a password alone, with a wrong code and with the right one, for an account given for this run and never kept; `content-policy` at what the site's content policy refuses, or what another one would. The Action fails when a test does, and the run is kept either way. The first run on a server, and the first with another version of Playwright, prepares the browser.",
  request: { params: servicePath, body: jsonBody(startTestRunRequest) },
  responses: {
    202: jsonResponse(actionEntry, "The Action running the tests. The run it leaves has the same id."),
    400: errorResponse("The request failed validation, or names no suite for an app."),
    401: denied,
    403: reachRefused,
    404: errorResponse("No such service, or the suite that was sent is no longer there."),
    409: errorResponse("The service is not deployed, has no domain, or is a kind that no suite runs beside."),
  },
});

const getRunRoute = createRoute({
  method: "get",
  path: `${PATH}/runs/{run}`,
  tags,
  request: { params: testRunPath },
  responses: {
    200: jsonResponse(testRunDetail, "One kept run, with each of its tests."),
    400: invalid,
    401: denied,
    404: missingRun,
  },
});

const fileRoute = createRoute({
  method: "get",
  path: `${PATH}/runs/{run}/files/{file}`,
  tags,
  description:
    "A picture of a run, or its report: `report.tar.gz`, the HTML report of Playwright, to be opened on a computer. The panel never shows that report as a page, because it holds whatever the tested site and its tests put in it.",
  request: { params: testRunFilePath },
  responses: {
    200: {
      description: "The file.",
      content: Object.fromEntries(
        ["image/jpeg", "image/png", "image/webp", "application/gzip"].map((type) => [
          type,
          { schema: binary },
        ]),
      ),
    },
    400: invalid,
    401: denied,
    404: missingRun,
  },
});

/** API tokens are not people, so an Action started by one has no actor to show. */
const actorEmailOf = (principal: ReturnType<typeof requirePrincipal>) =>
  principal.kind === "session" ? principal.user.email : undefined;

const requesterOf = (deps: AppDeps, c: Context<AppEnv>): Requester => ({
  access: requestAccess(deps, c),
  actorEmail: actorEmailOf(requirePrincipal(c)),
});

const targetOf = ({ project, service }: { project: string; service: string }) => ({
  projectName: project,
  serviceName: service,
});

const uploadOf = (c: Context<AppEnv>): Upload => {
  const length = c.req.header("content-length");
  return { body: c.req.raw.body, declaredBytes: length === undefined ? undefined : Number(length) };
};

/** Actions that take services away, and with them the runs whose files are still here. */
const REMOVALS: ReadonlySet<string> = new Set(["service.destroy", "project.destroy"]);

const unsubscribers = new WeakMap<AppDeps, Array<() => void>>();

export const feature: Feature = {
  // A suite can be larger than the API's general limit, and is counted as it comes in.
  readsOwnBody: (path) => /\/tests\/uploads$/.test(path),

  async boot(deps) {
    await sweepTestFiles(deps);
    unsubscribers.set(deps, [
      deps.actions.onFinished((action) => {
        announceFailure(deps, action);
        checkAfterDeployment(deps, action);
        if (REMOVALS.has(action.type)) {
          void sweepTestFiles(deps);
        }
      }),
      deps.actions.onEndedElsewhere((action) => announceFailureElsewhere(deps, action)),
    ]);
  },

  shutdown(deps) {
    for (const unsubscribe of unsubscribers.get(deps) ?? []) {
      unsubscribe();
    }
    unsubscribers.delete(deps);
  },

  register(app, deps) {
    app.openapi(getRoute, async (c) =>
      c.json(await readTests(deps, targetOf(c.req.valid("param")), requestAccess(deps, c)), 200),
    );

    app.openapi(settingsRoute, (c) =>
      c.json(
        saveTestSettings(
          deps,
          targetOf(c.req.valid("param")),
          c.req.valid("json"),
          actorEmailOf(requirePrincipal(c)),
        ),
        200,
      ),
    );

    app.openapi(suitesRoute, async (c) =>
      c.json(await listSuites(deps, targetOf(c.req.valid("param")), requestAccess(deps, c)), 200),
    );

    app.openapi(uploadRoute, async (c) =>
      c.json(await uploadSuite(deps, targetOf(c.req.valid("param")), uploadOf(c), requesterOf(deps, c)), 201),
    );

    app.openapi(runRoute, async (c) =>
      c.json(
        toActionEntry(
          await startTestRun(deps, targetOf(c.req.valid("param")), c.req.valid("json"), requesterOf(deps, c)),
        ),
        202,
      ),
    );

    app.openapi(getRunRoute, (c) => {
      const params = c.req.valid("param");
      return c.json(readTestRun(deps, targetOf(params), params.run), 200);
    });

    app.openapi(fileRoute, async (c) => {
      const params = c.req.valid("param");
      const { path, sizeBytes, type } = await readRunFile(deps, targetOf(params), params.run, params.file);
      const isPicture = type.startsWith("image/");
      const body = Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>;
      return c.body(body, 200, {
        "Content-Type": type,
        "Content-Length": String(sizeBytes),
        "Content-Disposition": `${isPicture ? "inline" : "attachment"}; filename="${params.service}-${params.file}"`,
      });
    });
  },
};
