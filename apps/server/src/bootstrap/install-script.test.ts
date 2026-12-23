import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = readFileSync(
  join(import.meta.dirname, "..", "..", "..", "..", "scripts", "install.sh"),
  "utf8",
);

let directory: string;
let dataDir: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "opsifier-install-"));
  dataDir = join(directory, "data");
  mkdirSync(join(directory, "bin"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

/** A program of the server that only writes down how it was called, unless `body` says more. */
function program(name: string, body = ""): void {
  const file = join(directory, "bin", name);
  writeFileSync(file, `#!/bin/sh\necho "${name} $*" >>"${directory}/calls"\n${body}\n`);
  chmodSync(file, 0o755);
}

const calls = (): string[] => {
  const file = join(directory, "calls");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
};

/** Docker as this server would have it: what `docker info` says of these two options, and a version. */
function docker(options: { liveRestore?: boolean; selinux?: boolean } = {}): void {
  program(
    "docker",
    `case "$*" in
  *LiveRestoreEnabled*) echo ${options.liveRestore === true} ;;
  *SecurityOptions*) echo '["name=seccomp,profile=builtin"${options.selinux === true ? ',"name=selinux"' : ""}]' ;;
  version*) echo 29.1.0 ;;
esac`,
  );
}

/** Runs some of the script's own functions, with nothing on the PATH but the programs above and the system's. */
function run(steps: string) {
  const functions = SCRIPT.replace(/\nmain "\$@"\s*$/, "\n").replace(
    'readonly DATA_DIR="/var/lib/opsifier"',
    `readonly DATA_DIR="${dataDir}"`,
  );
  const file = join(directory, "install.sh");
  writeFileSync(file, `${functions}\nimage=opsifier:test\n${steps}\n`);
  return spawnSync("bash", [file], {
    encoding: "utf8",
    env: { PATH: `${join(directory, "bin")}:/usr/bin:/bin` },
  });
}

describe("a server whose Docker keeps its containers through its own restarts", () => {
  it("is told what to change, before anything is downloaded or made", () => {
    docker({ liveRestore: true });

    const result = run("ensure_docker; run_setup");

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("live-restore");
    expect(result.stderr).toContain("/etc/docker/daemon.json");
    expect(result.stderr).toContain("Nothing has been changed");
    expect(calls().filter((call) => !/^docker (version|info)/.test(call))).toEqual([]);
    expect(existsSync(dataDir)).toBe(false);
  });

  it("is checked for an install, a restore and a node alike", () => {
    // Each of them goes through it, and none reaches its own steps before.
    expect(SCRIPT).toMatch(/\n {2}ensure_docker\n {2}detect_advertise_addr\n {2}if \[ -n "\$join" \]; then/);
  });
});

describe("a server whose Docker confines its containers with SELinux", () => {
  const rule = () => `${dataDir}(/.*)?`;

  it("gets the containers' label on the data folder, by a rule that stays, before any container starts", () => {
    docker({ selinux: true });
    program("semanage");
    program("restorecon");

    expect(run("ensure_docker; run_setup").status).toBe(0);

    const made = calls().filter((call) => !/^docker (version|info)/.test(call));
    expect(made.map((call) => call.split(" ").slice(0, 2).join(" "))).toEqual([
      "docker pull",
      "semanage fcontext",
      "restorecon -RF",
      "docker run",
    ]);
    expect(made[1]).toBe(`semanage fcontext -a -t container_file_t ${rule()}`);
    expect(made[2]).toBe(`restorecon -RF ${dataDir}`);
  });

  it("keeps a rule that is already there", () => {
    docker({ selinux: true });
    program("semanage", '[ "$2" != -a ]');
    program("restorecon");

    expect(run("pull_image").status).toBe(0);

    expect(calls()).toContain(`semanage fcontext -m -t container_file_t ${rule()}`);
    expect(calls()).toContain(`restorecon -RF ${dataDir}`);
  });

  it("labels it without the policy tools too, and says what that does not outlast", () => {
    docker({ selinux: true });
    program("chcon");

    const result = run("pull_image");

    expect(result.status).toBe(0);
    expect(calls()).toContain(`chcon -R -t container_file_t ${dataDir}`);
    expect(result.stderr).toContain("policycoreutils-python-utils");
  });

  it("installs nothing when the folder can't be labelled", () => {
    docker({ selinux: true });
    program("chcon", "exit 1");

    const result = run("run_setup");

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`could not label ${dataDir}`);
    expect(calls().some((call) => call.startsWith("docker run"))).toBe(false);
  });

  it("lets every container of the installer out, which reads the socket and writes that folder", () => {
    const runs = SCRIPT.split("\n").filter((line) => line.trimStart().startsWith("docker run "));

    expect(runs).toHaveLength(5);
    for (const line of runs) {
      expect(line).toContain("--security-opt label=disable");
    }
  });
});

describe("a download that fails", () => {
  const pulls = () => calls().filter((call) => call.startsWith("docker pull"));

  it("is tried again, and the install goes on", () => {
    program("docker", `[ "$1" != pull ] || [ "$(grep -c '^docker pull' "${directory}/calls")" -ge 2 ]`);
    program("sleep");

    const result = run("pull_image; say done");

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("done");
    expect(pulls()).toHaveLength(2);
    expect(calls()).toContain("sleep 3");
  });

  it("stops the install when it never works, before anything is made", () => {
    program("docker", '[ "$1" != pull ] || { echo "no route to host" >&2; exit 1; }');
    program("sleep");

    const result = run("run_setup");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("no route to host");
    expect(pulls()).toHaveLength(3);
    expect(calls().some((call) => call.startsWith("docker run"))).toBe(false);
    expect(existsSync(dataDir)).toBe(false);
  });
});

it("labels nothing on a server whose Docker does not use SELinux", () => {
  docker();
  for (const name of ["semanage", "restorecon", "chcon"]) {
    program(name);
  }

  expect(run("ensure_docker; run_setup").status).toBe(0);

  expect(calls().filter((call) => !call.startsWith("docker "))).toEqual([]);
});
