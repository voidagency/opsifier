import type { TemplateDocument } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { byCategory, freeName } from "./templates";

const template = (id: string, category: string, summary: string): TemplateDocument =>
  ({
    id,
    name: id,
    category,
    summary: { en: summary, fr: "Une base de données légère" },
    tags: ["sql"],
  }) as unknown as TemplateDocument;

describe("the catalogue of templates", () => {
  const all = [template("grafana", "monitoring", "Dashboards"), template("adminer", "data", "Databases")];

  it("is grouped by category, without the empty ones", () => {
    expect(byCategory(all, "").map((group) => group.category)).toEqual(["monitoring", "data"]);
  });

  it("finds words in any language, whatever their accents and case", () => {
    expect(byCategory(all, "DONNEES sql")).toHaveLength(2);
    expect(byCategory(all, "dashboards").flatMap((group) => group.templates.map((one) => one.id))).toEqual([
      "grafana",
    ]);
    expect(byCategory(all, "dashboards nothing")).toEqual([]);
  });
});

describe("the name of a service", () => {
  it("is the template's own, or the next one free", () => {
    expect(freeName("db", new Set(["app"]))).toBe("db");
    expect(freeName("db", new Set(["db", "db-2"]))).toBe("db-3");
  });
});
