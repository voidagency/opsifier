import { createRoute } from "@hono/zod-openapi";
import {
  actionEntry,
  agreeRegistryRemovalsRequest,
  createRegistryCopyRequest,
  registryCopies,
  servicePath,
  switchRegistryRequest,
} from "@opsifier/contract";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { toActionEntry } from "../../../core/actions";
import { requirePrincipal } from "../../../core/auth";
import type { ApiApp, AppDeps, AppEnv } from "../../../core/context";
import { conflict, notFound } from "../../../core/errors";
import { errorResponse, jsonBody, jsonResponse } from "../../../core/openapi";
import { requestAccess } from "../../access/guard";
import { assertPanel, readBody } from "../../nodes/engine";
import type { ServiceTarget } from "../../services/service";
import { keyOf, refuseWhileHeld, requireRegistry } from "../record";
import { copierOf } from "./copier";
import { OPERATIONS, type Operation, type OperationName } from "./operations";
import { agreeToRemovals, checkCopy, createCopy, describeCopies } from "./service";
import { startSwitch } from "./switch-request";
import { COPIES_PATH, MAX_TOLD_BYTES } from "./wire";

const tags = ["Registries"];
const BASE = "/api/v1/projects/{project}/services/{service}/registry";
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const forbidden = errorResponse("Only a maintainer of the project can do this, signed in.");
const missing = errorResponse("No such registry.");
const away = errorResponse("The server it is on can't be reached.");

const copiesRoute = createRoute({
  method: "get",
  path: `${BASE}/copies`,
  tags,
  description:
    "The copies of a registry on this server and others, how far each is, and where another could be made. Asked of a copy, it speaks of its original.",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(registryCopies, "The original and its copies."),
    401: denied,
    404: missing,
    503: away,
  },
});

const createCopyRoute = createRoute({
  method: "post",
  path: `${BASE}/copies`,
  tags,
  description:
    "Makes another registry in the same project that takes everything this one has, on the server named or on the panel's own. Nobody is let into it, and it answers on no address, until it takes the place of this one.",
  request: { params: servicePath, body: jsonBody(createRegistryCopyRequest) },
  responses: {
    201: jsonResponse(registryCopies, "The original and its copies, the new one included."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: errorResponse("No such registry, or no such server."),
    409: errorResponse(
      "The name is taken, the server takes nothing new, this is a copy itself, it has as many copies as it can, or it has no address on HTTPS for another server to read it on.",
    ),
    503: away,
  },
});

const checkRoute = createRoute({
  method: "post",
  path: `${BASE}/copy/check`,
  tags,
  description:
    "Compares a copy with its original now, rather than within five minutes, and starts copying what it lacks.",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(registryCopies, "The original and its copies."),
    401: denied,
    403: errorResponse("This takes more rights in the project."),
    404: missing,
    503: away,
  },
});

const removalsRoute = createRoute({
  method: "post",
  path: `${BASE}/copy/removals`,
  tags,
  description:
    "Agrees to as many versions leaving a copy at once as it said, when they are far more than usual. The original no longer has them.",
  request: { params: servicePath, body: jsonBody(agreeRegistryRemovalsRequest) },
  responses: {
    200: jsonResponse(registryCopies, "The original and its copies."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: missing,
    409: errorResponse("This is not a copy, or not as many are to leave any more."),
    503: away,
  },
});

const switchRoute = createRoute({
  method: "post",
  path: `${BASE}/copy/switch`,
  tags,
  description:
    "Has a copy take the place of its original: its addresses, accesses and clean-up rules, with the same passwords. Nobody can push for a moment meanwhile, and what is there can be pulled all along. The original becomes a copy of this one. Whatever fails before the copy was seen to answer on every address puts everything back.",
  request: { params: servicePath, body: jsonBody(switchRegistryRequest) },
  responses: {
    202: jsonResponse(actionEntry, "The Action that does it."),
    400: invalid,
    401: denied,
    403: forbidden,
    404: missing,
    409: errorResponse(
      "The confirmation does not match, this is not a copy, it never had everything, one of the two does not answer, runs another version or is part of another switch, or an address leads straight to the server of the original.",
    ),
    503: away,
  },
});

/** Everything a registry has can be more than a request usually may hold. */
export const readsOwnBody = (path: string): boolean => path.startsWith(`${COPIES_PATH}/`);

/** On a node: what its panel has it do for its registries and their copies. */
function registerEngine(app: ApiApp, deps: AppDeps): void {
  app.post(`${COPIES_PATH}/:operation`, bodyLimit({ maxSize: MAX_TOLD_BYTES }), async (c) => {
    assertPanel(c);
    const name = c.req.param("operation");
    if (!Object.hasOwn(OPERATIONS, name)) {
      throw notFound();
    }
    const { input, run } = OPERATIONS[name as OperationName] as unknown as Operation<unknown, unknown>;
    return c.json((await run(deps, await readBody(c, input))) as object | null);
  });
}

/**
 * A copy has what its original has, so a version of that one is deleted there. What only the copy has can go
 * from here: nothing would ever take it away.
 */
export function assertMayDelete(
  deps: AppDeps,
  target: ServiceTarget,
  version: { image: string; tag: string },
): void {
  const record = requireRegistry(deps, target);
  refuseWhileHeld(deps, record);
  const { id, spec } = record;
  const { copyOf } = spec.registry;
  if (id !== null && copyOf !== null && copierOf(deps).isOnlyHere(id, version) !== true) {
    throw conflict(
      "registry_is_copy",
      `${keyOf(target)} is a copy of ${copyOf.projectName}/${copyOf.serviceName}, and would get this version back. Delete it there.`,
    );
  }
}

/** Once a version of a copy is deleted, it gets what its original has under that tag. */
export function afterDelete(deps: AppDeps, target: ServiceTarget): void {
  const { id, spec } = requireRegistry(deps, target);
  if (id !== null && spec.registry.copyOf !== null) {
    copierOf(deps).lookAgain(id);
  }
}

export function registerCopies(app: ApiApp, deps: AppDeps): void {
  const targetFrom = ({ project, service }: { project: string; service: string }): ServiceTarget => ({
    projectName: project,
    serviceName: service,
  });
  const actorEmailOf = (c: Context<AppEnv>): string | undefined => {
    const principal = requirePrincipal(c);
    return principal.kind === "session" ? principal.user.email : undefined;
  };
  const describe = (c: Context<AppEnv>, target: ServiceTarget) =>
    describeCopies(deps, requestAccess(deps, c), target);

  if (deps.config.link !== null) {
    registerEngine(app, deps);
  }

  app.openapi(copiesRoute, async (c) => c.json(await describe(c, targetFrom(c.req.valid("param"))), 200));

  app.openapi(createCopyRoute, async (c) => {
    const target = targetFrom(c.req.valid("param"));
    await createCopy(deps, requestAccess(deps, c), target, c.req.valid("json"), actorEmailOf(c));
    return c.json(await describe(c, target), 201);
  });

  app.openapi(checkRoute, async (c) => {
    const target = targetFrom(c.req.valid("param"));
    await checkCopy(deps, target);
    return c.json(await describe(c, target), 200);
  });

  app.openapi(switchRoute, async (c) => {
    const target = targetFrom(c.req.valid("param"));
    const action = await startSwitch(deps, target, c.req.valid("json"), actorEmailOf(c));
    return c.json(toActionEntry(action), 202);
  });

  app.openapi(removalsRoute, async (c) => {
    const target = targetFrom(c.req.valid("param"));
    await agreeToRemovals(deps, target, c.req.valid("json").versions, actorEmailOf(c));
    return c.json(await describe(c, target), 200);
  });
}
