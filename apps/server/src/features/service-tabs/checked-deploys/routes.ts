import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { createRoute, z } from "@hono/zod-openapi";
import {
  actionEntry,
  checkedDeployDetail,
  checkedDeployFilePath,
  checkedDeployPath,
  checkedDeploySettings,
  checkedDeploysDocument,
  revertCheckedDeployRequest,
  servicePath,
  startCheckedDeployRequest,
} from "@opsifier/contract";
import type { Context } from "hono";
import { toActionEntry } from "../../../core/actions";
import { requirePrincipal } from "../../../core/auth";
import type { AppDeps, AppEnv, Feature } from "../../../core/context";
import { errorResponse, jsonBody, jsonResponse, optionalJsonBody } from "../../../core/openapi";
import { requestAccess } from "../../access/guard";
import { interruptLeftOver } from "./repo";
import {
  type Requester,
  readCheckedDeploy,
  readCheckedDeploys,
  readCheckedFile,
  revertCheckedDeploy,
  saveCheckedSettings,
  startCheckedDeploy,
} from "./service";

const PATH = "/api/v1/projects/{project}/services/{service}/checked-deploys";
const tags = ["Checked deployments"];
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const missing = errorResponse("No such service.");
const missingDeploy = errorResponse("No such service, or no such deployment kept.");
const reachRefused = errorResponse(
  "The service, or one of the databases it would put back, reaches the server, and that takes an administrator.",
);

const binary = z.string().openapi({ type: "string", format: "binary" });

const listRoute = createRoute({
  method: "get",
  path: PATH,
  tags,
  description:
    "Whether the service can be deployed with a check, what such a deployment looks at and looks after, and the newest ones.",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(checkedDeploysDocument, "The service's checked deployments, newest first."),
    400: invalid,
    401: denied,
    404: missing,
  },
});

const startRoute = createRoute({
  method: "post",
  path: PATH,
  tags,
  description:
    "Deploys the service and proves it. The pages its tests check are opened, on a computer's screen and on a phone's, with those of its fronts. Its databases are copied right before the new version takes over. The scripts that follow its deployments run, then the same pages are opened again. When a page got worse, a script failed or the version did not start, everything goes back: the databases first, then the version from before, and the Action fails saying why. `tag` asks for another tag of the image the service runs, saved only once the deployment is kept. What people write in the databases in the meantime is lost when it is undone: a copy of it stays among the backups. Files in volumes and messages already sent never go back.",
  request: { params: servicePath, body: optionalJsonBody(startCheckedDeployRequest) },
  responses: {
    202: jsonResponse(actionEntry, "The Action. The checked deployment has the same id."),
    400: errorResponse("The request failed validation, or asks for a tag of a service built from its code."),
    401: denied,
    403: reachRefused,
    404: missing,
    409: errorResponse("It can't be deployed with a check now. The code says why."),
  },
});

const settingsRoute = createRoute({
  method: "put",
  path: `${PATH}/settings`,
  tags,
  description:
    "Sets what a checked deployment looks after: the databases it copies and puts back, null for those the service is seen to use, and the other services whose pages have to hold.",
  request: { params: servicePath, body: jsonBody(checkedDeploySettings) },
  responses: {
    200: jsonResponse(checkedDeploySettings, "The settings as they are now."),
    400: errorResponse("The request failed validation, or names a service this project does not have."),
    401: denied,
    404: missing,
    409: errorResponse("This kind of service can't be deployed with a check."),
  },
});

const getRoute = createRoute({
  method: "get",
  path: `${PATH}/{id}`,
  tags,
  request: { params: checkedDeployPath },
  responses: {
    200: jsonResponse(checkedDeployDetail, "One checked deployment, with each page before and after."),
    400: invalid,
    401: denied,
    404: missingDeploy,
  },
});

const fileRoute = createRoute({
  method: "get",
  path: `${PATH}/{id}/files/{file}`,
  tags,
  description: "The picture of a page, before or after.",
  request: { params: checkedDeployFilePath },
  responses: {
    200: {
      description: "The picture.",
      content: Object.fromEntries(
        ["image/jpeg", "image/png", "image/webp"].map((type) => [type, { schema: binary }]),
      ),
    },
    400: invalid,
    401: denied,
    404: missingDeploy,
  },
});

const revertRoute = createRoute({
  method: "post",
  path: `${PATH}/{id}/revert`,
  tags,
  description:
    "Undoes a deployment that was kept, or that nobody saw to its end: its databases go back to what they were right before it, then the version from before runs again. Possible for as long as nothing else was deployed since. `confirm` is the service's exact name, because what people wrote in the databases since then is no longer in them afterwards: a copy of it stays among the backups.",
  request: { params: checkedDeployPath, body: jsonBody(revertCheckedDeployRequest) },
  responses: {
    202: jsonResponse(actionEntry, "The Action going back."),
    400: invalid,
    401: denied,
    403: reachRefused,
    404: missingDeploy,
    409: errorResponse("The name does not match, or this deployment can no longer be undone."),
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

export const feature: Feature = {
  boot: (deps) => interruptLeftOver(deps.db, new Date(deps.now())),

  register(app, deps) {
    app.openapi(listRoute, async (c) =>
      c.json(await readCheckedDeploys(deps, targetOf(c.req.valid("param"))), 200),
    );

    app.openapi(startRoute, async (c) =>
      c.json(
        toActionEntry(
          await startCheckedDeploy(
            deps,
            targetOf(c.req.valid("param")),
            c.req.valid("json") ?? {},
            requesterOf(deps, c),
          ),
        ),
        202,
      ),
    );

    app.openapi(settingsRoute, (c) =>
      c.json(
        saveCheckedSettings(
          deps,
          targetOf(c.req.valid("param")),
          c.req.valid("json"),
          actorEmailOf(requirePrincipal(c)),
        ),
        200,
      ),
    );

    app.openapi(getRoute, async (c) => {
      const params = c.req.valid("param");
      return c.json(await readCheckedDeploy(deps, targetOf(params), params.id), 200);
    });

    app.openapi(fileRoute, async (c) => {
      const params = c.req.valid("param");
      const { path, sizeBytes, type } = await readCheckedFile(deps, targetOf(params), params.id, params.file);
      const body = Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>;
      return c.body(body, 200, {
        "Content-Type": type,
        "Content-Length": String(sizeBytes),
        "Content-Disposition": `inline; filename="${params.service}-${params.file}"`,
      });
    });

    app.openapi(revertRoute, async (c) => {
      const params = c.req.valid("param");
      return c.json(
        toActionEntry(
          await revertCheckedDeploy(
            deps,
            targetOf(params),
            params.id,
            c.req.valid("json").confirm,
            requesterOf(deps, c),
          ),
        ),
        202,
      );
    });
  },
};
