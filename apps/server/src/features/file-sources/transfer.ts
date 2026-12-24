import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough, Transform } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import type { FileSourceSettings } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import type { ToolResult } from "../../core/tools";
import { driveSession } from "../backups/exec-stream";
import { DUMP_TIMEOUT_MS } from "../backups/run";
import { knownHostLines } from "../known-hosts/service";
import { helperImage } from "../server/disk";
import { inheritedEnv } from "../service-tabs/source/build/environment";
import { explainFailure, NO_RULES, NOTHING_THERE, OUT_OF_VOLUME, SILENCE_SECONDS } from "./failures";
import { FILE_SOURCE_KEY_CONTEXT, KEY_WORDS, type TransferKind } from "./key";
import { deletionRules } from "./names";
import { MAX_LINE_CHARS, TransferReport, VOLUME_MOUNT } from "./report";

/** How long rsync gets to put away what it had begun, once the connection is over. */
const TIDY_MS = 10_000;
/** How long the connection may take to pass on the last of it, and to end, once this side is done. */
const LEAVE_MS = 5000;
const KEPT_LINES = 20;
/** What the other server's rsync has against a file. Since 3.2.3 it says so there, and not through this one. */
const THEIR_PROBLEM = /^rsync: /;

/** rsync's own ways of saying that it did all it could: some files refused, or gone in the meantime. */
const SOME_REFUSED = 23;
const SOME_GONE = 24;

/** Where the container keeps the rules of a deletion. */
const RULES = "/run/names";

export interface Transfer {
  settings: FileSourceSettings;
  sealedPrivateKey: string;
  kind: TransferKind;
  /** The volume's folder on this server, and whom what goes into it belongs to, as `uid:gid`. */
  volumeDirectory: string;
  owner: string;
  /** For a copy, the names it may delete, as a comparison gave them. Everything else that is here stays. */
  deletions: readonly string[];
  signal: AbortSignal;
  /** Told how much came in, which is mostly files. */
  onReceived?: (bytes: number) => void;
}

export interface TransferResult {
  report: TransferReport;
  /** Some files could not be read there or written here. The others were dealt with. */
  incomplete: boolean;
}

/**
 * What runs in the container. rsync speaks through two pipes to whatever it is told to reach the other
 * server with, and that is a shell that passes on what the container is sent and what it says: the
 * connection itself is the panel's. The folder is entered first and named no more, so nothing the app
 * does to its own folders meanwhile can lead the files anywhere else. The rules of a deletion come before
 * the first byte of the other server.
 */
const SCRIPT = `exec 3<&0 4>&1 1>&2 </dev/null
umask 022
making=$1 dir=${VOLUME_MOUNT}\${2:+/$2} rules=$3
shift 3
if [ "$rules" != 0 ]; then
  head -c "$rules" <&3 >${RULES} && [ "$(wc -c <${RULES})" -eq "$rules" ] || exit ${NO_RULES}
fi
if [ "$making" = yes ]; then
  mkdir -p -- "$dir" || exit ${NOTHING_THERE}
elif [ ! -d "$dir" ]; then
  dir=/run/nothing
  mkdir "$dir" || exit ${NOTHING_THERE}
fi
cd "$dir" || exit ${NOTHING_THERE}
case $(pwd -P)/ in
  ${VOLUME_MOUNT}/* | /run/nothing/) ;;
  *) exit ${OUT_OF_VOLUME} ;;
esac
exec nice rsync "$@" source: .`;

/** The other end of rsync's pipes. It is over when the other server has said all it had to. */
const BRIDGE = "sh -c 'exec 5<&0; cat <&5 >&4 & exec cat <&3' bridge";

function rsyncArgs({ kind, settings, deletions }: Transfer): string[] {
  return [
    // Files and folders with their dates. Links, owners and special files stay where they are.
    "-rt",
    "--no-inc-recursive",
    // An app that runs as the owner of the folder can read all of it, and go on adding to it.
    "--chmod=Du+rwx,Fu+r",
    "--blocking-io",
    `--timeout=${SILENCE_SECONDS}`,
    "--stats",
    "--no-human-readable",
    "--out-format=%i %l %n",
    // Asked for in a comparison too, where nothing is deleted, or it could not say what is only here.
    ...(kind === "compare" ? ["--dry-run"] : []),
    ...(kind === "compare" || deletions.length > 0 ? ["--delete-after"] : []),
    // Whatever has that name, on either side: a link the app put here in place of the folder stays as well.
    ...settings.exclude.map((folder) => `--exclude=/${folder}`),
    // These names and no other: what the app writes during the copy isn't there either, and has to stay.
    ...(deletions.length > 0 ? ["--from0", `--filter=merge ${RULES}`, "--filter=P *"] : []),
    "-e",
    BRIDGE,
  ];
}

/** Everything ssh is given, in a folder of its own that goes with it. */
async function withKeyFiles<T>(
  deps: Pick<AppDeps, "config" | "secrets" | "db">,
  { settings, sealedPrivateKey, kind }: Transfer,
  run: (args: string[]) => Promise<T>,
): Promise<T> {
  const { host, port, user } = settings;
  const parent = join(deps.config.dataDir, "tmp");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(parent, "files-"));
  try {
    const key = join(dir, "key");
    const knownHosts = join(dir, "known_hosts");
    await writeFile(key, deps.secrets.unseal(sealedPrivateKey, FILE_SOURCE_KEY_CONTEXT), {
      mode: 0o600,
      flag: "wx",
    });
    // Empty for a host the registry does not know, which makes ssh refuse it.
    await writeFile(knownHosts, knownHostLines(deps, host, port), { mode: 0o600, flag: "wx" });
    const options = {
      BatchMode: "yes",
      IdentitiesOnly: "yes",
      PreferredAuthentications: "publickey",
      StrictHostKeyChecking: "yes",
      UserKnownHostsFile: `"${knownHosts}"`,
      GlobalKnownHostsFile: "/dev/null",
      UpdateHostKeys: "no",
      ClearAllForwardings: "yes",
      ConnectTimeout: "15",
      ServerAliveInterval: "15",
      ServerAliveCountMax: "4",
      LogLevel: "ERROR",
    };
    return await run([
      "-F",
      "/dev/null",
      "-T",
      "-i",
      key,
      ...Object.entries(options).flatMap(([name, value]) => ["-o", `${name}=${value}`]),
      "-l",
      user,
      "-p",
      String(port),
      "--",
      host,
      KEY_WORDS[kind],
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Compares a folder of another server with one of a volume, or copies it there. Two programs do it, with
 * the panel between them: `ssh`, which holds the key and reaches the other server, and rsync, in a
 * container that has the volume and nothing else, neither network nor right. So what another server
 * sends is only ever read by something that could do no more than write in that one volume.
 */
export async function transferFiles(deps: AppDeps, transfer: Transfer): Promise<TransferResult> {
  const { settings, kind, signal } = transfer;
  const image = await helperImage(deps);
  // Nothing is waited for from here to where a cancel is listened to.
  signal.throwIfAborted();
  if (image === null) {
    throw new Error("The panel can't tell which image it runs, and rsync runs from that one.");
  }

  const report = new TransferReport({ here: settings.volumeName, there: settings.host });
  const said: string[] = [];
  // Counted on its way, never listened to: the other server speaks first, and what it says has to wait here
  // for the container, which a listener would not let it do.
  const received = new Transform({
    transform(chunk: Buffer, _encoding, passOn) {
      transfer.onReceived?.(chunk.length);
      passOn(null, chunk);
    },
  });
  const rules = deletionRules(transfer.deletions);
  if (rules.length > 0) {
    received.push(rules);
  }
  const sent = new PassThrough();
  const leaving = new AbortController();
  const ending = new AbortController();
  // Without a connection rsync ends by itself, and takes away the file it was in the middle of.
  const onAbort = () => {
    leaving.abort();
    void sleep(TIDY_MS, undefined, { ref: false }).then(() => ending.abort());
  };
  const limit = AbortSignal.any([signal, AbortSignal.timeout(DUMP_TIMEOUT_MS)]);
  limit.addEventListener("abort", onAbort, { once: true });

  const connection = withKeyFiles(deps, transfer, (args) =>
    deps.tools.run({
      command: "ssh",
      args,
      env: inheritedEnv(),
      stdin: sent,
      stdout: received,
      signal: leaving.signal,
      onLine: (line) => {
        if (THEIR_PROBLEM.test(line)) {
          report.add(line);
        }
        said.push(line.slice(0, MAX_LINE_CHARS));
        if (said.length > KEPT_LINES) {
          said.shift();
        }
      },
    }),
  ).then(
    (result: ToolResult) => ({ exitCode: result.exitCode, error: null }),
    // One that was told to leave has nothing to say about why it did.
    (error: unknown) => ({ exitCode: null, error: leaving.signal.aborted ? null : error }),
  );
  // However it ended, nothing more comes from the connection, and nobody reads what it was still to be sent:
  // left there, that would hold up rsync's last words, and this with them.
  void connection.then(() => {
    received.end();
    sent.unpipe();
    sent.resume();
  });

  try {
    const session = await deps.docker.pipeHelper({
      image,
      command: [
        "sh",
        "-c",
        SCRIPT,
        "files",
        kind === "copy" ? "yes" : "no",
        settings.folder,
        String(rules.length),
        ...rsyncArgs(transfer),
      ],
      user: transfer.owner,
      env: ["LC_ALL=C.UTF-8"],
      binds: [`${transfer.volumeDirectory}:${VOLUME_MOUNT}${kind === "copy" ? "" : ":ro"}`],
    });
    // The other server may have stopped reading. It has a moment to take the last of it, and no more.
    void session
      .exited()
      .catch(() => null)
      .then(() => sleep(LEAVE_MS, undefined, { ref: false }))
      .then(() => leaving.abort());
    let exitCode: number | null;
    try {
      ({ exitCode } = await driveSession(session, {
        stdin: received,
        stdout: sent,
        onStderr: (line) => report.add(line),
        signal: ending.signal,
        timeoutMs: DUMP_TIMEOUT_MS + TIDY_MS,
      }));
    } finally {
      await session.terminate?.().catch(() => undefined);
    }
    sent.end();
    const over = await Promise.race([connection, sleep(LEAVE_MS, null, { ref: false })]);
    leaving.abort();
    signal.throwIfAborted();
    if (limit.aborted) {
      throw new Error("This was stopped after running for six hours. What was copied by then stays.");
    }
    if (over?.error !== undefined && over.error !== null) {
      throw over.error;
    }
    if (report.counts === null || ![0, SOME_REFUSED, SOME_GONE].includes(exitCode ?? -1)) {
      throw new Error(
        explainFailure({ exitCode, sshExitCode: over?.exitCode ?? null, said, report, settings }),
      );
    }
    return { report, incomplete: exitCode === SOME_REFUSED };
  } finally {
    limit.removeEventListener("abort", onAbort);
    leaving.abort();
    sent.end();
    await connection;
  }
}
