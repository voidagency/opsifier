import { createRoute, z } from "@hono/zod-openapi";
import {
  actionEntry,
  askedImageBuild,
  createImageDestinationRequest,
  createImageRequest,
  deleteImageRequest,
  dryRunAnswer,
  giveImageTagRequest,
  imageArguments,
  imageBuild,
  imageBuilderList,
  imageBuilderPath,
  imageBuildPage,
  imageBuildPath,
  imageDestination,
  imageDestinationList,
  imageDestinationPath,
  imageEntry,
  imageList,
  imageLook,
  imagePath,
  imagePreview,
  imageRefs,
  imageSecretPath,
  imageSettings,
  imageSignalAnswer,
  imageSignalPath,
  imageTagList,
  issuedImageSignal,
  listImageBuildsQuery,
  listImageTagsQuery,
  previewImageRequest,
  projectPath,
  saveImageBuilderRequest,
  saveImageSecretRequest,
  startImageBuildRequest,
  updateImageDestinationRequest,
  updateImageRequest,
} from "@opsifier/contract";
import type { Context } from "hono";
import { toActionEntry } from "../../core/actions";
import { requestScheme, requirePrincipal } from "../../core/auth";
import type { AppDeps, AppEnv, Feature } from "../../core/context";
import { notFound } from "../../core/errors";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { isPermitted, requestAccess, requireProjectLevel } from "../access/guard";
import { visibleProjects } from "../access/rules";
import { endWork } from "../nodes/work";
import { assertBuildsCommit, assertTakesWhatIsSet, isPipeline } from "../pipeline/barrier";
import { tryOut } from "../requests/dry-run";
import { readDelivery } from "../service-tabs/deployments/delivery";
import { allowBuilder, describeBuilders, dismissBuilder, dropStrayBuilder, settleBuilders } from "./builders";
import { describeBuild, giveTag, requireBuild, retryBuild, startBuild } from "./builds";
import {
  changeDestination,
  checkDestination,
  createDestination,
  describeDestinations,
  removeDestination,
} from "./destinations";
import { IMAGE_LINK_PREFIX, registerImageEngine } from "./link";
import { previewImage, readImageRefs } from "./look";
import { queueOf } from "./queue";
import {
  findBuildById,
  findImageBySignal,
  listBuilds,
  listDestinations,
  listImages,
  listOpenBuilds,
  listTags,
} from "./repo";
import {
  createImage,
  deleteKey,
  deleteSecret,
  describeSettings,
  generateKey,
  removeImage,
  requireImage,
  revealArguments,
  saveSecret,
  updateImage,
} from "./settings";
import { hear, issueSignal, removeSignal } from "./signal";
import { installImageSimulation } from "./simulated";
import { nowOf, toBuild, toEntry, toTag, toTroubles } from "./view";
import { watchOf } from "./watch";

const PROJECT = "/api/v1/projects/{project}/images";
const IMAGE = `${PROJECT}/{image}`;
const DESTINATIONS = "/api/v1/image-destinations";
const BUILDERS = "/api/v1/image-builders";
/** Where Git hosts say that something was pushed. */
const SIGNALS = imageSignalPath("");
const tags = ["Images"];

/** The address the panel was reached at, which is the one a Git host is given. */
const originOf = (c: Context<AppEnv>, deps: AppDeps): string =>
  `${requestScheme(c, deps.config)}://${c.req.header("host") ?? new URL(c.req.url).host}`;

const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const forbidden = errorResponse("Only an administrator can do this.");
const missing = errorResponse("No such project or image.");
const reads = { 400: invalid, 401: denied, 404: missing };
const changes = { ...reads, 403: forbidden };

// Images.

const listRoute = createRoute({
  method: "get",
  path: "/api/v1/images",
  tags,
  description: "Every image of the projects the caller reaches, and the builds that run or wait.",
  responses: { 200: jsonResponse(imageList, "The images and the queue."), 401: denied },
});

const createImageRoute = createRoute({
  method: "post",
  path: PROJECT,
  tags,
  description:
    "Describes an image to build from a repository. Nothing is built until a branch or a tag its rules take moves, or somebody asks.",
  request: { params: projectPath, body: jsonBody(createImageRequest) },
  responses: {
    201: jsonResponse(imageSettings, "The new image."),
    ...changes,
    409: errorResponse("The project has an image with this name, or as many images as it can."),
  },
});

const previewRoute = createRoute({
  method: "post",
  path: `${PROJECT}/preview`,
  tags,
  description:
    "Reads a repository and says what rules would build from it, with which recipe and under which names. Saves nothing.",
  request: { params: projectPath, body: jsonBody(previewImageRequest) },
  responses: {
    200: jsonResponse(imagePreview, "What the rules would do."),
    ...changes,
    409: errorResponse("The repository could not be read."),
  },
});

const getRoute = createRoute({
  method: "get",
  path: IMAGE,
  tags,
  request: { params: imagePath },
  responses: { 200: jsonResponse(imageEntry, "The image and its last build."), ...reads },
});

const settingsRoute = createRoute({
  method: "get",
  path: `${IMAGE}/settings`,
  tags,
  description: "How the image is built. Build arguments and secrets are given by name only.",
  request: { params: imagePath },
  responses: { 200: jsonResponse(imageSettings, "The settings."), ...reads },
});

const updateRoute = createRoute({
  method: "put",
  path: IMAGE,
  tags,
  description:
    "Replaces the settings. Builds that wait follow the new ones. Arguments that are left out stay as they are.",
  request: { params: imagePath, body: jsonBody(updateImageRequest) },
  responses: { 200: jsonResponse(imageSettings, "The settings."), ...changes },
});

const removeRoute = createRoute({
  method: "delete",
  path: IMAGE,
  tags,
  description: "Forgets the image, its builds and its settings. The registries keep what they were sent.",
  request: { params: imagePath, body: jsonBody(deleteImageRequest) },
  responses: {
    204: { description: "Forgotten." },
    ...changes,
    409: errorResponse("The name does not match, or the image is being built."),
  },
});

const revealRoute = createRoute({
  method: "post",
  path: `${IMAGE}/arguments/reveal`,
  tags,
  description: "Returns the build arguments and records who asked for them in the activity log.",
  request: { params: imagePath },
  responses: { 200: jsonResponse(imageArguments, "The arguments as text."), ...changes },
});

const saveSecretRoute = createRoute({
  method: "put",
  path: `${IMAGE}/secrets/{name}`,
  tags,
  description:
    "Sets a build secret, which can be replaced and never read back, or changes which builds are given it.",
  request: { params: imageSecretPath, body: jsonBody(saveImageSecretRequest) },
  responses: {
    200: jsonResponse(imageSettings, "The settings."),
    ...changes,
    409: errorResponse("The image holds as many build secrets as it can."),
  },
});

const deleteSecretRoute = createRoute({
  method: "delete",
  path: `${IMAGE}/secrets/{name}`,
  tags,
  request: { params: imageSecretPath },
  responses: { 200: jsonResponse(imageSettings, "The settings."), ...changes },
});

const generateKeyRoute = createRoute({
  method: "post",
  path: `${IMAGE}/ssh-key`,
  tags,
  description:
    "Makes a deploy key for a repository reached over SSH, in place of the one before. Only its public half is ever shown.",
  request: { params: imagePath },
  responses: { 200: jsonResponse(imageSettings, "The settings."), ...changes },
});

const deleteKeyRoute = createRoute({
  method: "delete",
  path: `${IMAGE}/ssh-key`,
  tags,
  request: { params: imagePath },
  responses: { 200: jsonResponse(imageSettings, "The settings."), ...changes },
});

const refsRoute = createRoute({
  method: "get",
  path: `${IMAGE}/refs`,
  tags,
  description: "The branches and tags of the repository, read there and then.",
  request: { params: imagePath },
  responses: {
    200: jsonResponse(imageRefs, "Branches, then tags with the highest numbers first."),
    ...reads,
    409: errorResponse("The repository could not be read."),
  },
});

// Builds.

const lookRoute = createRoute({
  method: "post",
  path: `${IMAGE}/look`,
  tags,
  description:
    "Reads the repository now instead of at the next regular look, and puts in line what the rules take of what is new there.",
  request: { params: imagePath },
  responses: {
    200: jsonResponse(imageLook, "What was new."),
    ...reads,
    403: errorResponse("Only an operator of the project can do this."),
    409: errorResponse("The image doesn't follow its repository, or it could not be read."),
  },
});

const issueSignalRoute = createRoute({
  method: "post",
  path: `${IMAGE}/signal`,
  tags,
  description:
    "Makes the address a Git host calls when something is pushed, or gives it another secret. The panel puts it on GitHub itself when its account may, and otherwise shows the secret once, here. Without a signal, what is pushed is found at the next regular look.",
  request: { params: imagePath },
  responses: {
    200: jsonResponse(issuedImageSignal, "The signal, and its secret when it is to be put there by hand."),
    ...changes,
    409: errorResponse("The repository of the image has just changed."),
  },
});

const removeSignalRoute = createRoute({
  method: "delete",
  path: `${IMAGE}/signal`,
  tags,
  description: "Removes the signal, from GitHub as well when the panel put it there.",
  request: { params: imagePath },
  responses: { 200: jsonResponse(imageSettings, "The image without its signal."), ...changes },
});

const hearRoute = createRoute({
  method: "post",
  path: `${SIGNALS}{id}`,
  tags,
  security: [],
  description:
    "Something was pushed to the repository of an image. Signed with the signal's secret, by HMAC-SHA256 of the body, in `X-Hub-Signature-256` or `X-Hub-Signature`. The panel then reads the repository: nothing else in the message has any effect.",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    202: jsonResponse(imageSignalAnswer, "Heard."),
    401: errorResponse("It is not signed with the signal's secret."),
    404: errorResponse("No such signal."),
    409: errorResponse("The repository of the image changed since the signal was made."),
    413: errorResponse("The message is too large."),
  },
});

const buildsRoute = createRoute({
  method: "get",
  path: `${IMAGE}/builds`,
  tags,
  request: { params: imagePath, query: listImageBuildsQuery },
  responses: { 200: jsonResponse(imageBuildPage, "The builds, the newest first."), ...reads },
});

const buildRoute = createRoute({
  method: "get",
  path: `${IMAGE}/builds/{number}`,
  tags,
  request: { params: imageBuildPath },
  responses: { 200: jsonResponse(imageBuild, "The build. Its log is that of its Action."), ...reads },
});

const startRoute = createRoute({
  method: "post",
  path: `${IMAGE}/builds`,
  tags,
  description:
    "Asks for a branch, a tag or a commit to be built. It waits for its turn on the server that builds. Choosing names takes a maintainer of the project. A commit without a chosen name has to be where a branch or a tag that the rules take is, or was when the panel looked, and is named after itself and its build. With `requestKey`, the same request sent again is answered with the same build. With `dryRun`, nothing is built: the answer says what would be.",
  request: { params: imagePath, body: jsonBody(startImageBuildRequest) },
  responses: {
    200: jsonResponse(dryRunAnswer, "With `dryRun`: what would be done, and what is in the way."),
    202: jsonResponse(askedImageBuild, "The build, in line."),
    ...reads,
    403: errorResponse("Only an administrator or a maintainer of the project chooses names."),
    409: errorResponse(
      "The repository could not be read, no server builds images, no branch nor tag that is followed leads to the commit, or the key belongs to another request.",
    ),
  },
});

const cancelRoute = createRoute({
  method: "post",
  path: `${IMAGE}/builds/{number}/cancel`,
  tags,
  request: { params: imageBuildPath },
  responses: {
    200: jsonResponse(imageBuild, "The build. One that was running is still stopping."),
    ...reads,
    409: errorResponse("It has finished, or its image is already sent."),
  },
});

const retryRoute = createRoute({
  method: "post",
  path: `${IMAGE}/builds/{number}/retry`,
  tags,
  description:
    "Builds the same commit again, with the settings of now. Takes a maintainer when somebody chose its names.",
  request: { params: imageBuildPath },
  responses: {
    202: jsonResponse(imageBuild, "The new build, in line."),
    ...reads,
    409: errorResponse("It has not finished, or it gave a version, which is never given twice."),
  },
});

const tagsRoute = createRoute({
  method: "get",
  path: `${IMAGE}/tags`,
  tags,
  description: "The names this panel gave to the image, and the build each leads to.",
  request: { params: imagePath, query: listImageTagsQuery },
  responses: { 200: jsonResponse(imageTagList, "The names, the last given first."), ...reads },
});

const giveTagRoute = createRoute({
  method: "post",
  path: `${IMAGE}/tags`,
  tags,
  description:
    "Gives the image of a build one more name in every registry that has it, without building anything.",
  request: { params: imagePath, body: jsonBody(giveImageTagRequest) },
  responses: {
    202: jsonResponse(actionEntry, "The Action that is doing the work."),
    ...reads,
    403: errorResponse("Only an administrator or a maintainer of the project can do this."),
    409: errorResponse("This name is a version that exists already, or the build made no image."),
  },
});

// The registries.

const missingRegistry = errorResponse("No such registry.");

const destinationsRoute = createRoute({
  method: "get",
  path: DESTINATIONS,
  tags,
  description: "The registries images are sent to, without their passwords.",
  responses: { 200: jsonResponse(imageDestinationList, "The registries."), 401: denied, 403: forbidden },
});

const createDestinationRoute = createRoute({
  method: "post",
  path: DESTINATIONS,
  tags,
  description: "Adds a registry, once the panel has signed in there with this account.",
  request: { body: jsonBody(createImageDestinationRequest) },
  responses: {
    201: jsonResponse(imageDestination, "The registry."),
    400: errorResponse("The request failed validation, or the registry refused the account."),
    401: denied,
    403: forbidden,
    409: errorResponse("Another registry has this name."),
  },
});

const changeDestinationRoute = createRoute({
  method: "put",
  path: `${DESTINATIONS}/{id}`,
  tags,
  description: "Changes a registry. A password that is left out stays, unless the address changes.",
  request: { params: imageDestinationPath, body: jsonBody(updateImageDestinationRequest) },
  responses: {
    200: jsonResponse(imageDestination, "The registry."),
    400: errorResponse("The request failed validation, or the registry refused the account."),
    401: denied,
    403: forbidden,
    404: missingRegistry,
    409: errorResponse("Another registry has this name."),
  },
});

const checkDestinationRoute = createRoute({
  method: "post",
  path: `${DESTINATIONS}/{id}/check`,
  tags,
  description: "Signs in there again, and says what came of it.",
  request: { params: imageDestinationPath },
  responses: {
    200: jsonResponse(imageDestination, "The registry."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: missingRegistry,
  },
});

const deleteDestinationRoute = createRoute({
  method: "delete",
  path: `${DESTINATIONS}/{id}`,
  tags,
  request: { params: imageDestinationPath },
  responses: {
    204: { description: "Forgotten. What it holds stays there." },
    400: invalid,
    401: denied,
    403: forbidden,
    404: missingRegistry,
    409: errorResponse("An image or a server still uses it."),
  },
});

// The servers that build.

const missingServer = errorResponse("No such server, or it does not build images.");

const buildersRoute = createRoute({
  method: "get",
  path: BUILDERS,
  tags,
  responses: {
    200: jsonResponse(imageBuilderList, "The servers that build images, and what they may take for it."),
    401: denied,
    403: forbidden,
  },
});

const saveBuilderRoute = createRoute({
  method: "put",
  path: `${BUILDERS}/{server}`,
  tags,
  description:
    "Lets a server build images, or changes what its builder may take, and starts that builder at once.",
  request: { params: imageBuilderPath, body: jsonBody(saveImageBuilderRequest) },
  responses: {
    202: jsonResponse(actionEntry, "The Action that starts it and measures it."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: missingServer,
    409: errorResponse("The server runs another version of Opsifier."),
  },
});

const deleteBuilderRoute = createRoute({
  method: "delete",
  path: `${BUILDERS}/{server}`,
  tags,
  description: "Takes the builder away from a server, with what it kept from one build to the next.",
  request: { params: imageBuilderPath },
  responses: {
    202: jsonResponse(actionEntry, "The Action that takes it away."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: missingServer,
    409: errorResponse("Images are built there, or it builds those that name no server."),
  },
});

function registerImages(app: Parameters<Feature["register"]>[0], deps: AppDeps): void {
  app.openapi(listRoute, (c) => {
    const access = requestAccess(deps, c);
    const visible = visibleProjects(access);
    const open = listOpenBuilds(deps.db);
    const now = nowOf(deps, access);
    const images = listImages(deps.db, visible === null ? null : [...visible]);
    return c.json(
      {
        items: images.map((image) => toEntry(deps, image, now, open)),
        troubles: toTroubles(now, new Set(images.map(({ id }) => id))),
        queue: open
          .filter(({ image }) => visible === null || visible.has(image.projectName))
          .sort(
            (one, other) => Number(other.build.status === "running") - Number(one.build.status === "running"),
          )
          .map((each) => toBuild(deps, each, now)),
        canCreate: isPermitted(access, "POST", "/api/v1/projects/any/images"),
        ready: { server: now.builders.length > 0, destination: listDestinations(deps.db).length > 0 },
      },
      200,
    );
  });

  app.openapi(createImageRoute, (c) => {
    const { project } = c.req.valid("param");
    const image = createImage(deps, project, c.req.valid("json"), requestAccess(deps, c));
    return c.json(describeSettings(deps, image), 201);
  });
  app.openapi(previewRoute, async (c) => {
    const { project } = c.req.valid("param");
    return c.json(await previewImage(deps, project, c.req.valid("json"), c.req.raw.signal), 200);
  });
  app.openapi(getRoute, (c) => {
    const { project, image } = c.req.valid("param");
    return c.json(
      toEntry(deps, requireImage(deps, project, image), nowOf(deps, requestAccess(deps, c))),
      200,
    );
  });
  app.openapi(settingsRoute, (c) => {
    const { project, image } = c.req.valid("param");
    return c.json(describeSettings(deps, requireImage(deps, project, image)), 200);
  });
  app.openapi(updateRoute, (c) => {
    const { project, image } = c.req.valid("param");
    const access = requestAccess(deps, c);
    const updated = updateImage(deps, requireImage(deps, project, image), c.req.valid("json"), access);
    return c.json(describeSettings(deps, updated), 200);
  });
  app.openapi(removeRoute, (c) => {
    const { project, image } = c.req.valid("param");
    removeImage(deps, requireImage(deps, project, image), c.req.valid("json").confirm);
    return c.body(null, 204);
  });
  app.openapi(revealRoute, (c) => {
    const { project, image } = c.req.valid("param");
    return c.json(revealArguments(deps, requireImage(deps, project, image)), 200);
  });
  app.openapi(saveSecretRoute, (c) => {
    const { project, image, name } = c.req.valid("param");
    const updated = saveSecret(deps, requireImage(deps, project, image), name, c.req.valid("json"));
    return c.json(describeSettings(deps, updated), 200);
  });
  app.openapi(deleteSecretRoute, (c) => {
    const { project, image, name } = c.req.valid("param");
    return c.json(describeSettings(deps, deleteSecret(deps, requireImage(deps, project, image), name)), 200);
  });
  app.openapi(generateKeyRoute, (c) => {
    const { project, image } = c.req.valid("param");
    return c.json(describeSettings(deps, generateKey(deps, requireImage(deps, project, image))), 200);
  });
  app.openapi(deleteKeyRoute, (c) => {
    const { project, image } = c.req.valid("param");
    return c.json(describeSettings(deps, deleteKey(deps, requireImage(deps, project, image))), 200);
  });
  app.openapi(refsRoute, async (c) => {
    const { project, image } = c.req.valid("param");
    return c.json(await readImageRefs(deps, requireImage(deps, project, image), c.req.raw.signal), 200);
  });
}

/** How the panel hears of what is new in the repository of an image. */
function registerNews(app: Parameters<Feature["register"]>[0], deps: AppDeps): void {
  app.openapi(lookRoute, async (c) => {
    const { project, image } = c.req.valid("param");
    return c.json(await watchOf(deps).now(requireImage(deps, project, image)), 200);
  });
  app.openapi(issueSignalRoute, async (c) => {
    const { project, image } = c.req.valid("param");
    return c.json(await issueSignal(deps, requireImage(deps, project, image), originOf(c, deps)), 200);
  });
  app.openapi(removeSignalRoute, async (c) => {
    const { project, image: name } = c.req.valid("param");
    const image = requireImage(deps, project, name);
    await removeSignal(deps, image);
    return c.json(describeSettings(deps, image), 200);
  });
  app.openapi(hearRoute, async (c) => {
    const image = findImageBySignal(deps.db, c.req.valid("param").id);
    if (image === undefined) {
      throw notFound("This signal does not exist.");
    }
    const looking = hear(deps, image, {
      body: await readDelivery(c.req.raw),
      signature: c.req.header("x-hub-signature-256") ?? c.req.header("x-hub-signature"),
      event: c.req.header("x-github-event"),
      contentType: c.req.header("content-type"),
    });
    return c.json({ looking }, 202);
  });
}

function registerBuilds(app: Parameters<Feature["register"]>[0], deps: AppDeps): void {
  app.openapi(buildsRoute, (c) => {
    const { project, image: name } = c.req.valid("param");
    const image = requireImage(deps, project, name);
    const { rows, more } = listBuilds(deps.db, image.id, c.req.valid("query"));
    const now = nowOf(deps, requestAccess(deps, c));
    return c.json(
      {
        items: rows.map((build) => toBuild(deps, { build, image }, now)),
        next: more ? (rows.at(-1)?.number ?? null) : null,
      },
      200,
    );
  });
  app.openapi(buildRoute, (c) => {
    const { project, image: name, number } = c.req.valid("param");
    const image = requireImage(deps, project, name);
    return c.json(
      toBuild(deps, { build: requireBuild(deps, image, number), image }, nowOf(deps, requestAccess(deps, c))),
      200,
    );
  });
  app.openapi(startRoute, async (c) => {
    const { project, image: name } = c.req.valid("param");
    const request = c.req.valid("json");
    const principal = requirePrincipal(c);
    assertTakesWhatIsSet(principal, { names: request.names, replace: request.replace });
    assertBuildsCommit(principal, request.ref.kind);
    if (request.names !== undefined) {
      requireProjectLevel(requestAccess(deps, c), c.req.method, project, "maintainer");
    }
    const image = requireImage(deps, project, name);
    if (request.dryRun === true) {
      return c.json(await tryOut((check) => describeBuild(deps, { image, ...request }, check)), 200);
    }
    const build = await startBuild(deps, image, request, { pipeline: isPipeline(principal) });
    return c.json(toBuild(deps, { build, image }, nowOf(deps, requestAccess(deps, c))), 202);
  });
  app.openapi(cancelRoute, (c) => {
    const { project, image: name, number } = c.req.valid("param");
    const image = requireImage(deps, project, name);
    const build = requireBuild(deps, image, number);
    queueOf(deps).cancel(build);
    queueOf(deps).kick();
    return c.json(
      toBuild(
        deps,
        { build: findBuildById(deps.db, build.id) ?? build, image },
        nowOf(deps, requestAccess(deps, c)),
      ),
      200,
    );
  });
  app.openapi(retryRoute, (c) => {
    const { project, image: name, number } = c.req.valid("param");
    const image = requireImage(deps, project, name);
    const before = requireBuild(deps, image, number);
    if (before.chosen) {
      requireProjectLevel(requestAccess(deps, c), c.req.method, project, "maintainer");
    }
    const build = retryBuild(deps, image, before);
    return c.json(toBuild(deps, { build, image }, nowOf(deps, requestAccess(deps, c))), 202);
  });
  app.openapi(tagsRoute, (c) => {
    const { project, image: name } = c.req.valid("param");
    const { rows, total } = listTags(deps.db, requireImage(deps, project, name).id, c.req.valid("query"));
    return c.json({ items: rows.map(toTag), total }, 200);
  });
  app.openapi(giveTagRoute, (c) => {
    const { project, image: name } = c.req.valid("param");
    return c.json(toActionEntry(giveTag(deps, requireImage(deps, project, name), c.req.valid("json"))), 202);
  });
}

function registerServerSettings(app: Parameters<Feature["register"]>[0], deps: AppDeps): void {
  app.openapi(destinationsRoute, (c) => c.json({ items: describeDestinations(deps) }, 200));
  app.openapi(createDestinationRoute, async (c) =>
    c.json(await createDestination(deps, c.req.valid("json")), 201),
  );
  app.openapi(changeDestinationRoute, async (c) => {
    const changed = await changeDestination(deps, c.req.valid("param").id, c.req.valid("json"));
    queueOf(deps).kick();
    return c.json(changed, 200);
  });
  app.openapi(checkDestinationRoute, async (c) => {
    const checked = await checkDestination(deps, c.req.valid("param").id);
    queueOf(deps).kick();
    return c.json(checked, 200);
  });
  app.openapi(deleteDestinationRoute, (c) => {
    removeDestination(deps, c.req.valid("param").id);
    return c.body(null, 204);
  });
  app.openapi(buildersRoute, (c) => c.json({ items: describeBuilders(deps) }, 200));
  app.openapi(saveBuilderRoute, (c) =>
    c.json(toActionEntry(allowBuilder(deps, c.req.valid("param").server, c.req.valid("json"))), 202),
  );
  app.openapi(deleteBuilderRoute, (c) =>
    c.json(toActionEntry(dismissBuilder(deps, c.req.valid("param").server)), 202),
  );
}

export const feature: Feature = {
  // What a build needs, from the panel to the server that builds: a secret of it can be a file.
  // A Git host's word that something was pushed can be bigger than the API's general limit too.
  readsOwnBody: (path) => path.startsWith(`${IMAGE_LINK_PREFIX}/`) || path.startsWith(SIGNALS),
  // Signed with the secret of its image, which is all that lets it in.
  isPublicPath: (path) => path.startsWith(SIGNALS),

  boot(deps) {
    installImageSimulation(deps);
  },

  ready(deps) {
    if (deps.config.link === null) {
      settleBuilders(deps);
      void dropStrayBuilder(deps);
      queueOf(deps).recover();
      queueOf(deps).start();
      watchOf(deps).start();
    }
  },

  shutdown(deps) {
    watchOf(deps).stop();
    queueOf(deps).stop();
    endWork(deps);
  },

  register(app, deps) {
    if (deps.config.link !== null) {
      registerImageEngine(app, deps);
      return;
    }
    registerImages(app, deps);
    registerNews(app, deps);
    registerBuilds(app, deps);
    registerServerSettings(app, deps);
  },
};
