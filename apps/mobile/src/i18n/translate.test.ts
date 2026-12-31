import { describe, expect, it } from "vitest";
import { en, fr } from "./messages";
import { type MessageTree, pickLanguage, pluralForm, translate } from "./translate";

/** Every key of a tree, plural pairs counted as one. */
function keysOf(tree: MessageTree, prefix = ""): string[] {
  return Object.entries(tree).flatMap(([key, node]) => {
    const path = prefix === "" ? key : `${prefix}.${key}`;
    if (typeof node === "string" || ("one" in node && "other" in node && Object.keys(node).length === 2)) {
      return [path];
    }
    return keysOf(node as MessageTree, path);
  });
}

describe("the app's texts", () => {
  it("has every English text in French too, and no other", () => {
    expect(keysOf(fr).sort()).toEqual(keysOf(en).sort());
  });

  it("keeps the same placeholders in both languages", () => {
    for (const key of keysOf(en)) {
      const names = (text: string) => [...text.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]).sort();
      const english = translate(en, "en", key, { count: 2 });
      const french = translate(fr, "fr", key, { count: 2 });
      expect(names(french), key).toEqual(names(english));
    }
  });

  it("fills in each placeholder, and leaves an unknown one as it is", () => {
    expect(translate(en, "en", "service.deployTitle", { service: "shop" })).toBe("Deploy shop?");
    expect(translate(en, "en", "service.deployTitle")).toBe("Deploy {{service}}?");
  });

  it("writes a number the way each language does, where the text asks for one", () => {
    const tree = { size: "{{count, number}} of {{count}}, {{other, number}}" };
    expect(translate(tree, "en", "size", { count: 65536 })).toBe("65,536 of 65536, {{other, number}}");
    expect(translate(tree, "fr", "size", { count: 65536 })).toMatch(/^65\s536 of 65536, /);
  });

  it("picks the plural form each language uses", () => {
    expect(translate(en, "en", "projects.serviceCount", { count: 1 })).toBe("1 service");
    expect(translate(en, "en", "projects.serviceCount", { count: 0 })).toBe("0 services");
    expect(translate(fr, "fr", "projects.serviceCount", { count: 0 })).toBe("0 service");
    expect(translate(fr, "fr", "overview.cores", { count: 8 })).toBe("8 cœurs");
    expect(pluralForm("fr", 1.5)).toBe("one");
  });

  it("shows a missing key as itself", () => {
    expect(translate(en, "en", "nowhere.to.be.found")).toBe("nowhere.to.be.found");
  });

  it("speaks French to a phone set to French, English to any other", () => {
    expect(pickLanguage(["fr-MA", "en-US"])).toBe("fr");
    expect(pickLanguage(["ar-MA", "fr-FR"])).toBe("fr");
    expect(pickLanguage(["es-ES"])).toBe("en");
    expect(pickLanguage([null, undefined])).toBe("en");
  });
});
