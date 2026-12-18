import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, parse, sep } from "node:path";
import { ClientError } from "@opsifier/client";
import { sizeText } from "./format";
import { type Packed, packFolder } from "./pack";
import { type CommandContext, usage } from "./shared";

/** Packs a folder of this machine for the panel, or says why it is not one to send. */

/** True when `folder` is `inner` itself or holds it. */
const holds = (folder: string, inner: string) => inner === folder || inner.startsWith(`${folder}${sep}`);

export interface SendOptions {
  /** The most the panel takes in, once packed. */
  maxBytes: number;
  /** Names left out wherever they are, whatever the ignore files say. */
  leaveOut?: readonly string[];
}

/** A home folder, the root, or anything above this command line's own keys is never a project. */
export async function assertProjectFolder(context: CommandContext, folder: string): Promise<void> {
  const info = await stat(folder).catch(() => undefined);
  if (info?.isDirectory() !== true) {
    throw usage(context.t("usage.notAFolder", { folder }));
  }
  if (
    folder === homedir() ||
    folder === parse(folder).root ||
    holds(folder, dirname(context.credentialsFile))
  ) {
    throw usage(context.t("push.notAProject", { folder }));
  }
}

/** Files that may hold secrets stop it, unless `--include-secrets` says to send them as well. */
export async function packToSend(
  context: CommandContext,
  folder: string,
  { maxBytes, leaveOut }: SendOptions,
): Promise<Packed> {
  const { t } = context;
  await assertProjectFolder(context, folder);
  const packed = await packFolder(folder, {
    signal: context.signal,
    exclude: [context.credentialsFile],
    leaveOut,
    env: context.env,
  });
  if (packed.files === 0) {
    throw usage(t("push.empty", { folder }));
  }
  if (packed.secrets.length > 0) {
    if (context.flags["include-secrets"] !== true) {
      throw new ClientError(
        "confirmation_required",
        t("push.secretsRefused", { paths: packed.secrets.join(", ") }),
      );
    }
    context.warn(t("push.secretsIncluded", { paths: packed.secrets.join(", ") }));
  }
  if (packed.archive.length > maxBytes) {
    throw usage(t("push.tooLarge", { size: sizeText(packed.archive.length), max: sizeText(maxBytes) }));
  }
  if (packed.skipped.length > 0) {
    context.warn(t("push.skipped", { paths: packed.skipped.join(", ") }));
  }
  if (context.mode === "text") {
    context.print(
      t("push.packed", {
        files: packed.files,
        size: sizeText(packed.bytes),
        compressed: sizeText(packed.archive.length),
        folder,
      }),
    );
  }
  return packed;
}
