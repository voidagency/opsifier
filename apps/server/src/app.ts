import { serveStatic } from "@hono/node-server/serve-static";
import { OpenAPIHono } from "@hono/zod-openapi";
import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import { authenticate, originGuard, requireAuthentication, SESSION_COOKIE } from "./core/auth";
import type { ApiApp, AppDeps, AppEnv, Feature } from "./core/context";
import { AppError, createErrorHandler, errorBody, notFoundHandler, validationHook } from "./core/errors";
import { cameOverLink } from "./core/link";
import { ownPagePolicy } from "./core/page-policy";
import { PROXY_PAGES_PREFIX } from "./core/proxy";
import * as featureModules from "./features";
import { authorizeRequests, guardPanelHost, strictTransport } from "./features/access/guard";
import { refuseDemoChanges } from "./features/demo";
import { relayToNodes } from "./features/nodes/relay";
import { guardDelivery } from "./features/pipeline/guard";
import { refuseWhileMoving } from "./features/project-move/hold";
import { answerTrials } from "./features/requests/dry-run";
import { askedOnce } from "./features/requests/once";
import { noindexPanelResponses } from "./features/server-purpose/routes";
import { INSPECTOR_PATH, SNAPSHOT_PATH } from "./features/studio/preview";
import { requireTwoFactorSetup } from "./features/two-factor-policy/service";

const API_PREFIX = "/api/v1";
const OPENAPI_PATH = `${API_PREFIX}/openapi.json`;
const HEALTH_PATH = `${API_PREFIX}/health`;
const MAX_BODY_BYTES = 1024 * 1024;

/** Each feature with its name in `features/index.ts`, in the order of those names. */
export const namedFeatures: ReadonlyArray<readonly [name: string, feature: Feature]> =
  Object.entries(featureModules);
export const features: Feature[] = Object.values(featureModules);

function logRequests(deps: Pick<AppDeps, "logger">): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const startedAt = performance.now();
    await next();
    const entry = {
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      ms: Math.round(performance.now() - startedAt),
      ...(c.error instanceof AppError ? { code: c.error.code } : {}),
    };
    // The proxy's error pages answer 502, 503 and the like on purpose. And what somebody asked of another
    // server ends as if that one were out of reach when they leave the page before it answers.
    if (c.res.status >= 500 && !c.req.path.startsWith(PROXY_PAGES_PREFIX) && !c.req.raw.signal.aborted) {
      deps.logger.error(entry, "Request failed");
    } else {
      deps.logger.debug(entry, "Request");
    }
  };
}

/**
 * A node's engine answers the panel that manages it, and that panel only. To the rest of the server it is
 * what stands behind its proxy's own pages, and what Docker asks whether it is well.
 */
function onlyOverLink(): MiddlewareHandler<AppEnv> {
  return async (c, next) =>
    cameOverLink(c) || c.req.path.startsWith(PROXY_PAGES_PREFIX) || c.req.path === HEALTH_PATH
      ? next()
      : notFoundHandler(c);
}

const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
/** Stopping work in progress can only help, and it changes nothing the panel would have to save. */
const CANCEL_ACTION = /^\/api\/v1\/actions\/[^/]+\/cancel$/;

/** Once the panel has failed to save its state, it makes no further changes until that is fixed. */
function refuseChangesWhileStorageFails(deps: Pick<AppDeps, "storage">): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (UNSAFE_METHODS.has(c.req.method) && !CANCEL_ACTION.test(c.req.path)) {
      deps.storage.assertWritable();
    }
    return next();
  };
}

function forbidCaching(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
  };
}

function serveWebApp(app: ApiApp, webDir: string): void {
  const notApi: MiddlewareHandler<AppEnv> = async (c, next) => {
    if (c.req.path.startsWith("/api/")) {
      return notFoundHandler(c);
    }
    return next();
  };

  app.use("/assets/*", async (c, next) => {
    await next();
    if (c.res.ok) {
      // Vite puts a content hash in these names.
      c.header("Cache-Control", "public, max-age=31536000, immutable");
    }
  });
  app.use("*", notApi);
  app.use("*", serveStatic({ root: webDir }));
  // Anything else is a client-side route: answer with the app itself.
  const serveIndex = serveStatic<AppEnv>({ root: webDir, path: "index.html" });
  app.get("*", async (c, next) => {
    c.header("Cache-Control", "no-cache");
    return serveIndex(c, next);
  });
}

/** Builds the HTTP application. All wiring is explicit, so tests can build one in isolation. */
export function createApp(deps: AppDeps, featureList: Feature[] = features): ApiApp {
  const app: ApiApp = new OpenAPIHono<AppEnv>({ defaultHook: validationHook });

  const handleError = createErrorHandler(deps.logger);
  app.onError((error, c) => handleError(deps.storage.asAppError(error), c));
  app.notFound(notFoundHandler);

  app.use("*", logRequests(deps));
  if (deps.config.link !== null) {
    app.use("*", onlyOverLink());
  }
  // Project previews load the Studio's inspector from their own addresses, and the inspector what takes
  // a screenshot of the page, so they are the files another site may load. They hold code and nothing
  // else. Set around the headers below, which would otherwise keep them to the panel's own pages.
  for (const path of [INSPECTOR_PATH, SNAPSHOT_PATH]) {
    app.use(path, async (c, next) => {
      await next();
      c.header("Cross-Origin-Resource-Policy", "cross-origin");
    });
  }
  // Two kinds of answer name a policy of their own, set around the headers below. The hop that opens a
  // protected site sends a form to that site, which the panel's own pages may not do; and what a node
  // answered is never a page of the panel, whatever a browser is made to think of it.
  app.use(`${API_PREFIX}/*`, ownPagePolicy());
  app.use(
    "*",
    secureHeaders({
      // "no-referrer" would make browsers send `Origin: null` with our own mutations.
      referrerPolicy: "same-origin",
      // Set by `strictTransport`, only over HTTPS and under the panel's own names.
      strictTransportSecurity: false,
      xFrameOptions: "DENY",
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        // CodeMirror and Radix set styles at runtime.
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:"],
        fontSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        // The Studio shows a project's live preview, which lives at the project's own address.
        frameSrc: ["'self'", "https:", "http:"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    }),
  );

  app.use("*", strictTransport(deps));
  app.use("*", noindexPanelResponses(deps));
  app.use("*", guardPanelHost(deps));
  app.use(`${API_PREFIX}/*`, forbidCaching());
  const limitBody = bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => c.json(errorBody("payload_too_large", "The request body is too large."), 413),
  });
  app.use(`${API_PREFIX}/*`, (c, next) =>
    featureList.some((feature) => feature.readsOwnBody?.(c.req.path)) ? next() : limitBody(c, next),
  );

  // The API document stays behind a sign-in or a key: it maps every route for whoever asks (#70753).
  const publicPaths = new Set(featureList.flatMap((feature) => feature.publicPaths ?? []));
  app.use(
    `${API_PREFIX}/*`,
    authenticate(deps, (path) => featureList.some((feature) => feature.readsOwnBearer?.(path))),
  );
  app.use(`${API_PREFIX}/*`, originGuard(deps.config));
  const isPublic = (path: string) =>
    publicPaths.has(path) || featureList.some((feature) => feature.isPublicPath?.(path));
  app.use(`${API_PREFIX}/*`, requireAuthentication(isPublic));
  app.use(`${API_PREFIX}/*`, requireTwoFactorSetup(deps, isPublic));

  app.use(`${API_PREFIX}/*`, authorizeRequests(deps));
  app.use(`${API_PREFIX}/*`, refuseChangesWhileStorageFails(deps));
  if (deps.config.demo !== null) {
    app.use(`${API_PREFIX}/*`, refuseDemoChanges());
  } else if (deps.config.link === null) {
    app.use(`${API_PREFIX}/*`, answerTrials());
    app.use(`${API_PREFIX}/*`, askedOnce(deps));
    app.use(`${API_PREFIX}/*`, refuseWhileMoving(deps));
    app.use(`${API_PREFIX}/*`, guardDelivery(deps));
    app.use(`${API_PREFIX}/*`, relayToNodes(deps));
  } else {
    app.use(`${API_PREFIX}/*`, answerTrials());
    app.use(`${API_PREFIX}/*`, askedOnce(deps));
    app.use(`${API_PREFIX}/*`, guardDelivery(deps));
  }

  for (const feature of featureList) {
    feature.register(app, deps);
  }

  app.openAPIRegistry.registerComponent("securitySchemes", "session", {
    type: "apiKey",
    in: "cookie",
    name: SESSION_COOKIE,
  });
  app.openAPIRegistry.registerComponent("securitySchemes", "bearer", { type: "http", scheme: "bearer" });
  app.doc31(OPENAPI_PATH, {
    openapi: "3.1.0",
    info: {
      title: "Opsifier API",
      version: deps.config.version,
      description: `Realtime updates are carried by the WebSocket at ${API_PREFIX}/ws.`,
    },
    security: [{ session: [] }, { bearer: [] }],
  });

  if (deps.config.webDir !== undefined && deps.config.link === null) {
    serveWebApp(app, deps.config.webDir);
  }

  return app;
}
