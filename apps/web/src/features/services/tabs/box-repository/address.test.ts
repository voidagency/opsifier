import { describe, expect, it } from "vitest";
import { pastedAddress } from "./address";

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
