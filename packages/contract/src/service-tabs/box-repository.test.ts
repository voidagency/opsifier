import { describe, expect, it } from "vitest";
import {
  cloneBoxRepositoryRequest,
  commitBoxRepositoryRequest,
  gitHostOf,
  isBranchName,
  isRepositoryPath,
  MAX_REPOSITORY_CHANGES,
  pushBoxRepositoryRequest,
  saveBoxRepositoryRequest,
  saveBoxRepositoryTokenRequest,
  switchBoxBranchRequest,
  tokenUsernameFor,
} from "./box-repository";

const SHA = "a".repeat(40);

describe("a file of a repository", () => {
  it.each(["README.md", "src/Été à la page.php", ".github/workflows/ci.yml", "-n", "a\\b", "*", ":(top)x"])(
    "%s is one",
    (path) => {
      expect(isRepositoryPath(path)).toBe(true);
    },
  );

  it.each(["", "/etc/passwd", "../other", "a/../b", "./a", "a//b", "a/", "a\nb", "caf\u{fffd}"])(
    "%j is not",
    (path) => {
      expect(isRepositoryPath(path)).toBe(false);
    },
  );
});

describe("a branch", () => {
  it.each(["main", "updates/december", "v2.x", "feature_1"])("can be called %s", (name) => {
    expect(isBranchName(name)).toBe(true);
  });

  it.each(["", "HEAD", "refs/heads/main", "-main", "a..b", "a b", "a~1", "a^", "a:b", "a.lock", "/a", "a/"])(
    "can't be called %j",
    (name) => {
      expect(isBranchName(name)).toBe(false);
    },
  );
});

describe("the host of an address", () => {
  it.each([
    ["https://github.com/team/site.git", "github"],
    ["git@github.com:team/site.git", "github"],
    ["ssh://git@ssh.github.com:443/team/site.git", "github"],
    ["https://gitlab.com/team/site.git", "gitlab"],
    ["git@gitlab.example.com:team/site.git", "gitlab"],
    ["https://bitbucket.org/team/site.git", "bitbucket"],
    ["git@bitbucket.org:team/site.git", "bitbucket"],
    ["git@ssh.bitbucket.org:team/site.git", "bitbucket"],
    ["https://git.example.com/team/site.git", "other"],
    ["https://git.example.com/github.com/site.git", "other"],
    ["https://github.com.example.com/team/site.git", "other"],
  ])("reads %s as %s", (address, host) => {
    expect(gitHostOf(address)).toBe(host);
  });
});

describe("the user name of a token", () => {
  it.each([
    ["https://github.com/team/site.git", "x-access-token"],
    ["https://bitbucket.org/team/site.git", "x-token-auth"],
    ["https://gitlab.com/team/site.git", "oauth2"],
    ["https://gitlab.example.com:8443/team/site.git", "oauth2"],
    ["https://git.example.com/team/site.git", ""],
    // A name that only looks like one of them.
    ["https://github.com.example.com/team/site.git", ""],
    ["git@github.com:team/site.git", ""],
  ])("%s takes %j", (url, username) => {
    expect(tokenUsernameFor(url)).toBe(username);
  });
});

describe("what is asked for a repository", () => {
  it("is at the root of the workspace unless said otherwise", () => {
    expect(saveBoxRepositoryRequest.parse({ url: " https://git.example.com/team/site.git " })).toEqual({
      url: "https://git.example.com/team/site.git",
      folder: ".",
    });
    expect(saveBoxRepositoryRequest.safeParse({ url: "ext::sh -c id" }).success).toBe(false);
  });

  it("takes a token as it was copied, and nothing that isn't one", () => {
    const parse = (token: string) => saveBoxRepositoryTokenRequest.safeParse({ username: "bot", token });
    expect(parse(" abc123\n").data?.token).toBe("abc123");
    expect(parse("abc 123").success).toBe(false);
    expect(parse("").success).toBe(false);
    expect(saveBoxRepositoryTokenRequest.safeParse({ username: " ", token: "abc" }).success).toBe(false);
  });

  it("is cloned from the default branch, without replacing anything, unless said otherwise", () => {
    expect(cloneBoxRepositoryRequest.parse({})).toEqual({ branch: null, replace: false });
    expect(switchBoxBranchRequest.parse({ name: "main" })).toEqual({ name: "main", create: false });
  });

  describe("a commit", () => {
    const request = {
      paths: ["README.md"],
      message: "Say it",
      author: { name: "Ada", email: "ada@example.com" },
      branch: "main",
      head: SHA,
    };
    const parse = (changes: Record<string, unknown>) =>
      commitBoxRepositoryRequest.safeParse({ ...request, ...changes });

    it("keeps the message's lines, whatever ends them", () => {
      expect(parse({ message: "Say it\r\n\r\nTwice\r\n" }).data?.message).toBe("Say it\n\nTwice");
      expect(parse({ message: " \n " }).success).toBe(false);
      expect(parse({ message: "a\0b" }).success).toBe(false);
    });

    it("names at least one file, each once, and not too many", () => {
      const many = (count: number) => Array.from({ length: count }, (_, index) => `file-${index}`);
      expect(parse({ paths: [] }).success).toBe(false);
      expect(parse({ paths: ["a", "a"] }).success).toBe(false);
      expect(parse({ paths: many(MAX_REPOSITORY_CHANGES) }).success).toBe(true);
      expect(parse({ paths: many(MAX_REPOSITORY_CHANGES + 1) }).success).toBe(false);
    });

    it("is signed by somebody Git can write down", () => {
      const author = (name: string) => parse({ author: { name, email: "ada@example.com" } }).success;
      expect(author("Zoë O'Neil")).toBe(true);
      expect(author("...")).toBe(false);
      expect(author("Ada <ada@example.com>")).toBe(false);
      expect(parse({ author: { name: "Ada", email: "ada" } }).success).toBe(false);
    });

    it("can be the first one of a repository", () => {
      expect(parse({ head: null }).success).toBe(true);
      expect(parse({ head: "abc1234" }).success).toBe(false);
    });
  });

  it("sends one commit by its whole hash", () => {
    expect(pushBoxRepositoryRequest.safeParse({ to: "main", commit: SHA }).success).toBe(true);
    expect(pushBoxRepositoryRequest.safeParse({ to: "main", commit: "HEAD" }).success).toBe(false);
    expect(pushBoxRepositoryRequest.safeParse({ to: "main:other", commit: SHA }).success).toBe(false);
  });
});
