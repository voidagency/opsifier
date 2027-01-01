import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keyFile } from "./program";

/** What this machine lacks of what any Linux has, so that the program is tried on a Mac as well. */
const STAND_INS: Record<string, string> = {
  flock: `#!/usr/bin/perl
use Fcntl ':flock';
open(my $file, '>&=', $ARGV[1]) or exit 1;
exit(flock($file, LOCK_EX | LOCK_NB) ? 0 : 1);
`,
  sha256sum: `#!/bin/sh
exec shasum -a 256
`,
};

/** Ends all that a command started: it is told to once its time is up, and made to later. That takes this one along. */
const TIMEOUT = `#!/usr/bin/perl
exit 0 if $ARGV[0] eq '--version';
my (undef, $grace, $seconds, @command) = @ARGV;
setpgrp;
my $child = fork;
if (!$child) { exec @command; exit 127 }
my $late = 0;
$SIG{ALRM} = sub {
  kill 'KILL', 0 if $late;
  $late = 1;
  $SIG{TERM} = 'IGNORE';
  kill 'TERM', 0;
  alarm $grace;
};
alarm $seconds;
waitpid($child, 0);
exit($late ? 124 : $? & 127 ? 128 + ($? & 127) : $? >> 8);
`;

/** Where this machine has a tool, or null. */
const pathOf = (tool: string): string | null => {
  try {
    return execFileSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
};

export interface Ran {
  exitCode: number | null;
  said: string;
}

/** The server of a site elsewhere: a folder with the program in it, which runs as it would there. */
export class Elsewhere {
  readonly home = mkdtempSync(join(tmpdir(), "opsifier-elsewhere-"));
  readonly folder = join(this.home, "there");
  /** What the program writes down for itself. */
  readonly state = join(this.folder, "state");
  private readonly tools = join(this.home, "tools");
  private readonly running = new Set<ChildProcess>();

  constructor(private readonly shell = "sh") {
    mkdirSync(this.folder);
    mkdirSync(this.tools);
    for (const [name, script] of Object.entries(STAND_INS)) {
      if (pathOf(name) === null) {
        this.tool(name, script);
      }
    }
    // The program waits for seconds that a test does not have, between two questions and for a step to end by itself.
    this.tool(
      "sleep",
      `#!/bin/sh\nexec perl -e 'select undef, undef, undef, $ARGV[0] < 30 ? 0.01 : $ARGV[0]' "$1"\n`,
    );
    const timeout = pathOf("timeout") ?? this.tool("real-timeout", TIMEOUT);
    this.tool(
      "timeout",
      `#!/bin/sh\n[ "$1" != -k ] || { shift 2 && set -- -k 1 "$@"; }\nexec "${timeout}" "$@"\n`,
    );
  }

  /** Puts a tool in front of what this machine has, and says where. */
  tool(name: string, script: string): string {
    const path = join(this.tools, name);
    writeFileSync(path, script);
    chmodSync(path, 0o755);
    return path;
  }

  install(text: string, key: string): void {
    this.write("program", text);
    this.write("key", keyFile("Shop", key));
  }

  write(name: string, text: string): void {
    writeFileSync(join(this.folder, name), text);
  }

  read(name: string): string | null {
    const path = join(this.folder, name);
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  }

  private get path(): string {
    return `${this.tools}:${process.env.PATH}`;
  }

  /** What its cron does once a minute. */
  run(path = this.path): Promise<Ran> {
    const child = spawn(this.shell, [join(this.folder, "program")], {
      cwd: this.home,
      env: { HOME: this.home, PATH: path, LANG: "en_US.UTF-8" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.running.add(child);
    let said = "";
    child.stdout.on("data", (chunk) => {
      said += chunk;
    });
    child.stderr.on("data", (chunk) => {
      said += chunk;
    });
    return new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (exitCode) => {
        this.running.delete(child);
        resolve({ exitCode, said });
      });
    });
  }

  /** Somebody ends the program. The step it had begun goes on by itself, as it would there. */
  cut(): void {
    for (const child of this.running) {
      child.kill("SIGKILL");
    }
  }

  /** It was started again: what tells it from others is not what it was, and what it wrote down is still there. */
  restart(): void {
    this.tool("uname", `#!/bin/sh\necho started-${Date.now()}\n`);
  }

  /** Once that step is over as well: until then, the next minute is kept out. */
  async atRest(): Promise<void> {
    const args = ["-c", "exec 9>lock && flock -n 9"];
    while (spawnSync("sh", args, { cwd: this.state, env: { PATH: this.path } }).status !== 0) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  remove(): void {
    this.cut();
    rmSync(this.home, { recursive: true, force: true });
  }
}
