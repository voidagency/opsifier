import type { ImageProblem } from "@opsifier/contract";
import { AppError } from "../../core/errors";
import { ToolNotFoundError } from "../../core/tools";

/**
 * Why a build, or anything else an image goes through, did not go as asked. It crosses the link between two
 * servers as any other error does, and is kept with the build: `code` is what the interface has words for.
 */
export const failure = (code: string, message: string, params?: Record<string, string | number>): AppError =>
  new AppError(409, code, message, undefined, undefined, params);

export const OUT_OF_MEMORY = "The build needed more memory than the server's builder may take.";

/** Whatever stopped it, the image is the last thing to look at. */
export const builderStopped = (): AppError =>
  failure("builder_stopped", "This server's builder stopped while it was building this image.");

export function problemOf(error: unknown): ImageProblem {
  if (error instanceof AppError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.params === undefined ? {} : { params: error.params }),
    };
  }
  if (error instanceof ToolNotFoundError) {
    return { code: "tool_missing", message: error.message, params: { tool: error.command } };
  }
  return { code: "internal", message: error instanceof Error ? error.message : String(error) };
}

/** The same as something to throw, for what has to be told apart further on. Anything unforeseen stays as it is. */
export function asFailure(error: unknown): unknown {
  if (error instanceof ToolNotFoundError) {
    const { code, message, params } = problemOf(error);
    return failure(code, message, params);
  }
  return error;
}
