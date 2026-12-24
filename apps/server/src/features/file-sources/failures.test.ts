import { describe, expect, it } from "vitest";
import { explainFailure } from "./failures";

const settings = {
  host: "old.example.com",
  port: 22,
  user: "deploy",
  sourceFolder: "/srv/files",
  volumeName: "files",
  folder: "",
  exclude: [],
};

const why = (
  sshExitCode: number | null,
  said: string[],
  { exitCode = 12, problems = [] }: { exitCode?: number | null; problems?: string[] } = {},
) => explainFailure({ exitCode, sshExitCode, said, report: { problems }, settings });

describe("why nothing could be copied", () => {
  it.each([
    [["deploy@old.example.com: Permission denied (publickey)."], /refused the key.*authorized_keys.*deploy/],
    [["Host key verification failed."], /not the server it was/],
    [
      ["ssh: connect to host old.example.com port 22: Connection refused"],
      /could not be made.*Connection refused/,
    ],
    [["ssh: Could not resolve hostname old.example.com: Name or service not known"], /could not be made/],
    [["Timeout, server old.example.com not responding."], /or was cut/],
    [[], /could not be made, or was cut\.$/],
  ])("reads what ssh said: %j", (said, expected) => {
    expect(why(255, said)).toMatch(expected);
  });

  it.each([
    "bash: line 1: opsifier-list: command not found",
    "sh: 1: opsifier-send: not found",
    "zsh:1: command not found: opsifier-list",
    "ash: opsifier-list: not found",
  ])("tells a key left without its limits from a missing program: %s", (line) => {
    expect(why(127, [line])).toMatch(/opens the whole account deploy.*was not used/);
  });

  it.each([
    "nice: 'rsync': No such file or directory",
    "nice: can't execute 'rsync': No such file or directory",
  ])("names rsync when it is what is missing: %s", (line) => {
    expect(why(127, [line])).toMatch(/rsync is not installed on old\.example\.com/);
  });

  it("asks for the line again when the one there was written for something else", () => {
    expect(why(64, ["This key only reads one folder, for Opsifier."])).toMatch(/other limits/);
  });

  it.each([
    "sh: line 0: cd: /srv/files: No such file or directory",
    "sh: 1: cd: can't cd to /srv/files",
    "bash: line 1: cd: /srv/files: Permission denied",
  ])("names the folder that can't be opened there: %s", (line) => {
    expect(why(1, [line])).toMatch(/can't open the folder \/srv\/files on old\.example\.com/);
  });

  it("knows an account that has no shell, or one that talks", () => {
    expect(why(1, [], { exitCode: 2 })).toMatch(/needs a shell/);
    expect(
      why(0, [], {
        exitCode: 12,
        problems: ["protocol version mismatch -- is your shell clean?"],
      }),
    ).toMatch(/needs a shell/);
  });

  it("knows an rsync that is too old to be of use, which ends well and says too little", () => {
    expect(why(0, [], { exitCode: 0 })).toMatch(/^rsync on old\.example\.com is too old/);
  });

  it("deletes nothing by a list that did not get through", () => {
    expect(why(null, [], { exitCode: 92 })).toMatch(
      /list of the files to delete.*nothing was copied or deleted/,
    );
  });

  it("says when the other server is there, and says nothing", () => {
    expect(why(null, [], { exitCode: 30 })).toMatch(
      /^Nothing more came from old\.example\.com for 5 minutes/,
    );
  });

  it("says when it is this server's disk, or this volume, that is the matter", () => {
    expect(why(255, [], { exitCode: 11, problems: ["files:a.jpg: No space left on device"] })).toMatch(
      /disk is full/,
    );
    expect(why(null, [], { exitCode: 91 })).toMatch(/link that leads out of the volume/);
    expect(why(null, [], { exitCode: 90, problems: ["mkdir: cannot create directory"] })).toMatch(
      /could not be opened.*mkdir/,
    );
  });

  it("falls back on the last thing that was said", () => {
    expect(why(3, ["first", "something unheard of"])).toBe(
      "The files could not be read from old.example.com. It says: something unheard of",
    );
  });
});
