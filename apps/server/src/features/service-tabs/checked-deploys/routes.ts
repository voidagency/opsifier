import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { createRoute, z } from "@hono/zod-openapi";
import {
  askedAction,
  checkedDeployDetail,
  checkedDeployFields,
  checkedDeployFilePath,
  checkedDeployPath,
  checkedDeploySettings,
  checkedDeploysDocument,
  dryRunAnswer,
  goTogether,
  revertCheckedDeployRequest,
  servicePath,
  startCheckedDeployRequest,
} from "@opsifier/contract";
import type { Context } from "hono";
import { toActionEntry } from "../../../core/actions";
import { requirePrincipal } from "../../../core/auth";
import type { AppDeps, AppEnv, Feature } from "../../../core/context";
import { badRequest } from "../../../core/errors";
import { linkMade } from "../../../core/link/protocol";
import { errorResponse, jsonBody, jsonResponse, optionalJsonBody } from "../../../core/openapi";
import { requestAccess } from "../../access/guard";
import { madeBy } from "../../images/made";
import { type Check, tryOut } from "../../requests/dry-run";
import { interruptLeftOver } from "./repo";
import {
  type AskedVersion,
  describeCheckedDeploy,
  describeRevert,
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

const startWith = <T extends z.ZodType>(schema: T) =>
  createRoute({
    method: "post",
    path: PATH,
    tags,
    description:
      "Deploys the service and proves it. The pages its tests check are opened, on a computer's screen and on a phone's, with those of its fronts. Its databases are copied right before the new version takes over. The scripts that follow its deployments run, then the same pages are opened again. When a page got worse, a script failed or the version did not start, everything goes back: the databases first, then the version from before, and the Action fails saying why. `tag` asks for another tag of the image the service runs, saved only once the deployment is kept. `image` and `build` ask instead for exactly what one build of this panel made, and nothing else is run if its name was given to another image since. What people write in the databases in the meantime is lost when it is undone: a copy of it stays among the backups. Files in volumes and messages already sent never go back. With `requestKey`, the same request sent again is answered with the same Action. With `dryRun`, nothing is deployed: the answer says what would be.",
    request: { params: servicePath, body: optionalJsonBody(schema) },
    responses: {
      200: jsonResponse(dryRunAnswer, "With `dryRun`: what would be done, and what is in the way."),
      202: jsonResponse(askedAction, "The Action. The checked deployment has the same id."),
      400: errorResponse(
        "The request failed validation, asks for a tag of a service built from its code, or names an image or a build that does not exist.",
      ),
      401: denied,
      403: reachRefused,
      404: missing,
      409: errorResponse("It can't be deployed with a check now. The code says why."),
    },
  });

const startRoute = startWith(startCheckedDeployRequest);
/** Images are the panel's: with the number of a build, it tells its node what that build made. */
const relayedStart = goTogether(checkedDeployFields.extend({ made: linkMade.optional() }));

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
    "Undoes a deployment that was kept, or that nobody saw to its end: its databases go back to what they were right before it, then the version from before runs again. Possible for as long as nothing else was deployed since. `confirm` is the service's exact name, because what people wrote in the databases since then is no longer in them afterwards: a copy of it stays among the backups. With `requestKey`, the same request sent again is answered with the same Action. With `dryRun`, nothing goes back: the answer says what would.",
  request: { params: checkedDeployPath, body: jsonBody(revertCheckedDeployRequest) },
  responses: {
    200: jsonResponse(dryRunAnswer, "With `dryRun`: what would be done, and what is in the way."),
    202: jsonResponse(askedAction, "The Action going back."),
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

type Relayed = z.output<typeof relayedStart>;

/** The number of a build means something to the panel alone, which tells a node what that build made. */
function askedOf(
  deps: AppDeps,
  { projectName }: { projectName: string },
  { tag, force, image, build, made }: Relayed,
): AskedVersion {
  if (image === undefined || build === undefined) {
    return { tag, force };
  }
  if (deps.config.link === null) {
    return { force, made: () => madeBy(deps, projectName, { image, build }) };
  }
  if (made === undefined) {
    throw badRequest("validation_failed", "Some fields need attention.", {
      build: "Only the panel knows its builds",
    });
  }
  return { force, made: () => made };
}

export const feature: Feature = {
  boot: (deps) => interruptLeftOver(deps.db, new Date(deps.now())),

  register(app, deps) {
    app.openapi(listRoute, async (c) =>
      c.json(await readCheckedDeploys(deps, targetOf(c.req.valid("param"))), 200),
    );

    app.openapi(deps.config.link === null ? startRoute : startWith(relayedStart), async (c) => {
      const target = targetOf(c.req.valid("param"));
      const request: Relayed = c.req.valid("json") ?? {};
      const asked = askedOf(deps, target, request);
      const requester = requesterOf(deps, c);
      if (request.dryRun === true) {
        const steps = (check: Check) => describeCheckedDeploy(deps, target, asked, requester, check);
        return c.json(await tryOut(steps), 200);
      }
      return c.json(toActionEntry(await startCheckedDeploy(deps, target, asked, requester)), 202);
    });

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
      const target = targetOf(params);
      const { confirm, dryRun } = c.req.valid("json");
      const asked = { id: params.id, confirm };
      const requester = requesterOf(deps, c);
      if (dryRun === true) {
        const steps = (check: Check) => describeRevert(deps, target, asked, requester, check);
        return c.json(await tryOut(steps), 200);
      }
      return c.json(toActionEntry(await revertCheckedDeploy(deps, target, asked, requester)), 202);
    });
  },
};
