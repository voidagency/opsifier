import { createRoute } from "@hono/zod-openapi";
import {
  acceptRegistryCleanupRequest,
  actionEntry,
  registryCleanup,
  registryCleanupPreview,
  registryCleanupSettings,
  registryTagFamilies,
  servicePath,
} from "@opsifier/contract";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { toActionEntry } from "../../../core/actions";
import { requirePrincipal } from "../../../core/auth";
import type { ApiApp, AppDeps, AppEnv } from "../../../core/context";
import { LINK_PREFIX, linkOtherUses, MAX_IMAGE_USES_BYTES } from "../../../core/link/protocol";
import { errorResponse, jsonBody, jsonResponse } from "../../../core/openapi";
import { requestAccess } from "../../access/guard";
import { assertPanel, readBody } from "../../nodes/engine";
import { cleanerOf } from "./cleaner";
import { holdOthers } from "./others";
import { usesHere } from "./uses";

const tags = ["Registries"];
const BASE = "/api/v1/projects/{project}/services/{service}/registry/cleanup";
const IMAGE_USES = `${LINK_PREFIX}/image-uses`;
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const forbidden = errorResponse("Only a maintainer of the project can do this, signed in.");
const missing = errorResponse("No such registry.");
const silent = errorResponse("The registry does not answer.");

const cleanupRoute = createRoute({
  method: "get",
  path: BASE,
  tags,
  description: "The rules old versions leave by, whether they are gone by, and what came of it last.",
  request: { params: servicePath },
  responses: { 200: jsonResponse(registryCleanup, "Its clean-up."), 401: denied, 404: missing },
});

const saveRoute = createRoute({
  method: "put",
  path: BASE,
  tags,
  description:
    "Replaces its rules. The first that covers a version decides, and one that none covers stays for good. Nothing leaves until somebody has agreed to what these take away.",
  request: { params: servicePath, body: jsonBody(registryCleanupSettings) },
  responses: {
    200: jsonResponse(registryCleanup, "Its clean-up as it is now."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: missing,
  },
});

const familiesRoute = createRoute({
  method: "get",
  path: `${BASE}/tags`,
  tags,
  description:
    "How the tags it has start, with how many there are of each: what to write a rule for. Ask again while it says it is reading.",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(registryTagFamilies, "The starts of its tags, or how far the reading is."),
    401: denied,
    404: missing,
    503: silent,
  },
});

const previewRoute = createRoute({
  method: "post",
  path: `${BASE}/preview`,
  tags,
  description:
    "What rules would take away at this moment, whether they are saved or not. Deletes nothing. Ask again while it says it is reading.",
  request: { params: servicePath, body: jsonBody(registryCleanupSettings) },
  responses: {
    200: jsonResponse(registryCleanupPreview, "What would leave, or how far the reading is."),
    400: invalid,
    401: denied,
    403: errorResponse("Only a maintainer of the project can do this."),
    404: missing,
    503: silent,
  },
});

const acceptRoute = createRoute({
  method: "post",
  path: `${BASE}/acceptance`,
  tags,
  description:
    "Agrees to a list as it was shown. What is on it is deleted at once, and its rules are gone by every night from then on.",
  request: { params: servicePath, body: jsonBody(acceptRegistryCleanupRequest) },
  responses: {
    202: jsonResponse(actionEntry, "The deletion, under way."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: missing,
    409: errorResponse(
      "The rules, the images or what is used have changed since. There is a new list to see.",
    ),
  },
});

const stopRoute = createRoute({
  method: "delete",
  path: `${BASE}/acceptance`,
  tags,
  description: "Nothing leaves by itself any more. The rules stay as they are.",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(registryCleanup, "Its clean-up as it is now."),
    401: denied,
    403: forbidden,
    404: missing,
  },
});

/** What the services of all the servers need can be more than a request usually may hold. */
export const readsOwnBody = (path: string): boolean => path === IMAGE_USES;

/** On a node: what its panel asks and tells, for the registries of each server to know of all the others. */
function registerEngine(app: ApiApp, deps: AppDeps): void {
  app.get(IMAGE_USES, async (c) => {
    assertPanel(c);
    return c.json({ uses: await usesHere(deps) });
  });

  app.post(IMAGE_USES, bodyLimit({ maxSize: MAX_IMAGE_USES_BYTES }), async (c) => {
    assertPanel(c);
    const { uses, silent: names, clean, agoMs } = await readBody(c, linkOtherUses);
    const others = { uses, silent: { count: names.length, names } };
    holdOthers(deps, others, agoMs);
    if (clean) {
      // It takes a while, and its panel has nothing to wait for.
      cleanerOf(deps)
        .cleanDue(others)
        .catch((error: unknown) => {
          deps.logger.warn({ err: error }, "Could not clean up the registries");
        });
    }
    return c.body(null, 204);
  });

  app.get(`${LINK_PREFIX}/registry-cleanup`, (c) => {
    assertPanel(c);
    return c.json({ due: cleanerOf(deps).hasDue() });
  });
}

const actorEmailOf = (c: Context<AppEnv>): string | undefined => {
  const principal = requirePrincipal(c);
  return principal.kind === "session" ? principal.user.email : undefined;
};

export function registerCleanup(app: ApiApp, deps: AppDeps): void {
  const cleaner = cleanerOf(deps);
  const seesServers = (c: Context<AppEnv>): boolean => requestAccess(deps, c).admin;
  const targetFrom = ({ project, service }: { project: string; service: string }) => ({
    projectName: project,
    serviceName: service,
  });

  if (deps.config.link !== null) {
    registerEngine(app, deps);
  }

  app.openapi(cleanupRoute, (c) =>
    c.json(cleaner.describe(targetFrom(c.req.valid("param")), seesServers(c)), 200),
  );

  app.openapi(saveRoute, (c) => {
    const target = targetFrom(c.req.valid("param"));
    cleaner.save(target, c.req.valid("json"), actorEmailOf(c));
    return c.json(cleaner.describe(target, seesServers(c)), 200);
  });

  app.openapi(familiesRoute, async (c) =>
    c.json(await cleaner.families(targetFrom(c.req.valid("param"))), 200),
  );

  app.openapi(previewRoute, async (c) =>
    c.json(await cleaner.preview(targetFrom(c.req.valid("param")), c.req.valid("json"), seesServers(c)), 200),
  );

  app.openapi(acceptRoute, async (c) => {
    const target = targetFrom(c.req.valid("param"));
    const action = await cleaner.accept(target, c.req.valid("json").list, actorEmailOf(c));
    return c.json(toActionEntry(action), 202);
  });

  app.openapi(stopRoute, (c) => {
    const target = targetFrom(c.req.valid("param"));
    cleaner.stop(target, actorEmailOf(c));
    return c.json(cleaner.describe(target, seesServers(c)), 200);
  });
}
