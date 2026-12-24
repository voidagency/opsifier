import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authorizedKeyLine } from "./key";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIC4 opsifier shop/web";

let root: string;
let folder: string;

/** What the other server does with the line: its command, given to the account's shell. */
function asked(command: string, original: string | undefined, sh = "sh") {
  const { status, stdout, stderr } = spawnSync(sh, ["-c", command], {
    encoding: "utf8",
    env: {
      PATH: `${root}/bin:/usr/bin:/bin`,
      ...(original === undefined ? {} : { SSH_ORIGINAL_COMMAND: original }),
    },
  });
  return { status, stdout, stderr };
}

/** The command as the other server reads it, between the two quotes that hold it. */
function commandOf(line: string): string {
  const match = /^[A-Za-z0-9,-]+,command="([^"]*)" ssh-ed25519 /.exec(line);
  expect(match).not.toBeNull();
  return match?.[1] ?? "";
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "opsifier-key-")));
  folder = join(root, "les fichiers $HOME `du` site");
  mkdirSync(folder);
  mkdirSync(join(root, "bin"));
  // Says where it was started and with what, one argument a line.
  writeFileSync(join(root, "bin", "rsync"), '#!/bin/sh\npwd -P\nprintf "%s\\n" "$@"\n');
  chmodSync(join(root, "bin", "rsync"), 0o755);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("the line that limits the key", () => {
  it("holds the whole limit in front of the key", () => {
    const line = authorizedKeyLine({ sourceFolder: "/srv/files" }, KEY);

    expect(line).not.toContain("\n");
    // In the words of 2014: a server that does not know one of them refuses the whole line.
    expect(line.split('command="')[0]?.split(",").filter(Boolean)).toEqual([
      "no-port-forwarding",
      "no-agent-forwarding",
      "no-X11-forwarding",
      "no-pty",
    ]);
    expect(line.endsWith(`" ${KEY}`)).toBe(true);
  });

  it.each([
    ["opsifier-list", "-nrte.LsfxCIvu"],
    ["opsifier-send", "-rte.LsfxCIvu"],
  ])("answers %s by reading that folder, and only that", (word, options) => {
    const command = commandOf(authorizedKeyLine({ sourceFolder: folder }, KEY));

    expect(asked(command, word)).toMatchObject({
      status: 0,
      stdout: `${folder}\n--server\n--sender\n${options}\n.\n.\n`,
    });
  });

  it.each([
    undefined,
    "",
    "ls /",
    "opsifier-send /etc",
    "opsifier-list; touch taken",
    "opsifier-list\ntouch taken",
    "$(touch taken)",
    "rsync --server --sender -logDtpre.iLsfxC . /etc",
    "*",
    "opsifier-*",
  ])("refuses anything else: %j", (original) => {
    const command = commandOf(authorizedKeyLine({ sourceFolder: folder }, KEY));
    const { status, stdout, stderr } = asked(command, original);

    expect({ status, stdout }).toEqual({ status: 64, stdout: "" });
    expect(stderr).toContain("only reads one folder");
  });

  it("runs nothing when the folder can't be opened", () => {
    const command = commandOf(authorizedKeyLine({ sourceFolder: join(root, "gone") }, KEY));
    const { status, stdout, stderr } = asked(command, "opsifier-send");

    expect(status).not.toBe(0);
    expect(stdout).toBe("");
    expect(stderr).toContain("gone");
  });
});
