import { chmod, open, rm, stat } from "node:fs/promises";
import { MAX_TEST_SUITE_BYTES, type UploadedSuite } from "@opsifier/contract";
import { nanoid } from "nanoid";
import type { AppDeps } from "../../../core/context";
import { AppError, badRequest, notFound } from "../../../core/errors";
import { makeWorkDir } from "../../backups/run";
import { assertUploadFits, receiveFile, type Upload } from "../../data-import/receive";
import type { ServiceTarget } from "../../services/service";

/** How long a suite that was sent waits for the run it was sent for. */
const WAIT_MS = 30 * 60_000;
/** Suites one service may have waiting. A sender that never starts its run can't fill the disk. */
const MAX_WAITING = 5;
const GZIP_MAGIC = [0x1f, 0x8b];

/** A suite sent for one run, on this server until that run is over. */
export interface SentSuite {
  id: string;
  target: ServiceTarget;
  file: string;
  sizeBytes: number;
  /** Takes the file back. Safe to call twice. */
  discard: () => Promise<void>;
}

interface Waiting extends SentSuite {
  timer: NodeJS.Timeout;
}

/** Nothing of it outlives the panel: its files are in the folder that is emptied at each start. */
const waiting = new WeakMap<AppDeps, Map<string, Waiting>>();

function waitingFor(deps: AppDeps): Map<string, Waiting> {
  let suites = waiting.get(deps);
  if (suites === undefined) {
    suites = new Map();
    waiting.set(deps, suites);
  }
  return suites;
}

const isSame = (one: ServiceTarget, other: ServiceTarget): boolean =>
  one.projectName === other.projectName && one.serviceName === other.serviceName;

async function isGzip(path: string): Promise<boolean> {
  const file = await open(path, "r");
  try {
    const { buffer } = await file.read(Buffer.alloc(GZIP_MAGIC.length), 0, GZIP_MAGIC.length, 0);
    return GZIP_MAGIC.every((byte, index) => buffer[index] === byte);
  } finally {
    await file.close();
  }
}

/** Receives a packed suite. It is never unpacked here: that happens in the container that runs it. */
export async function receiveSuite(
  deps: AppDeps,
  target: ServiceTarget,
  upload: Upload,
): Promise<UploadedSuite> {
  if ((upload.declaredBytes ?? 0) > MAX_TEST_SUITE_BYTES) {
    throw new AppError(413, "upload_too_large", "This suite is larger than the panel accepts.");
  }
  await assertUploadFits(deps, upload);
  const folder = await makeWorkDir(deps);
  const discard = () =>
    rm(folder, { recursive: true, force: true }).catch((error: unknown) => {
      deps.logger.warn({ err: error, folder }, "Could not remove a suite that was sent");
    });
  try {
    const file = await receiveFile(upload, folder, MAX_TEST_SUITE_BYTES);
    if (!(await isGzip(file))) {
      throw badRequest("not_an_archive", "Send the suite as a tar file compressed with gzip.");
    }
    // The tests run as another user than the panel's. Nobody else on the server can enter the folder.
    await chmod(file, 0o644);
    const suites = waitingFor(deps);
    const others = [...suites.values()].filter((suite) => isSame(suite.target, target));
    for (const oldest of others.slice(0, Math.max(0, others.length - MAX_WAITING + 1))) {
      forget(deps, oldest.id);
      await oldest.discard();
    }
    const id = nanoid();
    const { size } = await stat(file);
    const timer = setTimeout(() => {
      forget(deps, id);
      void discard();
    }, WAIT_MS);
    timer.unref();
    suites.set(id, { id, target, file, sizeBytes: size, discard, timer });
    return { id, sizeBytes: size, expiresAt: new Date(deps.now() + WAIT_MS).toISOString() };
  } catch (error) {
    await discard();
    throw error;
  }
}

function forget(deps: AppDeps, id: string): void {
  const suites = waitingFor(deps);
  clearTimeout(suites.get(id)?.timer);
  suites.delete(id);
}

/** The suite a run names, which no other run can name after it. */
export function takeSuite(deps: AppDeps, target: ServiceTarget, id: string): SentSuite {
  const suite = waitingFor(deps).get(id);
  if (suite === undefined || !isSame(suite.target, target)) {
    throw notFound("The suite that was sent is no longer there. Send it again.");
  }
  forget(deps, id);
  return suite;
}
