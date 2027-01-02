import { describe, expect, it } from "vitest";
import { type SeriesRecipeInput, seriesRecipe } from "./series";
import { readSeriesFile } from "./series-file";
import { seriesProblem, seriesProblems } from "./series-problems";

const many = <T>(count: number, one: (index: number) => T): T[] =>
  Array.from({ length: count }, (_, i) => one(i));
const check = { name: "Up", in: "web", run: "up" };
const recipe = (part: object) => ({ name: "a", projects: ["shop"], checks: [check], ...part });

/** Recipes that are wrong in every way there is. */
const WRONG: object[] = [
  {},
  recipe({ name: "a\nb", ticket: "x".repeat(400), on: "both", keepFailed: "maybe", nothing: 1 }),
  recipe({ projects: [], checks: [], values: { Site: "a", project: "b", long: "x".repeat(3000) } }),
  recipe({ projects: many(51, (i) => `p${i}`), values: Object.fromEntries(many(31, (i) => [`v${i}`, ""])) }),
  recipe({ projects: ["shop", "shop"] }),
  recipe({ projects: ["Shop", "-shop", "s".repeat(41), 3, ""] }),
  recipe({
    prepare: many(21, () => ({ start: ["web"] })),
    checks: many(21, (i) => ({ ...check, name: `${i}` })),
  }),
  recipe({ checks: [check, check] }),
  recipe({
    on: "services",
    prepare: [{ start: ["web"] }],
    keepFailed: true,
    checks: [{ ...check, run: undefined, script: "a" }],
  }),
  recipe({
    prepare: [
      {},
      { start: [] },
      { start: many(21, () => "web") },
      { start: ["web"], in: "web" },
      { script: "true" },
      { in: "web", file: "/a" },
      { in: "web", image: "a", minutes: 3 },
      { in: "web", script: "true", minutes: 0 },
      { in: "web", script: "true", minutes: 121 },
      { in: "web", script: "true", minutes: 1.5 },
      { in: "web", script: "" },
      "web",
    ],
  }),
  recipe({
    checks: [
      { name: "a", in: "web" },
      { name: "b", in: "web", pages: [] },
      { name: "c", in: "web", pages: ["contact"] },
      { name: "d", in: "web", pages: many(21, (i) => `/${i}`) },
      { ...check, minutes: 3 },
      { name: "e", in: "web", firstVisit: { pages: ["/"], allow: many(31, String) } },
    ],
  }),
  recipe({
    on: "services",
    checks: [
      { name: "a", in: "web", signIn: { path: "/login", page: "/me", user: "someone", password: "secret" } },
    ],
  }),
];

describe("what is wrong with a recipe", () => {
  it("is said in French whatever it is, from a file or from the panel", () => {
    const said = WRONG.flatMap((wrong) => {
      const issues = readSeriesFile(JSON.stringify(wrong)).issues.map(({ message }) => message);
      const fromPanel = seriesRecipe.safeParse(wrong as SeriesRecipeInput).error?.issues ?? [];
      return [
        ...issues,
        ...fromPanel.filter(({ code }) => code !== "invalid_type").map(({ message }) => message),
      ];
    }).filter((message) => !message.startsWith("Unrecognized key"));
    const untold = [...new Set(said)].filter((message) => seriesProblem(message, "fr") === message);
    expect(untold).toEqual([]);
    // Each of them, but for those that the text or the projects are behind.
    expect(new Set(said).size).toBeGreaterThan(35);
    expect(said.every((message) => seriesProblem(message, "en") === message)).toBe(true);
  });

  it("keeps what changes from one to the next", () => {
    expect(seriesProblem("There is no value for site in shop, blog", "fr")).toBe(
      "Il n'y a pas de valeur pour site dans shop, blog",
    );
    expect(seriesProblem("There is no service web in shop\nThere is no service front in blog", "fr")).toBe(
      "Il n'y a pas de service web dans shop\nIl n'y a pas de service front dans blog",
    );
    expect(seriesProblem('In a script, write "$site" instead of {{ site }}', "fr")).toBe(
      'Dans un script, écrivez "$site" au lieu de {{ site }}',
    );
    expect(seriesProblem("At most 50 projects", "fr")).toBe("50 projets au plus");
    expect(seriesProblem("This can't be read as YAML: Some reason\nof two lines", "fr")).toBe(
      "Ceci n'est pas du YAML : Some reason\nof two lines",
    );
    expect(seriesProblem("Something nobody thought of", "fr")).toBe("Something nobody thought of");
  });

  it("has as much in both languages", () => {
    const holes = (text: string) => text.split("{}").length;
    expect(seriesProblems.filter(([said, french]) => holes(said) !== holes(french))).toEqual([]);
  });
});
