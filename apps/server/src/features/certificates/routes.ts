import { createRoute } from "@hono/zod-openapi";
import {
  actionEntry,
  certificateCheck,
  certificateList,
  certificatePath,
  deleteCertificateRequest,
  importCertificateRequest,
  importedCertificate,
} from "@opsifier/contract";
import { toActionEntry } from "../../core/actions";
import { requireSessionPrincipal } from "../../core/auth";
import type { Feature } from "../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { writeHanded } from "./handed";
import { writeImported } from "./imported";
import { OWN_FILE, ownTurnOf } from "./own-turn";
import { checkCertificate, deleteCertificate, importCertificate, listCertificates } from "./service";

const tags = ["Certificates"];
const denied = errorResponse("Not signed in.");
const refused = errorResponse("Only an administrator can do this.");
const unusable = errorResponse("The certificate or its private key can't be used. The code says why.");

const listRoute = createRoute({
  method: "get",
  path: "/api/v1/certificates",
  tags,
  summary: "List the certificates the proxy holds",
  description: "Those it asked for by itself, and those an administrator imported.",
  responses: { 200: jsonResponse(certificateList, "By domain."), 401: denied, 403: refused },
});

const checkRoute = createRoute({
  method: "post",
  path: "/api/v1/certificates/check",
  tags,
  summary: "Read a certificate before importing it",
  description: "Says what it is and what importing it would do. Nothing changes, and nothing is kept.",
  request: { body: jsonBody(importCertificateRequest) },
  responses: {
    200: jsonResponse(certificateCheck, "What was read."),
    400: unusable,
    401: denied,
    403: refused,
  },
});

const importRoute = createRoute({
  method: "post",
  path: "/api/v1/certificates",
  tags,
  summary: "Import a certificate and its private key",
  description:
    "The proxy serves it for the names it has, in place of any it asked for, and nothing renews it. It replaces those imported before whose names it all has. The proxy only restarts when it has to let go of one of its own.",
  request: { body: jsonBody(importCertificateRequest) },
  responses: {
    201: jsonResponse(importedCertificate, "The certificate, and the Action restarting the proxy if any."),
    400: unusable,
    401: denied,
    403: refused,
  },
});

const deleteRoute = createRoute({
  method: "delete",
  path: "/api/v1/certificates/{id}",
  tags,
  summary: "Remove a certificate from the proxy",
  description:
    "The proxy restarts to forget one of its own, and requests a new one the next time it is needed. An imported one goes without a restart.",
  request: { params: certificatePath, body: jsonBody(deleteCertificateRequest) },
  responses: {
    202: jsonResponse(actionEntry, "The Action restarting the proxy, or the removal of an imported one."),
    400: errorResponse("The request failed validation."),
    401: denied,
    403: refused,
    404: errorResponse("No such certificate."),
    409: errorResponse("The typed domain does not match."),
  },
});

export const feature: Feature = {
  async boot(deps) {
    try {
      await writeImported(deps);
      await writeHanded(deps);
      await deps.proxy.removeOwnFile(OWN_FILE);
    } catch (error) {
      // The proxy goes on with what it was given last: no reason for the panel not to start.
      deps.logger.error({ err: error }, "Could not give the proxy the certificates it does not ask for");
    }
  },

  ready(deps) {
    ownTurnOf(deps).boot();
  },

  async shutdown(deps) {
    await ownTurnOf(deps).shutdown();
  },

  register(app, deps) {
    app.openapi(listRoute, async (c) => c.json({ certificates: await listCertificates(deps) }, 200));

    app.openapi(checkRoute, async (c) => {
      requireSessionPrincipal(c);
      return c.json(await checkCertificate(deps, c.req.valid("json")), 200);
    });

    app.openapi(importRoute, async (c) => {
      const { email } = requireSessionPrincipal(c).user;
      const { certificate, restart } = await importCertificate(deps, c.req.valid("json"), email);
      return c.json({ certificate, restart: restart === null ? null : toActionEntry(restart) }, 201);
    });

    app.openapi(deleteRoute, async (c) =>
      c.json(
        toActionEntry(
          await deleteCertificate(
            deps,
            c.req.valid("param").id,
            c.req.valid("json").confirm,
            requireSessionPrincipal(c).user.email,
          ),
        ),
        202,
      ),
    );
  },
};
