import { execFileSync } from "node:child_process";
import { type SeriesProject, type SeriesRecipeInput, seriesRecipe } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { AppError } from "../../core/errors";
import { assertRecipeHolds, planFor, problemsIn } from "./recipe";

const recipeOf = (part: Partial<SeriesRecipeInput> = {}) =>
  seriesRecipe.parse({
    name: "Series",
    projects: ["shop"],
    checks: [{ name: "Up", in: "web", script: "true" }],
    ...part,
  });

function planOf(part: Partial<SeriesRecipeInput>) {
  const recipe = recipeOf(part);
  const [project] = recipe.projects;
  if (project === undefined) {
    throw new Error("no project");
  }
  return planFor(recipe, project, "shop-try-1");
}

/** What a shell makes of the first script. */
function ran(script: string): string {
  return execFileSync("/bin/sh", ["-c", script], { encoding: "utf8" });
}

describe("a recipe as one project has it", () => {
  it("has the project's own values before those of all, and the names of the project and of its copy", () => {
    const { prepare, checks, change } = planOf({
      projects: [{ project: "shop", values: { site: "front", version: "v2" } }],
      values: { site: "web", tag: "main" },
      prepare: [
        { start: ["db", "{{ site }}"] },
        { in: "{{site}}", file: "/etc/{{project}}/{{tag}}", content: "{{copy}} {{ other }}" },
      ],
      checks: [
        { name: "Pages", in: "{{site}}", pages: ["/", "/{{tag}}", "/main"] },
        { name: "Saved", in: "{{site}}", run: "look at {{tag}}" },
      ],
      change: [{ in: "{{site}}", image: "example/{{project}}:{{version}}" }],
    });
    expect(prepare).toEqual([
      { do: "start", services: ["db", "front"] },
      { do: "file", service: "front", path: "/etc/shop/main", content: "shop-try-1 {{ other }}" },
    ]);
    expect(checks).toEqual([
      { name: "Pages", service: "front", how: "pages", pages: ["/", "/main"] },
      { name: "Saved", service: "front", how: "run", run: "look at main" },
    ]);
    expect(change).toEqual([{ do: "image", service: "front", image: "example/shop:v2" }]);
  });

  it("has them in each part of a check that is ready to use", () => {
    const { checks } = planOf({
      values: { site: "web", tag: "main", secret: "made for the copy", accept: "Yes to all" },
      checks: [
        {
          name: "Cookies",
          in: "{{site}}",
          firstVisit: { pages: ["/", "/{{tag}}", "/main"], accept: "{{accept}}", allow: ["{{tag}}.js"] },
        },
        {
          name: "Sign-in",
          in: "{{site}}",
          signIn: {
            path: "/login",
            page: "/{{tag}}",
            user: "{{project}}",
            password: "{{secret}}",
            fields: { code: "#{{tag}}" },
          },
        },
        { name: "Policy", in: "{{site}}", contentPolicy: { pages: ["/"], enforce: true } },
      ],
    });
    expect(checks).toEqual([
      {
        name: "Cookies",
        service: "web",
        how: "ready",
        request: { kind: "first-visit", paths: ["/", "/main"], accept: "Yes to all", allow: ["main.js"] },
      },
      {
        name: "Sign-in",
        service: "web",
        how: "ready",
        request: {
          kind: "sign-in",
          path: "/login",
          page: "/main",
          user: "shop",
          password: "made for the copy",
          fields: { code: "#main" },
        },
      },
      {
        name: "Policy",
        service: "web",
        how: "ready",
        request: { kind: "content-policy", paths: ["/"], enforce: true },
      },
    ]);
    const missing = recipeOf({
      checks: [{ name: "Cookies", in: "web", firstVisit: { pages: ["/"], accept: "{{words}}" } }],
    });
    const [shop] = missing.projects as [SeriesProject];
    expect(problemsIn(missing, shop, ["web"])).toEqual([
      { path: "checks.0.firstVisit.accept", message: "There is no value for words", isOfProject: true },
    ]);
  });

  it("gives a script its values as they are, whatever they hold, and changes nothing in it", () => {
    const nasty = `it's "here" $HOME \`id\` $(id) \\ ; exit 3 #\nand a second line`;
    const { checks } = planOf({
      values: { word: nasty, empty: "" },
      checks: [
        {
          name: "Say",
          in: "web",
          script: 'printf "%s|%s|%s|%s|{{word}}" "$word" "$empty" "$project" "$copy"',
          minutes: 3,
        },
      ],
    });
    const [say] = checks;
    expect(say).toMatchObject({ how: "script", minutes: 3 });
    expect(ran(say?.how === "script" ? say.script : "")).toBe(`${nasty}||shop|shop-try-1|{{word}}`);
  });

  it("is left ten minutes for a script that asks for no other time", () => {
    expect(planOf({ change: [{ in: "web", script: "true" }] }).change).toMatchObject([
      { do: "script", minutes: 10 },
    ]);
  });
});

describe("a recipe that can't be followed", () => {
  const services: Record<string, string[]> = { shop: ["web", "db"], blog: ["front"] };
  const wrongIn = (part: Partial<SeriesRecipeInput>) => {
    try {
      assertRecipeHolds(recipeOf(part), (project) => services[project]);
      return {};
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      return (error as AppError).fields;
    }
  };

  it("is refused with all that is wrong with it, and where", () => {
    expect(
      wrongIn({
        projects: ["shop", "gone", { project: "blog", values: { site: "front" } }],
        prepare: [{ start: ["db", "{{site}}"] }, { in: "{{ constructor }}", script: "true" }],
        checks: [
          { name: "One", in: "{{site}}", pages: ["/{{page}}"] },
          { name: "Two", in: "{{site}}", script: "echo {{nobody}}" },
          { name: "Three", in: "db", script: 'echo "{{ project }} {{.Names}}"' },
        ],
        change: [{ in: "web", image: "example/{{Version}}" }],
      }),
    ).toEqual({
      "projects.1": "There is no project gone",
      "prepare.0.start.0": "There is no service db in blog",
      "prepare.0.start.1": "There is no value for site in shop",
      "prepare.1.in": "There is no value for constructor in shop, blog",
      "checks.0.in": "There is no value for site in shop",
      "checks.0.pages.0": "There is no value for page in shop, blog",
      "checks.1.in": "There is no value for site in shop",
      "checks.2.in": "There is no service db in blog",
      "checks.2.script": 'In a script, write "$project" instead of {{ project }}',
      "change.0.image": "There is no value for Version in shop, blog",
      "change.0.in": "There is no service web in blog",
    });
  });

  it("says each thing that is wrong at one place, a line each", () => {
    const projects = [{ project: "shop", values: { site: "front" } }, "blog"];
    expect(
      wrongIn({ projects, checks: [{ name: "One", in: "{{site}}", script: "echo {{project}} {{copy}}" }] }),
    ).toEqual({
      "checks.0.in": "There is no service front in shop\nThere is no value for site in blog",
      "checks.0.script":
        'In a script, write "$project" instead of {{project}}\nIn a script, write "$copy" instead of {{copy}}',
    });
  });

  it("can be told of one project alone, with whether another may have what it takes", () => {
    const recipe = recipeOf({
      projects: ["shop", "gone"],
      checks: [{ name: "One", in: "front", script: "true" }],
    });
    const [shop, gone] = recipe.projects;
    expect(problemsIn(recipe, shop as SeriesProject, ["front"])).toEqual([]);
    expect(problemsIn(recipe, shop as SeriesProject, [])).toEqual([
      { path: "checks.0.in", message: "There is no service front", isOfProject: true },
    ]);
    expect(problemsIn(recipe, gone as SeriesProject, undefined)).toEqual([
      { path: "projects.1", message: "There is no project gone", isOfProject: false },
    ]);
  });

  it("is taken when every project has what it names", () => {
    const part = {
      projects: ["shop", { project: "blog", values: { site: "front" } }],
      values: { site: "web" },
      prepare: [{ start: ["{{site}}"] }, { in: "{{site}}", file: "/a", content: "{{ their_own }}" }],
      checks: [{ name: "One", in: "{{site}}", script: "true" }],
    } satisfies Partial<SeriesRecipeInput>;
    expect(wrongIn(part)).toEqual({});
  });
});
