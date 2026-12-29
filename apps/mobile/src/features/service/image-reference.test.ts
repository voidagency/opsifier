import { describe, expect, it } from "vitest";
import { repositoryOf } from "./image-reference";

describe("repositoryOf", () => {
  it("leaves the tag out", () => {
    expect(repositoryOf("nginx:1.29")).toBe("nginx");
    expect(repositoryOf(" ghcr.io/owner/app:1.2 ")).toBe("ghcr.io/owner/app");
  });

  it("leaves the digest out, with or without a tag", () => {
    const digest = `sha256:${"a".repeat(64)}`;
    expect(repositoryOf(`ghcr.io/owner/app@${digest}`)).toBe("ghcr.io/owner/app");
    expect(repositoryOf(`ghcr.io/owner/app:1.2@${digest}`)).toBe("ghcr.io/owner/app");
  });

  it("keeps a registry's port, which is no tag", () => {
    expect(repositoryOf("registry.example.com:5000/app")).toBe("registry.example.com:5000/app");
    expect(repositoryOf("registry.example.com:5000/app:2")).toBe("registry.example.com:5000/app");
  });
});
