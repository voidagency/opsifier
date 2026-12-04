import type { CallerIdentity } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { canCall, serviceAbilities } from "./permissions";

const deploy = "/api/v1/projects/{project}/services/{service}/deploy";

function identity(operations: CallerIdentity["operations"]): CallerIdentity {
  return {
    user: { id: "u1", email: "dev@example.com", role: "member" },
    credential: { kind: "session" },
    projects: [{ name: "shop", role: "operator" }],
    allProjects: null,
    operations,
  };
}

describe("what the app offers a person", () => {
  it("offers nothing until the panel has said who is asking", () => {
    expect(canCall(undefined, "POST", deploy, "shop")).toBe(false);
  });

  it("offers a call the panel lists, in the projects it names", () => {
    const member = identity([{ method: "POST", path: deploy, projects: ["shop"] }]);
    expect(canCall(member, "POST", deploy, "shop")).toBe(true);
    expect(canCall(member, "POST", deploy, "blog")).toBe(false);
    expect(canCall(member, "GET", deploy, "shop")).toBe(false);
  });

  it("offers it everywhere when the panel names no project", () => {
    const admin = identity([{ method: "POST", path: deploy, projects: null }]);
    expect(canCall(admin, "POST", deploy, "anything")).toBe(true);
  });

  it("tells the service screen which actions to show", () => {
    const viewer = identity([
      { method: "POST", path: deploy, projects: ["blog"] },
      { method: "POST", path: "/api/v1/projects/{project}/services/{service}/restart", projects: null },
    ]);
    expect(serviceAbilities(viewer, "shop")).toEqual({
      deploy: false,
      restart: true,
      start: false,
      stop: false,
    });
  });
});
