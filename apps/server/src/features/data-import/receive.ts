import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { MAX_IMPORT_UPLOAD_BYTES } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { AppError, badRequest, conflict } from "../../core/errors";
import { freeBytes, SPACE_MARGIN_BYTES } from "../backups/run";

/** A file on its way in, as the body of a request. */
export interface Upload {
  body: ReadableStream<Uint8Array> | null;
  /** What the sender says it weighs. Only used to refuse early: the body is counted as it comes in. */
  declaredBytes: number | undefined;
}

const tooLarge = () => new AppError(413, "upload_too_large", "This file is larger than the panel accepts.");
const noRoom = () =>
  conflict("disk_full", "This server does not have enough free disk space to receive this file.");
const empty = () => badRequest("upload_empty", "The upload was empty.");

/** Asked before a byte is read, so that a file that cannot fit is refused while it is still whole. */
export async function assertUploadFits(
  deps: Pick<AppDeps, "config">,
  { body, declaredBytes = 0 }: Upload,
): Promise<void> {
  if (declaredBytes > MAX_IMPORT_UPLOAD_BYTES) {
    throw tooLarge();
  }
  if (body === null) {
    throw empty();
  }
  if ((await freeBytes(deps.config.dataDir)) < declaredBytes + SPACE_MARGIN_BYTES) {
    throw noRoom();
  }
}

class TooManyBytes extends Error {}

/** Writes the body to `folder`, and cuts off a sender that goes over the limit whatever it declared. */
export async function receiveFile(
  { body }: Upload,
  folder: string,
  maxBytes: number = MAX_IMPORT_UPLOAD_BYTES,
): Promise<string> {
  const file = join(folder, "upload");
  let written = 0;
  try {
    await pipeline(
      Readable.fromWeb(body as WebReadableStream<Uint8Array>),
      new Transform({
        transform(chunk: Buffer, _encoding, done) {
          written += chunk.length;
          done(written > maxBytes ? new TooManyBytes() : null, chunk);
        },
      }),
      createWriteStream(file, { mode: 0o600, flags: "wx" }),
    );
  } catch (error) {
    if (error instanceof TooManyBytes) {
      throw tooLarge();
    }
    throw (error as NodeJS.ErrnoException).code === "ENOSPC" ? noRoom() : error;
  }
  if (written === 0) {
    throw empty();
  }
  return file;
}
