import { createRoute } from "@hono/zod-openapi";
import { linkRequest, reviewReport, reviewRequest, reviewRow } from "@opsifier/contract";
import { requirePrincipal } from "../../core/auth";
import type { Feature } from "../../core/context";
import { forbidden } from "../../core/errors";
import { errorResponse, jsonBody, jsonResponse } from "../../core/openapi";
import { delivery } from "./delivery";
import { selectQueue } from "./queue";
import { applyLink, resolver } from "./targets";

const errors = {
  400: errorResponse("Invalid request."),
  401: errorResponse("Sign in."),
  403: errorResponse("Administrator session required."),
};
const review = createRoute({
  method: "post",
  path: "/api/v1/maintenance/review",
  tags: ["Maintenance"],
  request: { body: jsonBody(reviewRequest) },
  responses: { 200: jsonResponse(reviewReport, "Read-only review."), ...errors },
});
const link = createRoute({
  method: "post",
  path: "/api/v1/maintenance/link",
  tags: ["Maintenance"],
  request: { body: jsonBody(linkRequest) },
  responses: {
    200: jsonResponse(reviewRow, "Target after linking."),
    409: errorResponse("Stale review."),
    ...errors,
  },
});
export const registerReview: Feature["register"] = (app, d) => {
  app.openapi(review, (c) => {
    const p = requirePrincipal(c);
    if (p.kind !== "session") throw forbidden("session_required", "Sign in as a person.");
    const input = c.req.valid("json");
    const resolve = resolver(d, p.user.id);
    if (input.op === "queue") return c.json(selectQueue(d, input, resolve), 200);
    if (input.op === "delivery")
      return c.json({ rows: input.rows.map((row) => delivery(d, row, resolve(row))) }, 200);
    return c.json({ rows: input.rows.map((row) => resolve(row)) }, 200);
  });
  app.openapi(link, (c) => {
    const p = requirePrincipal(c);
    if (p.kind !== "session") throw forbidden("session_required", "Sign in as a person.");
    return c.json(applyLink(d, p.user.id, p.user.email, c.req.valid("json")), 200);
  });
};
