import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";

const SSHD = ["/usr/sbin/sshd", "/usr/bin/sshd"].find((path) => existsSync(path));

export const canServeSsh = SSHD !== undefined && spawnSync("ssh-keygen", ["-?"]).error === undefined;

export interface SshServer {
  /** The address of a folder of this machine, as a repository on that server. */
  urlOf(path: string): string;
  /** What `known_hosts` has to say for the server to be trusted. */
  hostLine: string;
  /** The same for another server at this address, which this one is not. */
  otherHostLine: string;
  /** Says which keys it takes from now on, as lines of `authorized_keys`. */
  accept(...lines: string[]): void;
  stop(): void;
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

/** A real SSH server for this user, on this machine alone, with everything of it in `dir`. */
export async function serveSsh(dir: string): Promise<SshServer> {
  mkdirSync(dir, { recursive: true });
  for (const name of ["host", "other-host"]) {
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, name)]);
  }
  const port = await freePort();
  const lineOf = (name: string) => {
    const [keyType, key] = readFileSync(join(dir, `${name}.pub`), "utf8")
      .trim()
      .split(/\s+/);
    return `[127.0.0.1]:${port} ${keyType} ${key}\n`;
  };
  const authorized = join(dir, "authorized_keys");
  writeFileSync(authorized, "");
  writeFileSync(
    join(dir, "sshd_config"),
    [
      `Port ${port}`,
      "ListenAddress 127.0.0.1",
      `HostKey ${join(dir, "host")}`,
      `AuthorizedKeysFile ${authorized}`,
      "PasswordAuthentication no",
      "KbdInteractiveAuthentication no",
      "StrictModes no",
      "UsePAM no",
      "PidFile none",
      "",
    ].join("\n"),
  );
  const sshd: ChildProcess = spawn(SSHD as string, ["-f", join(dir, "sshd_config"), "-D", "-e"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("sshd did not start")), 10_000);
    sshd.stderr?.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("listening")) {
        clearTimeout(timer);
        resolve();
      }
    });
    sshd.once("exit", () => reject(new Error("sshd exited")));
  });
  return {
    urlOf: (path) => `ssh://${userInfo().username}@127.0.0.1:${port}${path}`,
    hostLine: lineOf("host"),
    otherHostLine: lineOf("other-host"),
    accept: (...lines) => writeFileSync(authorized, lines.map((line) => `${line}\n`).join("")),
    stop: () => {
      sshd.kill("SIGKILL");
    },
  };
}
