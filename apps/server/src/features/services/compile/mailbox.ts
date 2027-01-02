import { join } from "node:path";
import {
  MAILBOX_PORT,
  MAILBOX_PORTS,
  MAX_HELD_BYTES,
  MAX_HELD_MESSAGES,
  MAX_MESSAGE_BYTES,
} from "@opsifier/contract";
import { CATCHER_PROGRAM } from "../../mailbox/program";
import { MAILBOX_DATA_PATH, type StoredMailbox } from "../../mailbox/spec";
import type { ContainerMount, MountFile } from "./mounts";

const PROGRAM_PATH = "/opsifier/catcher.mjs";
const NANOS_PER_SECOND = 1_000_000_000;

/**
 * Whether it takes mail. A new one has to before the one it replaces goes: for as long as none runs, the names
 * it answers to lead to the real mail servers again, and what is sent there leaves.
 */
const HEALTH = {
  Test: [
    "CMD",
    "node",
    "-e",
    `require("node:net").connect(${MAILBOX_PORT}, "127.0.0.1").on("connect", () => process.exit(0)).on("error", () => process.exit(1))`,
  ],
  Interval: 60 * NANOS_PER_SECOND,
  Timeout: 10 * NANOS_PER_SECOND,
  Retries: 3,
  StartPeriod: 60 * NANOS_PER_SECOND,
  StartInterval: 1 * NANOS_PER_SECOND,
};

export interface CompiledMailbox {
  /** In place of what the image would start, which is the panel. */
  container: Record<string, unknown>;
  env: string[];
  mounts: ContainerMount[];
  files: MountFile[];
  /** What it answers to on its project's network, besides its own names. */
  aliases: string[];
}

/** A mailbox runs its own program in the image of the panel, which every server has. */
export function compileMailbox(mailbox: StoredMailbox | null, directory: string): CompiledMailbox {
  if (mailbox === null) {
    return { container: {}, env: [], mounts: [], files: [], aliases: [] };
  }
  const program = join(directory, "files", "mailbox-catcher.mjs");
  return {
    container: {
      Command: ["node", PROGRAM_PATH],
      Args: [],
      // In place of the image's, which asks for the panel.
      Healthcheck: HEALTH,
    },
    env: [
      `MAILBOX_FOLDER=${MAILBOX_DATA_PATH}`,
      `MAILBOX_PORTS=${MAILBOX_PORTS.join(",")}`,
      `MAILBOX_MAX_MESSAGES=${MAX_HELD_MESSAGES}`,
      `MAILBOX_MAX_BYTES=${MAX_HELD_BYTES}`,
      `MAILBOX_MAX_MESSAGE_BYTES=${MAX_MESSAGE_BYTES}`,
    ],
    mounts: [{ Type: "bind", Source: program, Target: PROGRAM_PATH, ReadOnly: true }],
    files: [{ path: program, content: CATCHER_PROGRAM, mode: 0o644 }],
    aliases: mailbox.hosts,
  };
}
