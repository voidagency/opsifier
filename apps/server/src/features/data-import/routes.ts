import { createRoute, z } from "@hono/zod-openapi";
import {
  actionEntry,
  importFilesRequest,
  importOptions,
  importSqlRequest,
  servicePath,
  uploadFilesQuery,
  uploadSqlQuery,
} from "@opsifier/contract";
import type { Context } from "hono";
import { toActionEntry } from "../../core/actions";
import { requirePrincipal } from "../../core/auth";
import type { AppDeps, AppEnv, Feature } from "../../core/context";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { requestAccess } from "../access/guard";
import type { Upload } from "./receive";
import {
  getImportOptions,
  importStoredFiles,
  importStoredSql,
  importUploadedFiles,
  importUploadedSql,
  type Requester,
} from "./service";

const BASE = "/api/v1/projects/{project}/services/{service}/import";
const tags = ["Import"];
const denied = errorResponse("Not signed in.");
const missing = errorResponse("No such service.");
const refused = errorResponse("The service is not in a state that allows this, or the server is full.");
const accepted = jsonResponse(actionEntry, "The Action doing the work.");
const reachRefused = errorResponse(
  "The service reaches the server, and only an administrator can import into it.",
);
const tooLarge = errorResponse("The file is larger than the panel accepts.");

const fileBody = {
  required: true,
  content: {
    "application/octet-stream": { schema: z.string().openapi({ type: "string", format: "binary" }) },
  },
};

const getRoute = createRoute({
  method: "get",
  path: BASE,
  tags,
  description: "What can be brought into this service from a file made elsewhere.",
  request: { params: servicePath },
  responses: {
    200: jsonResponse(importOptions, "What this service takes, and how."),
    400: errorResponse("The request failed validation."),
    401: denied,
    404: missing,
  },
});

const uploadSqlRoute = createRoute({
  method: "post",
  path: `${BASE}/sql/upload`,
  tags,
  description:
    "Runs a SQL file in one of the databases of a Postgres, MySQL or MariaDB service. The request body is the file itself, plain or compressed with gzip. A safety backup is taken first, and the data is put back if the file fails.",
  request: { params: servicePath, query: uploadSqlQuery, body: fileBody },
  responses: {
    202: accepted,
    400: errorResponse("The request failed validation, or the file is not SQL."),
    401: denied,
    403: reachRefused,
    404: missing,
    409: refused,
    413: tooLarge,
  },
});

const storedSqlRoute = createRoute({
  method: "post",
  path: `${BASE}/sql`,
  tags,
  description:
    "The same with a file that is already at a storage provider. Administrators only: every project's files are there.",
  request: { params: servicePath, body: jsonBody(importSqlRequest) },
  responses: {
    202: accepted,
    400: errorResponse("The request failed validation."),
    401: denied,
    403: errorResponse("Only an administrator can name a file at a storage provider."),
    404: missing,
    409: refused,
  },
});

const uploadFilesRoute = createRoute({
  method: "post",
  path: `${BASE}/files/upload`,
  tags,
  description:
    "Unpacks an archive into one of the volumes an app is deployed with, next to what is there. The request body is the archive itself: zip, tar, 7z or rar. The service keeps running, and its own container writes the files, as the owner of the folder they go into.",
  request: { params: servicePath, query: uploadFilesQuery, body: fileBody },
  responses: {
    202: accepted,
    400: errorResponse("The request failed validation."),
    401: denied,
    403: reachRefused,
    404: missing,
    409: refused,
    413: tooLarge,
  },
});

const storedFilesRoute = createRoute({
  method: "post",
  path: `${BASE}/files`,
  tags,
  description:
    "The same with an archive that is already at a storage provider. Administrators only: every project's files are there.",
  request: { params: servicePath, body: jsonBody(importFilesRequest) },
  responses: {
    202: accepted,
    400: errorResponse("The request failed validation."),
    401: denied,
    403: errorResponse("Only an administrator can name a file at a storage provider."),
    404: missing,
    409: refused,
  },
});

const target = (params: { project: string; service: string }) => ({
  projectName: params.project,
  serviceName: params.service,
});

const requesterOf = (deps: AppDeps, c: Context<AppEnv>): Requester => {
  const principal = requirePrincipal(c);
  return {
    access: requestAccess(deps, c),
    actorEmail: principal.kind === "session" ? principal.user.email : undefined,
  };
};

const uploadOf = (c: Context<AppEnv>): Upload => {
  const length = c.req.header("content-length");
  return { body: c.req.raw.body, declaredBytes: length === undefined ? undefined : Number(length) };
};

export const feature: Feature = {
  // A file is far larger than the API's general limit, and is counted as it comes in.
  readsOwnBody: (path) => /\/import\/(?:sql|files)\/upload$/.test(path),

  register(app, deps) {
    app.openapi(getRoute, (c) =>
      c.json(getImportOptions(deps, target(c.req.valid("param")), requestAccess(deps, c)), 200),
    );

    app.openapi(uploadSqlRoute, async (c) =>
      c.json(
        toActionEntry(
          await importUploadedSql(
            deps,
            target(c.req.valid("param")),
            c.req.valid("query"),
            uploadOf(c),
            requesterOf(deps, c),
          ),
        ),
        202,
      ),
    );

    app.openapi(storedSqlRoute, async (c) =>
      c.json(
        toActionEntry(
          await importStoredSql(
            deps,
            target(c.req.valid("param")),
            c.req.valid("json"),
            requesterOf(deps, c),
          ),
        ),
        202,
      ),
    );

    app.openapi(uploadFilesRoute, async (c) =>
      c.json(
        toActionEntry(
          await importUploadedFiles(
            deps,
            target(c.req.valid("param")),
            c.req.valid("query"),
            uploadOf(c),
            requesterOf(deps, c),
          ),
        ),
        202,
      ),
    );

    app.openapi(storedFilesRoute, async (c) =>
      c.json(
        toActionEntry(
          await importStoredFiles(
            deps,
            target(c.req.valid("param")),
            c.req.valid("json"),
            requesterOf(deps, c),
          ),
        ),
        202,
      ),
    );
  },
};
