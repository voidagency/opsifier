import { createRoute } from "@hono/zod-openapi";
import {
  createRegistryAccessRequest,
  createRegistryRequest,
  deletedRegistryTag,
  deleteRegistryTagRequest,
  destroyRequest,
  imageUsers,
  imageUsersQuery,
  projectPath,
  registryAccessList,
  registryAccessPath,
  registryAccessWithPassword,
  registryImageDetail,
  registryImagePage,
  registryImageQuery,
  registryImagesQuery,
  registryOverview,
  removedRegistryAccess,
  savedRegistryAccess,
  serviceDetail,
  servicePath,
  updateRegistryAccessRequest,
} from "@opsifier/contract";
import { requirePrincipal } from "../../core/auth";
import type { AppDeps, Feature } from "../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { createAccess, listAccesses, removeAccess, renewPassword, updateAccess } from "./accesses";
import { sweepRegistries } from "./apply";
import * as cleanup from "./cleanup/routes";
import { CleanupSchedule } from "./cleanup/schedule";
import { stopCopying } from "./copies/copier";
import { keeperOf, stopKeeping } from "./copies/keeper";
import { refuseMeanwhile } from "./copies/meanwhile";
import * as copies from "./copies/routes";
import { installRegistrySimulation, removeRegistrySimulation } from "./fake";
import { registryKeeperOf, stopKeepingRegistries } from "./projects/keeper";
import { registerProjects } from "./projects/routes";
import { readerOf } from "./reader";
import { createRegistry, followRegistryImage } from "./service";
import { imageUsersEverywhere } from "./users";

const tags = ["Registries"];
const BASE = "/api/v1/projects/{project}/services/{service}/registry";
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const forbidden = errorResponse("This takes more rights in the project.");
const missing = errorResponse("No such registry.");
const silent = errorResponse("The registry does not answer.");

const createRegistryRoute = createRoute({
  method: "post",
  path: "/api/v1/projects/{project}/registries",
  tags,
  description:
    "Creates a registry for container images and starts deploying it at once. Nobody can pull from it or push to it until it is given an access.",
  request: { params: projectPath, body: jsonBody(createRegistryRequest) },
  responses: {
    201: jsonResponse(serviceDetail, "The service. Its deploy is under way as `activeAction`."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: errorResponse("No such project."),
    409: errorResponse("A service with this name already exists."),
  },
});

const overviewRoute = createRoute({
  method: "get",
  path: BASE,
  tags,
  description: "How the registry is doing, where it answers, and the room its images take.",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(registryOverview, "The registry, whether it answers or not."),
    400: invalid,
    401: denied,
    404: missing,
  },
});

const imagesRoute = createRoute({
  method: "get",
  path: `${BASE}/images`,
  tags,
  description: "The images it has, a page at a time.",
  request: { params: servicePath, query: registryImagesQuery },
  responses: {
    200: jsonResponse(registryImagePage, "The images of that page."),
    400: invalid,
    401: denied,
    404: missing,
    503: silent,
  },
});

const imageRoute = createRoute({
  method: "get",
  path: `${BASE}/image`,
  tags,
  description: "One image and its tags, the latest first.",
  request: { params: servicePath, query: registryImageQuery },
  responses: {
    200: jsonResponse(registryImageDetail, "The image."),
    400: invalid,
    401: denied,
    404: errorResponse("No such registry, or no such image in it."),
    503: silent,
  },
});

const deleteTagRoute = createRoute({
  method: "delete",
  path: `${BASE}/tags`,
  tags,
  description:
    "Deletes one tag. The other tags of the image stay, even one of the same digest. It cannot be brought back but by pushing it again.",
  request: { params: servicePath, body: jsonBody(deleteRegistryTagRequest) },
  responses: {
    200: jsonResponse(deletedRegistryTag, "The tag that is gone."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: errorResponse("No such registry, or no such tag in it."),
    409: errorResponse(
      "The confirmation does not match the tag, the tag was sent again meanwhile, or this is a copy whose original still has it.",
    ),
    503: silent,
  },
});

const accessesRoute = createRoute({
  method: "get",
  path: `${BASE}/accesses`,
  tags,
  description: "Who can pull or push what, and until when. Never a password.",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(registryAccessList, "Its accesses, by name."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: missing,
  },
});

const createAccessRoute = createRoute({
  method: "post",
  path: `${BASE}/accesses`,
  tags,
  description:
    "Lets a program in, on the images named and no others. The answer is the only one that ever holds its password. Applied without restarting the registry.",
  request: { params: servicePath, body: jsonBody(createRegistryAccessRequest) },
  responses: {
    201: jsonResponse(registryAccessWithPassword, "The access and its password."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: missing,
    409: errorResponse("This name is taken, or the registry has as many accesses as it can hold."),
  },
});

const updateAccessRoute = createRoute({
  method: "put",
  path: `${BASE}/accesses/{access}`,
  tags,
  description: "Changes what an access opens and until when. Its password stays the same.",
  request: { params: registryAccessPath, body: jsonBody(updateRegistryAccessRequest) },
  responses: {
    200: jsonResponse(savedRegistryAccess, "The access."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: errorResponse("No such registry, or no such access to it."),
  },
});

const renewPasswordRoute = createRoute({
  method: "post",
  path: `${BASE}/accesses/{access}/password`,
  tags,
  description: "Gives an access another password. The one it had stops working at once.",
  request: { params: registryAccessPath },
  responses: {
    200: jsonResponse(registryAccessWithPassword, "The access and its new password."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: errorResponse("No such registry, or no such access to it."),
  },
});

const removeAccessRoute = createRoute({
  method: "delete",
  path: `${BASE}/accesses/{access}`,
  tags,
  description: "Removes an access. Whatever still goes by it is turned away at once.",
  request: { params: registryAccessPath, body: jsonBody(destroyRequest) },
  responses: {
    200: jsonResponse(removedRegistryAccess, "The access that is gone."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: errorResponse("No such registry, or no such access to it."),
    409: errorResponse("The confirmation does not match the access's name."),
  },
});

const imageUsersRoute = createRoute({
  method: "get",
  path: "/api/v1/image-users",
  tags,
  description:
    "The services of this panel that use an image, on every server the caller has a part in. What runs anywhere else is not known here.",
  request: { query: imageUsersQuery },
  responses: {
    200: jsonResponse(imageUsers, "The services, and how many are in projects the caller does not see."),
    400: invalid,
    401: denied,
  },
});

const actorEmailOf = (principal: ReturnType<typeof requirePrincipal>) =>
  principal.kind === "session" ? principal.user.email : undefined;

const targetFrom = ({ project, service }: { project: string; service: string }) => ({
  projectName: project,
  serviceName: service,
});

/** An access whose end has come is closed within this time. */
const SWEEP_INTERVAL_MS = 60_000;
const timers = new WeakMap<AppDeps, NodeJS.Timeout>();

function startSweeping(deps: AppDeps): void {
  let sweeping = false;
  const sweep = async () => {
    if (sweeping) {
      return;
    }
    sweeping = true;
    try {
      await sweepRegistries(deps);
    } catch (error) {
      deps.logger.warn({ err: error }, "Could not go through the registries");
    } finally {
      sweeping = false;
    }
  };
  void sweep();
  const timer = setInterval(() => void sweep(), SWEEP_INTERVAL_MS);
  timer.unref();
  timers.set(deps, timer);
}

const schedules = new WeakMap<AppDeps, CleanupSchedule>();

export const feature: Feature = {
  readsOwnBody: (path) => cleanup.readsOwnBody(path) || copies.readsOwnBody(path),

  boot(deps) {
    installRegistrySimulation(deps);
    followRegistryImage(deps);
    refuseMeanwhile(deps);
  },

  ready(deps) {
    // Tests run a pass themselves, at the moment they choose.
    if (deps.config.environment !== "test") {
      startSweeping(deps);
      if (deps.config.link === null && deps.config.demo === null) {
        const schedule = new CleanupSchedule(deps);
        schedules.set(deps, schedule);
        schedule.start();
        keeperOf(deps).start();
        registryKeeperOf(deps).start();
      }
    }
  },

  shutdown(deps) {
    clearInterval(timers.get(deps));
    timers.delete(deps);
    schedules.get(deps)?.stop();
    schedules.delete(deps);
    removeRegistrySimulation(deps);
    stopKeeping(deps);
    stopKeepingRegistries(deps);
    stopCopying(deps);
  },

  register(app, deps) {
    const reader = readerOf(deps);
    cleanup.registerCleanup(app, deps);
    copies.registerCopies(app, deps);
    registerProjects(app, deps);

    app.openapi(createRegistryRoute, async (c) => {
      const actorEmail = actorEmailOf(requirePrincipal(c));
      const { project } = c.req.valid("param");
      return c.json(await createRegistry(deps, project, c.req.valid("json"), actorEmail), 201);
    });

    app.openapi(overviewRoute, async (c) =>
      c.json(await reader.overview(targetFrom(c.req.valid("param"))), 200),
    );

    app.openapi(imagesRoute, async (c) =>
      c.json(await reader.images(targetFrom(c.req.valid("param")), c.req.valid("query")), 200),
    );

    app.openapi(imageRoute, async (c) =>
      c.json(await reader.image(targetFrom(c.req.valid("param")), c.req.valid("query").name), 200),
    );

    app.openapi(deleteTagRoute, async (c) => {
      const actorEmail = actorEmailOf(requirePrincipal(c));
      const target = targetFrom(c.req.valid("param"));
      const version = c.req.valid("json");
      copies.assertMayDelete(deps, target, version);
      const deleted = await reader.deleteTag(target, version, actorEmail);
      copies.afterDelete(deps, target);
      return c.json(deleted, 200);
    });

    app.openapi(accessesRoute, (c) => c.json(listAccesses(deps, targetFrom(c.req.valid("param"))), 200));

    app.openapi(createAccessRoute, async (c) => {
      const actorEmail = actorEmailOf(requirePrincipal(c));
      const target = targetFrom(c.req.valid("param"));
      return c.json(await createAccess(deps, target, c.req.valid("json"), actorEmail), 201);
    });

    app.openapi(updateAccessRoute, async (c) => {
      const actorEmail = actorEmailOf(requirePrincipal(c));
      const { access, ...at } = c.req.valid("param");
      return c.json(await updateAccess(deps, targetFrom(at), access, c.req.valid("json"), actorEmail), 200);
    });

    app.openapi(renewPasswordRoute, async (c) => {
      const actorEmail = actorEmailOf(requirePrincipal(c));
      const { access, ...at } = c.req.valid("param");
      return c.json(await renewPassword(deps, targetFrom(at), access, actorEmail), 200);
    });

    app.openapi(removeAccessRoute, async (c) => {
      const actorEmail = actorEmailOf(requirePrincipal(c));
      const { access, ...at } = c.req.valid("param");
      const { confirm } = c.req.valid("json");
      return c.json(await removeAccess(deps, targetFrom(at), access, confirm, actorEmail), 200);
    });

    app.openapi(imageUsersRoute, async (c) => {
      requirePrincipal(c);
      return c.json(await imageUsersEverywhere(deps, c, c.req.valid("query").image.split(",")), 200);
    });
  },
};
