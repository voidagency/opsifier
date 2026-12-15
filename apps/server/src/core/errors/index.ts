import type { HttpBindings } from "@hono/node-server";
import type { ApiError } from "@opsifier/contract";
import type { Context, ErrorHandler, NotFoundHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Logger } from "pino";
import type { $ZodIssue } from "zod/v4/core";
import { DockerUnsupportedError } from "../docker/driver";

type Fields = Record<string, string>;
type Params = Record<string, string | number>;

/** Every failure a route deliberately reports. Anything else becomes a 500 with no detail. */
export class AppError extends Error {
  override readonly name = "AppError";

  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
    readonly fields?: Fields,
    readonly headers?: Record<string, string>,
    /** Values the client's translation of `code` can use. */
    readonly params?: Params,
  ) {
    super(message);
  }
}

export const badRequest = (code: string, message: string, fields?: Fields, params?: Params) =>
  new AppError(400, code, message, fields, undefined, params);
export const unauthorized = (code: string, message: string, fields?: Fields) =>
  new AppError(401, code, message, fields);
export const forbidden = (code: string, message: string, fields?: Fields) =>
  new AppError(403, code, message, fields);
export const notFound = (message = "Not found.") => new AppError(404, "not_found", message);
export const conflict = (code: string, message: string, fields?: Fields, params?: Params) =>
  new AppError(409, code, message, fields, undefined, params);

/** « 45 s », « 12 min »: rounded up, so that the wait is over by then. */
function describeWait(seconds: number): string {
  return seconds < 60 ? `${seconds} s` : `${Math.ceil(seconds / 60)} min`;
}

export const tooManyRequests = (retryAfterSeconds: number) => {
  const wait = describeWait(retryAfterSeconds);
  return new AppError(
    429,
    "rate_limited",
    `Too many attempts. Try again in ${wait}.`,
    undefined,
    { "Retry-After": String(retryAfterSeconds) },
    { wait },
  );
};

export const serviceUnavailable = (code: string, message: string) => new AppError(503, code, message);

export function errorBody(code: string, message: string, fields?: Fields, params?: Params): ApiError {
  return {
    error: {
      code,
      message,
      ...(fields === undefined ? {} : { fields }),
      ...(params === undefined ? {} : { params }),
    },
  };
}

type Issue = Pick<$ZodIssue, "path" | "message" | "code"> & { keys?: readonly string[] };

/** A missing value reads "expected string, received undefined" by default, which no form should show. */
function issueMessage(issue: Issue): string {
  return issue.code === "invalid_type" && issue.message.endsWith("received undefined")
    ? "Required"
    : issue.message;
}

/** Maps Zod issues to `{ "a.b": "message" }`, keeping the first message for each field. */
export function issuesToFields(issues: readonly Issue[]): Fields {
  const fields: Fields = {};
  const add = (path: readonly PropertyKey[], message: string) => {
    const key = path.map(String).join(".");
    if (key !== "" && fields[key] === undefined) {
      fields[key] = message;
    }
  };
  for (const issue of issues) {
    if (issue.code === "unrecognized_keys") {
      // Each key gets its own entry, so the answer says exactly which ones were not expected.
      for (const key of issue.keys ?? []) {
        add([...issue.path, key], "Not a field this request accepts");
      }
    } else {
      add(issue.path, issueMessage(issue));
    }
  }
  return fields;
}

export function validationResponse(c: Context, issues: readonly Issue[]): Response {
  const [first] = issues;
  const fields = issuesToFields(issues);
  // A body that is not an object at all has no field to attach the message to.
  const message =
    Object.keys(fields).length === 0 && first !== undefined ? first.message : "Some fields need attention.";
  return c.json(errorBody("validation_failed", message, fields), 400);
}

/** The `defaultHook` of every route: a failed validation is always a 400 with `fields`. */
export function validationHook(
  result: { success: true } | { success: false; error: { issues: readonly Issue[] } },
  c: Context,
): Response | undefined {
  return result.success ? undefined : validationResponse(c, result.error.issues);
}

const httpExceptionCodes: Partial<Record<number, string>> = {
  400: "bad_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  405: "method_not_allowed",
  413: "payload_too_large",
  415: "unsupported_media_type",
  429: "rate_limited",
};

/** Whoever sent this request left before all of it was here, as when an upload is stopped. */
function senderLeft(error: Error, env: Partial<HttpBindings> | undefined): boolean {
  return (error as NodeJS.ErrnoException).code === "ECONNRESET" && env?.incoming?.complete === false;
}

export function createErrorHandler(logger: Logger): ErrorHandler {
  return (error, c) => {
    if (error instanceof AppError) {
      for (const [name, value] of Object.entries(error.headers ?? {})) {
        c.header(name, value);
      }
      return c.json(errorBody(error.code, error.message, error.fields, error.params), error.status);
    }
    if (error instanceof DockerUnsupportedError) {
      return c.json(errorBody("docker_unsupported", error.message), 503);
    }
    if (error instanceof HTTPException) {
      const code = httpExceptionCodes[error.status] ?? "http_error";
      return c.json(errorBody(code, error.message || "The request could not be processed."), error.status);
    }
    if (senderLeft(error, c.env)) {
      // Nobody is there to read this. It says in the log that nothing went wrong here.
      return c.json(errorBody("request_interrupted", "The request stopped before its end."), 400);
    }
    logger.error({ err: error, method: c.req.method, path: c.req.path }, "Unhandled error");
    return c.json(errorBody("internal_error", "Something went wrong on the server."), 500);
  };
}

export const notFoundHandler: NotFoundHandler = (c) => c.json(errorBody("not_found", "Not found."), 404);
