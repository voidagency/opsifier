import { readdir } from "node:fs/promises";

const SLASH = Buffer.from("/");

/**
 * The names in a folder, with a character for each byte of them. An application's files can have names
 * that are no text, as those of an old server often do, and that would lead to no file once read as text.
 * As many buffers would hold them as well, and take ten times the memory.
 */
export const namesIn = (folder: string | Buffer): Promise<string[]> =>
  readdir(folder, { encoding: "latin1" });

/** What has that name in a folder: one of `namesIn`, or its bytes. */
export const childOf = (folder: string | Buffer, name: string | Buffer): Buffer =>
  Buffer.concat([
    typeof folder === "string" ? Buffer.from(folder) : folder,
    SLASH,
    typeof name === "string" ? Buffer.from(name, "latin1") : name,
  ]);

/** A path for a person to read, on one line, whatever its bytes are. */
export const shownPath = (path: Buffer): string => path.toString("utf8").replace(/\p{Cc}/gu, "?");

/** Null for what has gone since it was listed. An application goes on with its files while they are read. */
export const ifStillThere = <T>(step: Promise<T>): Promise<T | null> =>
  step.catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  });
