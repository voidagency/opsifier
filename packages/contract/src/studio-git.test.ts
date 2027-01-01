import { describe, expect, it } from "vitest";
import {
  addStudioGithubKeyRequest,
  cloneUrlOf,
  gitHostLabel,
  mergeRequestUrl,
  parseRepositoryAddress,
  repositoryLabel,
  type StudioRepository,
} from "./studio-git";

const read = (address: string): StudioRepository => {
  const repository = parseRepositoryAddress(address);
  if ("problem" in repository) {
    throw new Error(`${address}: ${repository.problem}`);
  }
  return repository;
};
const problemWith = (address: string) => {
  const repository = parseRepositoryAddress(address);
  return "problem" in repository ? repository.problem : null;
};

describe("the address of a repository", () => {
  it("is the same whichever way its host gives it", () => {
    for (const address of [
      "https://bitbucket.org/team/site",
      "https://bitbucket.org/team/site.git",
      "https://designer@bitbucket.org/team/site.git",
      "https://bitbucket.org/team/site/src/main/README.md",
      "https://bitbucket.org/team/site/pull-requests/12?tab=diff",
      "git@bitbucket.org:team/site.git",
      "git@ssh.bitbucket.org:team/site.git",
      "ssh://git@altssh.bitbucket.org:443/team/site.git",
      "bitbucket.org/team/site",
      "http://www.bitbucket.org/team/site/",
      "https://BitBucket.org:443/team/site",
    ]) {
      expect(read(address), address).toEqual({ host: "bitbucket.org", path: "team/site" });
    }
    expect(cloneUrlOf(read("bitbucket.org/team/site"))).toBe("https://bitbucket.org/team/site.git");
  });

  it("goes as deep as the groups of its host", () => {
    for (const address of [
      "https://gitlab.com/group/part/site",
      "https://gitlab.com/group/part/site.git",
      "https://gitlab.com/group/part/site/-/tree/main/src",
      "git@gitlab.com:group/part/site.git",
    ]) {
      expect(read(address), address).toEqual({ host: "gitlab.com", path: "group/part/site" });
    }
  });

  it("stays as it was given on a server of its own, which may tell `.git` from none", () => {
    const site = read("https://git.example.com:8443/scm/team/site.git");
    expect(site).toEqual({ host: "git.example.com:8443", path: "scm/team/site.git" });
    expect(cloneUrlOf(site)).toBe("https://git.example.com:8443/scm/team/site.git");
    expect(cloneUrlOf(read("https://git.example.com/site"))).toBe("https://git.example.com/site");
    expect(read("ssh://git@git.example.com:7999/team/site.git").host).toBe("git.example.com");
  });

  it("is GitHub's when it is only an owner and a name", () => {
    expect(read("owner/name")).toEqual({ host: "github.com", path: "owner/name" });
    expect(repositoryLabel(read("owner/name"))).toBe("owner/name");
    expect(repositoryLabel(read("https://gitlab.com/owner/name"))).toBe("gitlab.com/owner/name");
    expect(gitHostLabel("bitbucket.org")).toBe("Bitbucket");
    expect(gitHostLabel("git.example.com")).toBe("git.example.com");
  });

  it("says what is wrong with one that will not do", () => {
    for (const address of [
      "",
      "site",
      "a/b/c",
      "https://github.com/owner",
      "https://bitbucket.org/team",
      "https://localhost/team/site",
      "https://git.example.com/",
      "https://git.example.com/../site",
      "https://git.example.com/team/si te",
      "https://git.example.com/team/$(id)",
      "https://git.example.com/%2e%2e/site",
      "file:///srv/site",
      "/srv/site",
      "-u/x",
    ]) {
      expect(problemWith(address), address).toBe("invalid");
    }
    expect(problemWith("http://git.example.com/team/site")).toBe("insecure");
    expect(problemWith("https://robot:secret@git.example.com/team/site")).toBe("credentials");
  });
});

describe("where to ask for a branch to be merged", () => {
  it("is the page of its host, when it has one the panel knows", () => {
    expect(mergeRequestUrl(read("owner/name"), "studio/site", "main")).toBe(
      "https://github.com/owner/name/compare/main...studio%2Fsite?expand=1",
    );
    expect(mergeRequestUrl(read("bitbucket.org/team/site"), "studio/site", "main")).toBe(
      "https://bitbucket.org/team/site/pull-requests/new?source=studio%2Fsite&t=1",
    );
    expect(mergeRequestUrl(read("https://gitlab.example.com/group/site.git"), "studio/site", "develop")).toBe(
      "https://gitlab.example.com/group/site/-/merge_requests/new?merge_request%5Bsource_branch%5D=studio%2Fsite&merge_request%5Btarget_branch%5D=develop",
    );
    expect(mergeRequestUrl(read("https://git.example.com/site"), "studio/site", null)).toBeNull();
  });
});

describe("a key of the Studio", () => {
  const issuesOf = (body: Record<string, unknown>) => {
    const parsed = addStudioGithubKeyRequest.safeParse(body);
    return parsed.success ? [] : parsed.error.issues.map((issue) => issue.path.join("."));
  };
  const GITHUB_TOKEN = "github_pat_11AAAAAAA0examplelabs0token";

  it("is GitHub's unless it names another host, whose tokens are written in another way", () => {
    expect(addStudioGithubKeyRequest.parse({ owner: "owner", token: GITHUB_TOKEN })).toEqual({
      host: "github.com",
      owner: "owner",
      username: null,
      token: GITHUB_TOKEN,
      expiresAt: null,
    });
    const other = { host: "Bitbucket.org", owner: "team/site", token: "ATCTT3x=FfGH.0_-=1A2B3C4D" };
    expect(issuesOf(other)).toEqual([]);
    expect(addStudioGithubKeyRequest.parse(other).host).toBe("bitbucket.org");
    expect(issuesOf({ owner: "owner", token: other.token })).toEqual(["token"]);
    expect(issuesOf({ owner: "team/site", token: GITHUB_TOKEN })).toEqual(["owner"]);
  });

  it("opens something its host has: everything there only on a server of its own", () => {
    const token = "glpat-0123456789";
    expect(issuesOf({ host: "git.example.com", owner: "", token })).toEqual([]);
    expect(issuesOf({ host: "gitlab.com", owner: "", token })).toEqual(["owner"]);
    expect(issuesOf({ host: "gitlab.com", owner: "group/../other", token })).toEqual(["owner"]);
    expect(issuesOf({ host: "gitlab.com", owner: "group/part", token: "with a space" })).toEqual(["token"]);
    expect(issuesOf({ host: "https://gitlab.com", owner: "group", token })).toEqual(["host"]);
    expect(issuesOf({ host: "gitlab.com", owner: "group", token, username: "a:b" })).toEqual(["username"]);
  });
});
