import { describe, expect, it } from "vitest";
import { seriesRecipe } from "./series";
import { readSeriesFile, writeSeriesFile } from "./series-file";

const RECIPE = `name: Contact form
ticket: 71234
projects:
  - shop
  - project: blog
    values: { site: front, version: 1.10 }
values:
  site: web
  version: 2.0
  empty:
prepare:
  - start: [db, "{{site}}"]
checks:
  - name: Form
    in: "{{site}}"
    minutes: 5
    script: |
      echo "ok - it's there"
      # a remark
  - name: Pages
    in: web
    pages: [/, /contact]
change:
  - in: "{{site}}"
    file: /etc/site/off
    content:
  - in: "{{site}}"
    image: example/site:{{version}}
keepFailed: yes
`;

describe("a recipe in a file", () => {
  it("is read as it is written, versions and numbers of tickets among it", () => {
    const { recipe, issues } = readSeriesFile(RECIPE.replace("keepFailed: yes", "keepFailed: true"));
    expect(issues).toEqual([]);
    expect(recipe).toEqual(
      seriesRecipe.parse({
        name: "Contact form",
        ticket: "71234",
        projects: ["shop", { project: "blog", values: { site: "front", version: "1.10" } }],
        values: { site: "web", version: "2.0", empty: "" },
        prepare: [{ start: ["db", "{{site}}"] }],
        checks: [
          { name: "Form", in: "{{site}}", minutes: 5, script: `echo "ok - it's there"\n# a remark\n` },
          { name: "Pages", in: "web", pages: ["/", "/contact"] },
        ],
        change: [
          { in: "{{site}}", file: "/etc/site/off", content: "" },
          { in: "{{site}}", image: "example/site:{{version}}" },
        ],
        keepFailed: true,
      }),
    );
  });

  it("can be JSON, and a value can have any name that a recipe uses", () => {
    const written = {
      name: "2027",
      projects: ["shop"],
      values: { minutes: "010", content: "null" },
      checks: [{ name: "Up", in: "web", script: "true" }],
    };
    expect(readSeriesFile(JSON.stringify(written)).recipe).toEqual(seriesRecipe.parse(written));
    const text =
      "name: a\nprojects: [shop]\nvalues: {minutes: 010}\nprepare:\nchecks: [{name: a, in: b, run: 12}]";
    expect(readSeriesFile(text).recipe).toMatchObject({
      values: { minutes: "010" },
      prepare: [],
      checks: [{ run: "12" }],
    });
  });

  it("has the checks that are ready to use, where only what is true or false is no text", () => {
    const text = `name: Sites
projects: [shop]
checks:
  - name: Policy
    in: web
    contentPolicy:
      pages: [/]
      policy: default-src 'self'
      enforce: true
  - name: Sign-in
    in: web
    signIn:
      path: /login
      page: /account
      user: 1234
      password: 0012
      shows: yes
      refusal:
`;
    const { recipe, issues } = readSeriesFile(text);
    expect(issues).toEqual([]);
    expect(recipe?.checks).toEqual([
      {
        name: "Policy",
        in: "web",
        contentPolicy: { pages: ["/"], policy: "default-src 'self'", enforce: true },
      },
      {
        name: "Sign-in",
        in: "web",
        signIn: { path: "/login", page: "/account", user: "1234", password: "0012", shows: "yes" },
      },
    ]);
    expect(readSeriesFile(text.replace("page: /account", "pages: /account")).issues).toEqual([
      { path: "checks.1.signIn.page", message: "Required", line: 12 },
      { path: "checks.1.signIn.pages", message: "Nothing in a recipe has this name", line: 14 },
    ]);
  });

  it("says what is wrong and on which line", () => {
    const { recipe, issues } = readSeriesFile(RECIPE.replace("    in: web\n    pages", "    pagess"));
    expect(recipe).toBeNull();
    expect(issues).toEqual([
      { path: "checks.1.in", message: "Required", line: 20 },
      { path: "checks.1.pagess", message: "Nothing in a recipe has this name", line: 21 },
      { path: "keepFailed", message: "Write true or false", line: 28 },
    ]);
  });

  it("says what to write where something of another kind is", () => {
    const text =
      "name: [a]\nprojects: shop\nprepare: [web]\nchecks: [{name: a, in: b, pages: /, minutes: ten}]";
    expect(readSeriesFile(text).issues.map(({ path, message }) => `${path}: ${message}`)).toEqual([
      "name: Write only text",
      "projects: Write a list: a line each, with a dash first",
      "prepare.0: Write its fields: a line each",
      "checks.0.minutes: Must be a whole number of minutes",
      "checks.0.pages: Write a list: a line each, with a dash first",
    ]);
    const values = "name: a\nprojects: [shop]\nvalues: web\nchecks: [{name: a, in: b, run: c}]";
    expect(readSeriesFile(values).issues).toEqual([
      { path: "values", message: "Write its fields: a line each", line: 3 },
    ]);
  });

  it("finds the line of what was left empty as well", () => {
    const text = "projects: [shop]\nname:\nchecks:\n  - name: Form\n    in:\n    script: true\n";
    expect(readSeriesFile(text).issues.map(({ path, line }) => [path, line])).toEqual([
      ["name", 2],
      ["checks.0.in", 5],
    ]);
  });

  it("finds the line of what the panel refuses, or of the nearest thing around it", () => {
    const { lineOf } = readSeriesFile(RECIPE);
    expect(lineOf("projects.0")).toBe(4);
    expect(lineOf("projects.1.values.version")).toBe(6);
    expect(lineOf("prepare.0.start.1")).toBe(12);
    expect(lineOf("change.1.image")).toBe(28);
    expect(lineOf("change.1.minutes")).toBe(27);
    expect(lineOf("change.9")).toBe(23);
    expect(lineOf("nothing")).toBeNull();
    expect(lineOf("")).toBeNull();
  });

  it.each([
    ["name: a\nb: c: d", 2],
    ["name: a\nname: b", 2],
    ["name: &a x\nticket: *a", 2],
    ["name: a\n---\nname: b", 2],
  ])("is refused where it can't be read: %j", (text, line) => {
    const { recipe, issues } = readSeriesFile(text);
    expect(recipe).toBeNull();
    expect(issues[0]).toMatchObject({ path: "", line });
  });

  it("is told what to do about the mistakes that people make", () => {
    const said = (text: string) => readSeriesFile(text).issues.map(({ message, line }) => [message, line]);
    expect(said("name: a\nchecks:\n  - in: {{site}}\n    pages: [/, {{ page }}]")).toEqual([
      ["Put quotes around {{site}}", 3],
      ["Put quotes around {{ page }}", 4],
    ]);
    expect(said("name: a\nname: b")).toEqual([["This name is there twice", 2]]);
    expect(said("name: a\nprojects:\n\t- shop")).toContainEqual(["Indent with spaces, not with tabs", 3]);
    expect(said('name: "a\nprojects: [shop]')[0]?.[0]).toBe(
      "Something is not closed here, such as a quote or a bracket",
    );
    expect(said("name: a\nprojects:\n   - shop\n  - blog")[0]?.[0]).toMatch(/lined up|read as YAML/);
  });

  it("is refused when there is nothing in it, or far too much", () => {
    expect(readSeriesFile("").recipe).toBeNull();
    expect(readSeriesFile("").issues).toHaveLength(1);
    expect(readSeriesFile("just words").issues).toHaveLength(1);
    expect(readSeriesFile("a".repeat(1024 * 1024 + 1)).issues).toMatchObject([
      { message: "This is too long" },
    ]);
  });

  it("is written again as the same recipe, without what goes without saying", () => {
    const { recipe } = readSeriesFile(RECIPE.replace("keepFailed: yes", "keepFailed: false"));
    if (recipe === null) {
      throw new Error("no recipe");
    }
    const kept = JSON.parse(JSON.stringify(recipe));
    const text = writeSeriesFile(kept);
    expect(readSeriesFile(text).recipe).toEqual(recipe);
    expect(text).toContain("projects:\n  - shop\n  - project: blog\n");
    expect(text).toContain("    script: |\n");
    expect(text).not.toContain("keepFailed");
    expect(text).not.toContain("on: copies");

    const minimal = { name: "a", projects: ["shop"], checks: [{ name: "Up", in: "web", run: "up" }] };
    const inPlace = seriesRecipe.parse({ ...minimal, on: "services" });
    expect(writeSeriesFile(JSON.parse(JSON.stringify(inPlace)))).toBe(
      "name: a\non: services\nprojects:\n  - shop\nchecks:\n  - name: Up\n    in: web\n    run: up\n",
    );
  });
});
