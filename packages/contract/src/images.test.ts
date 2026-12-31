import { describe, expect, it } from "vitest";
import {
  createImageDestinationRequest,
  createImageRequest,
  gainedBytes,
  registryAddress,
  registryRepository,
  startImageBuildRequest,
} from "./images";

const image = {
  name: "site",
  source: { type: "github" as const, repository: "acme/site" },
  targets: [{ destination: "d1", repository: "acme/site" }],
};
const fieldsOf = (value: unknown) => {
  const result = createImageRequest.safeParse(value);
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join("."));
};

describe("what an image gained on the one before", () => {
  const MB = 1_000_000;
  const gained = (sizeBytes: number | null, sizeBefore: number | null) =>
    gainedBytes({ sizeBytes, sizeBefore });

  it("is told from a fifth more on, and 50 MB", () => {
    expect(gained(660 * MB, 250 * MB)).toBe(410 * MB);
    expect(gained(300 * MB, 250 * MB)).toBe(50 * MB);
    // Twice as much, of very little.
    expect(gained(60 * MB, 30 * MB)).toBeNull();
    // Much, and little next to the rest.
    expect(gained(2_100 * MB, 2_000 * MB)).toBeNull();
  });

  it("is nothing for a lighter one, a first one, or one nobody could weigh", () => {
    expect(gained(100 * MB, 900 * MB)).toBeNull();
    expect(gained(900 * MB, null)).toBeNull();
    expect(gained(null, 900 * MB)).toBeNull();
  });
});

describe("the address of a registry", () => {
  it.each([
    ["https://Registry.Example.com/", "registry.example.com"],
    ["registry.example.com:443", "registry.example.com"],
    ["registry.example.com:5000/v2/", "registry.example.com:5000"],
    ["hub.docker.com", "docker.io"],
    ["https://index.docker.io/v1/", "docker.io"],
    ["192.0.2.10:5000", "192.0.2.10:5000"],
  ])("reads %s as %s", (typed, kept) => {
    expect(registryAddress.parse(typed)).toBe(kept);
  });

  it.each([
    "registry",
    "localhost:5000",
    "http://registry.example.com",
    "registry.example.com/team",
    "user:pass@registry.example.com",
    "",
  ])("refuses %j", (typed) => {
    expect(registryAddress.safeParse(typed).success).toBe(false);
  });
});

describe("the name of an image in a registry", () => {
  it("takes what every registry does, without a tag", () => {
    expect(registryRepository.safeParse("team/app_one/web").success).toBe(true);
    for (const wrong of ["Team/app", "team/app:1.0", "/team/app", "team//app", "team/app/", "team/-app"]) {
      expect(registryRepository.safeParse(wrong).success, wrong).toBe(false);
    }
  });
});

describe("a destination", () => {
  it("refuses an account that could not be written in a file of credentials", () => {
    const typed = { name: "Hub", address: "docker.io", password: "p" };
    expect(createImageDestinationRequest.safeParse({ ...typed, username: "acme" }).success).toBe(true);
    expect(createImageDestinationRequest.safeParse({ ...typed, username: "acme:x" }).success).toBe(false);
  });
});

describe("an image", () => {
  it("is made for the usual servers and from the root of its repository unless told otherwise", () => {
    expect(createImageRequest.parse(image)).toMatchObject({
      platform: "linux/amd64",
      dockerfile: "Dockerfile",
      context: "/",
      stage: "",
      rules: [],
      reads: [],
      watch: true,
    });
  });

  it("tells a server that is left out, which a change leaves as it was, from the default one", () => {
    expect(createImageRequest.parse(image)).not.toHaveProperty("server");
    expect(createImageRequest.parse({ ...image, server: null }).server).toBeNull();
    expect(createImageRequest.parse({ ...image, server: "builds" }).server).toBe("builds");
  });

  it("reads paths from the root of the repository, however they are typed", () => {
    const parsed = createImageRequest.parse({
      ...image,
      dockerfile: "/docker/Dockerfile.prod",
      context: "app/",
    });
    expect(parsed).toMatchObject({ dockerfile: "docker/Dockerfile.prod", context: "/app" });
    expect(fieldsOf({ ...image, dockerfile: "../Dockerfile" })).toEqual(["dockerfile"]);
    expect(fieldsOf({ ...image, dockerfile: "/" })).toEqual(["dockerfile"]);
  });

  it("lets a rule change the recipe, and says where a rule is wrong", () => {
    const rule = { on: "tag" as const, pattern: "v{version}", tags: ["version-{version}"] };
    expect(
      createImageRequest.parse({ ...image, rules: [{ ...rule, dockerfile: "Dockerfile.prod" }] }).rules[0],
    ).toMatchObject({ dockerfile: "Dockerfile.prod", context: null, stage: null });
    expect(fieldsOf({ ...image, rules: [rule, { ...rule, tags: ["latest"] }] })).toEqual(["rules.1.pattern"]);
    expect(fieldsOf({ ...image, rules: [{ ...rule, tags: ["latest", "{name}"] }] })).toEqual([
      "rules.0.tags.1",
    ]);
  });

  it("has to be sent somewhere", () => {
    expect(fieldsOf({ ...image, targets: [] })).toEqual(["targets"]);
  });
});

describe("a build asked by hand", () => {
  it("wants the whole commit, since Git can't fetch a part of one", () => {
    const ask = (name: string) => startImageBuildRequest.safeParse({ ref: { kind: "commit", name } }).success;
    expect(ask("0123456789abcdef0123456789abcdef01234567")).toBe(true);
    expect(ask("0123456")).toBe(false);
  });
});
