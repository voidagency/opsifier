import { createRoute } from "@hono/zod-openapi";
import {
  actionEntry,
  imageScanPath,
  imageScanWithFindings,
  servicePath,
  serviceVulnerabilities,
} from "@opsifier/contract";
import { toActionEntry } from "../../../core/actions";
import { requirePrincipal } from "../../../core/auth";
import type { Feature } from "../../../core/context";
import { errorResponse, jsonResponse } from "../../../core/openapi";
import { enqueueScan, readScan, readVulnerabilities } from "./service";

const PATH = "/api/v1/projects/{project}/services/{service}/vulnerabilities";
const tags = ["Service vulnerabilities"];
const invalid = errorResponse("The request failed validation.");
const denied = errorResponse("Not signed in.");
const missing = errorResponse("No such service.");

const getRoute = createRoute({
  method: "get",
  path: PATH,
  tags,
  request: { params: servicePath },
  responses: {
    200: jsonResponse(
      serviceVulnerabilities,
      "The scans of the images this service ran, the newest with its findings, and where the scanner's database comes from.",
    ),
    400: invalid,
    401: denied,
    404: missing,
  },
});

const getScanRoute = createRoute({
  method: "get",
  path: `${PATH}/{scan}`,
  tags,
  request: { params: imageScanPath },
  responses: {
    200: jsonResponse(imageScanWithFindings, "One kept scan, with its findings."),
    400: invalid,
    401: denied,
    404: errorResponse("No such service, or no such scan kept."),
  },
});

const scanRoute = createRoute({
  method: "post",
  path: PATH,
  tags,
  request: { params: servicePath },
  responses: {
    202: jsonResponse(
      actionEntry,
      "The Action scanning the image the service runs. Fetches the scanner's database when this server's is missing or more than a day old.",
    ),
    400: invalid,
    401: denied,
    404: missing,
    409: errorResponse("The service runs no image of its own yet, or is a kind that can't be scanned."),
  },
});

/** API tokens are not people, so an Action started by one has no actor to show. */
const actorEmailOf = (principal: ReturnType<typeof requirePrincipal>) =>
  principal.kind === "session" ? principal.user.email : undefined;

export const feature: Feature = {
  register(app, deps) {
    app.openapi(getRoute, async (c) => {
      const { project, service } = c.req.valid("param");
      return c.json(await readVulnerabilities(deps, { projectName: project, serviceName: service }), 200);
    });

    app.openapi(getScanRoute, (c) => {
      const { project, service, scan } = c.req.valid("param");
      return c.json(readScan(deps, { projectName: project, serviceName: service }, scan), 200);
    });

    app.openapi(scanRoute, (c) => {
      const { project, service } = c.req.valid("param");
      const action = enqueueScan(
        deps,
        { projectName: project, serviceName: service },
        actorEmailOf(requirePrincipal(c)),
      );
      return c.json(toActionEntry(action), 202);
    });
  },
};
