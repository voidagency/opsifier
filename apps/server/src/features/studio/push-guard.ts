/**
 * What a push asks for, read from the start of its request before any of it goes on: the branches and
 * tags it would move come first, in clear, then the files. The Studio lets a project that works on a
 * branch of its own move that branch and nothing else, whatever its agent was asked or read somewhere.
 *
 * https://git-scm.com/docs/pack-protocol#_reference_update_request_and_packfile_transfer
 */

const BRANCHES = "refs/heads/";
/** A project moves one branch at a time: a request that names thousands is no push of the Studio's. */
const MAX_HEAD_BYTES = 64 * 1024;
const COMMAND = /^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) (\S+)$/;
/** One packet of an answer sent beside git's own messages carries this much at most. */
const MAX_BAND_BYTES = 65_515;

export interface PushCommand {
  ref: string;
  /** It takes the branch or the tag away. */
  deletes: boolean;
}

export interface PushHead {
  commands: PushCommand[];
  capabilities: string[];
}

/** Why a push goes no further, or null for one that may. */
export type PushProblem =
  | "unreadable"
  /** Signed: what it moves is said in another way. */
  | "signed"
  /** It carries orders for the host, which can open a merge request and merge it. */
  | "options"
  /** It moves something else than the project's branch. */
  | "branch"
  /** It takes that branch away. */
  | "deletion";

const size = (bytes: Uint8Array): number => bytes.byteLength;

/**
 * The commands in what came so far. Null while the end of them has not come; `unreadable` for what no
 * push of git's starts with.
 */
export function readPushHead(bytes: Buffer): PushHead | "unreadable" | "signed" | null {
  const head: PushHead = { commands: [], capabilities: [] };
  let at = 0;
  for (;;) {
    if (bytes.length < at + 4) {
      return null;
    }
    const length = bytes.toString("latin1", at, at + 4);
    if (!/^[0-9a-f]{4}$/i.test(length)) {
      return "unreadable";
    }
    const end = at + Number.parseInt(length, 16);
    if (end === at) {
      return head;
    }
    if (end <= at + 4) {
      return "unreadable";
    }
    if (bytes.length < end) {
      return null;
    }
    const [command = "", ...asked] = bytes.toString("utf8", at + 4, end).split("\0");
    if (command.startsWith("push-cert")) {
      return "signed";
    }
    // Git says them once, beside the first branch, and its server listens to them beside every one.
    head.capabilities.push(...asked.join(" ").trim().split(/\s+/).filter(Boolean));
    const said = command.replace(/\n$/, "");
    if (!/^shallow [0-9a-f]+$/.test(said)) {
      const [, , after, ref] = COMMAND.exec(said) ?? [];
      if (after === undefined || ref === undefined) {
        return "unreadable";
      }
      head.commands.push({ ref, deletes: /^0+$/.test(after) });
    }
    at = end;
  }
}

/** What keeps a push from going on, for a project that may move this branch only. */
export function problemOf(head: PushHead, branch: string): PushProblem | null {
  if (head.capabilities.some((asked) => asked.split("=", 1)[0] === "push-options")) {
    return "options";
  }
  if (head.commands.some(({ ref }) => ref !== `${BRANCHES}${branch}`)) {
    return "branch";
  }
  return head.commands.some(({ deletes }) => deletes) ? "deletion" : null;
}

const packet = (...parts: Array<string | Uint8Array>): Buffer => {
  const body = Buffer.concat(
    parts.map((part) => (typeof part === "string" ? Buffer.from(part, "utf8") : part)),
  );
  return Buffer.concat([Buffer.from((body.length + 4).toString(16).padStart(4, "0"), "latin1"), body]);
};
const FLUSH = Buffer.from("0000", "latin1");

/**
 * The answer git gives for a push whose every change was refused, so that whoever pushed reads why, next
 * to each branch and in a line of its own. Null when the request asked for no report.
 */
export function refusalReport(head: PushHead, reason: string, said: string): Buffer | null {
  const { capabilities, commands } = head;
  if (!capabilities.includes("report-status") && !capabilities.includes("report-status-v2")) {
    return null;
  }
  const report = Buffer.concat([
    packet("unpack ok\n"),
    ...commands.map(({ ref }) => packet(`ng ${ref} ${reason}\n`)),
    FLUSH,
  ]);
  if (!capabilities.includes("side-band-64k")) {
    return report;
  }
  const bands: Buffer[] = [packet("\u0002", `${said}\n`)];
  for (let at = 0; at < report.length; at += MAX_BAND_BYTES) {
    bands.push(packet("\u0001", report.subarray(at, at + MAX_BAND_BYTES)));
  }
  return Buffer.concat([...bands, FLUSH]);
}

export interface OpenedPush {
  head: PushHead | null;
  problem: PushProblem | null;
  /** The whole request again, as it came. */
  body: ReadableStream<Uint8Array>;
  /** Lets the rest of the request come, and drops it: git reads its answer once it has sent it all. */
  drop: () => Promise<void>;
}

/** Reads the start of a push, and gives back the whole of it to send on. */
export async function openPush(
  request: ReadableStream<Uint8Array> | null,
  branch: string,
): Promise<OpenedPush> {
  const reader = (request ?? new Blob([]).stream()).getReader();
  const chunks: Uint8Array[] = [];
  let read = 0;
  let found: ReturnType<typeof readPushHead> = null;
  while (found === null) {
    const { done, value } = await reader.read();
    if (done || read > MAX_HEAD_BYTES) {
      found = "unreadable";
      break;
    }
    chunks.push(value);
    read += size(value);
    found = readPushHead(Buffer.concat(chunks));
  }
  const head = typeof found === "string" ? null : found;
  return {
    head,
    problem: typeof found === "string" ? found : problemOf(found, branch),
    body: new ReadableStream<Uint8Array>({
      async pull(controller) {
        const kept = chunks.shift();
        if (kept !== undefined) {
          controller.enqueue(kept);
          return;
        }
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
        } else {
          controller.enqueue(value);
        }
      },
      cancel: (reason) => reader.cancel(reason),
    }),
    drop: async () => {
      chunks.length = 0;
      while (!(await reader.read()).done) {
        // Nothing is kept of it.
      }
    },
  };
}
