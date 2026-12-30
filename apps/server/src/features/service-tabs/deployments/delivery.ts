import { AppError, badRequest } from "../../../core/errors";

/** What a Git host sends when something is pushed, whatever is then done about it. */

/** GitHub caps a delivery at 25 MB. */
const MAX_HOOK_BYTES = 26 * 1024 * 1024;

export async function readDelivery(request: Request): Promise<Buffer> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_HOOK_BYTES) {
    throw new AppError(413, "payload_too_large", "The request body is too large.");
  }
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = (await reader?.read()) ?? { done: true, value: undefined };
    if (done) {
      break;
    }
    total += value.length;
    if (total > MAX_HOOK_BYTES) {
      throw new AppError(413, "payload_too_large", "The request body is too large.");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export interface PushPayload {
  ref?: unknown;
  deleted?: unknown;
  after?: unknown;
  repository?: Record<string, unknown> | null;
  sender?: { login?: unknown } | null;
}

export function invalidDelivery(): AppError {
  return badRequest("invalid_delivery", "This delivery is not a push the panel can read.");
}

/** GitHub's hook settings offer JSON or a form field holding the same JSON. */
export function parsePayload(body: Buffer, contentType: string | undefined): PushPayload {
  const text = body.toString("utf8");
  const json = contentType?.includes("application/x-www-form-urlencoded")
    ? new URLSearchParams(text).get("payload")
    : text;
  try {
    const parsed: unknown = JSON.parse(json ?? "");
    if (typeof parsed !== "object" || parsed === null) {
      throw invalidDelivery();
    }
    return parsed as PushPayload;
  } catch {
    throw invalidDelivery();
  }
}
