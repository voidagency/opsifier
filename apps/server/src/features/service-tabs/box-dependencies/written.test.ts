import { describe, expect, it } from "vitest";
import { rewritten, textsInJson, textsInYaml, type Written } from "./written";

const read = (texts: readonly Written[]) => texts.map(({ path, value }) => [path.join(" / "), value]);

describe("the texts of a JSON file", () => {
  it("are each found by the keys that lead to it, and never taken for one", () => {
    const raw = `{
  "name": "site",
  "private": true,
  "dependencies": { "acme-kit": "^1.0.0", "odd\\"name": "a, b: {c}" },
  "workspaces": ["apps/*", { "nested": [1, "x"] }],
  "overrides": { "acme-kit": { ".": "1.0.0", "acme-deep": "2.0.0" } }
}`;
    expect(read(textsInJson(raw))).toEqual([
      ["name", "site"],
      ["dependencies / acme-kit", "^1.0.0"],
      ['dependencies / odd"name', "a, b: {c}"],
      ["workspaces / 0", "apps/*"],
      ["workspaces / 1 / nested / 1", "x"],
      ["overrides / acme-kit / .", "1.0.0"],
      ["overrides / acme-kit / acme-deep", "2.0.0"],
    ]);
  });

  it.each(["", '{ "name": ', "name: site", "// { }"])("are none when it is not one: %j", (raw) => {
    expect(textsInJson(raw)).toEqual([]);
  });
});

describe("the texts of a YAML map", () => {
  it("are found under the name they are written with", () => {
    const raw = `packages: [apps/*]
overrides:
  acme-kit: 1.0.0 # until acme-site follows
  "@acme/deep": '2.0.0'
  acme-old@<2: "2.0.1"
  acme-odd: { nested: 1.0.0 }
`;
    expect(read(textsInYaml(raw, "overrides"))).toEqual([
      ["overrides / acme-kit", "1.0.0"],
      ["overrides / @acme/deep", "2.0.0"],
      ["overrides / acme-old@<2", "2.0.1"],
    ]);
  });

  it.each(["", "overrides:\n", "overrides: none\n", "catalog:\n  acme-kit: 1.0.0\n", ": : {"])(
    "are none without such a map: %j",
    (raw) => {
      expect(textsInYaml(raw, "overrides")).toEqual([]);
    },
  );
});

describe("replacing some of them", () => {
  const change = (texts: readonly Written[], values: Readonly<Record<string, string>>) =>
    texts.flatMap((text) => {
      const value = values[text.path.join("/")];
      return value === undefined ? [] : [{ text, value }];
    });

  it("leaves every other character of a JSON file as it was", () => {
    const raw =
      '{\r\n\t"b": { "acme-kit" : "1.0.0" },\r\n\t"a": { "acme-kit": "^1.0.0",\r\n\t\t"z": "1" }\r\n}\r\n\r\n';
    expect(
      rewritten(raw, change(textsInJson(raw), { "b/acme-kit": "10.0.0", "a/acme-kit": "^10.0.0" })),
    ).toBe(
      '{\r\n\t"b": { "acme-kit" : "10.0.0" },\r\n\t"a": { "acme-kit": "^10.0.0",\r\n\t\t"z": "1" }\r\n}\r\n\r\n',
    );
  });

  it("keeps the comments of a YAML file, and the quotes of each text", () => {
    const raw = `# What is fixed here
overrides:
  acme-kit: 1.0.0 # until acme-site follows
  "@acme/deep": '2.0.0'
  acme-old: "3.0.0"
`;
    const texts = textsInYaml(raw, "overrides");
    const values = {
      "overrides/acme-kit": "1.1.0",
      "overrides/@acme/deep": "2.1.0",
      "overrides/acme-old": "3.1.0",
    };
    expect(rewritten(raw, change(texts, values))).toBe(`# What is fixed here
overrides:
  acme-kit: 1.1.0 # until acme-site follows
  "@acme/deep": '2.1.0'
  acme-old: "3.1.0"
`);
  });
});
