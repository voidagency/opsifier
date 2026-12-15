import { describe, expect, it } from "vitest";
import { gitHostOf, pastedAddress } from "./address";

describe("a pasted address", () => {
  it("is kept as it is when it is one already", () => {
    expect(pastedAddress("https://git.example.com/team/site.git")).toBe(
      "https://git.example.com/team/site.git",
    );
    expect(pastedAddress("git@git.example.com:team/site.git")).toBe("git@git.example.com:team/site.git");
    expect(pastedAddress("ssh://git@git.example.com:2222/team/site.git")).toBe(
      "ssh://git@git.example.com:2222/team/site.git",
    );
  });

  it("loses the command in front of it and the spaces around it", () => {
    expect(pastedAddress("  git clone git@git.example.com:team/site.git ")).toBe(
      "git@git.example.com:team/site.git",
    );
  });

  it("never keeps an account or its password, which belong in the token's field", () => {
    expect(pastedAddress("https://sam@bitbucket.org/team/site.git")).toBe(
      "https://bitbucket.org/team/site.git",
    );
    expect(pastedAddress("git clone https://sam:made-up@git.example.com/team/site.git")).toBe(
      "https://git.example.com/team/site.git",
    );
  });

  it("leaves an @ of the path where it is", () => {
    expect(pastedAddress("https://git.example.com/@sam/site.git")).toBe(
      "https://git.example.com/@sam/site.git",
    );
  });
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
    ["https://git.example.com/team/site.git", "other"],
    ["https://git.example.com/github.com/site.git", "other"],
    ["https://github.com.example.com/team/site.git", "other"],
  ])("reads %s as %s", (address, host) => {
    expect(gitHostOf(address)).toBe(host);
  });
});
