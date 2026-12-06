import { describe, expect, it } from "vitest";
import webEn from "../../../web/src/i18n/en/activity.json";
import webFr from "../../../web/src/i18n/fr/activity.json";
import { actionLabel, actionTypeLabel, knownLabels, phaseLabel } from "./action-labels";

type Tree = { [key: string]: string | Tree };

/** The web interface nests some types (`box.preset` under `box`); the app keeps them flat. */
function flatten(tree: Tree, prefix = ""): Record<string, string> {
  const flat: Record<string, string> = {};
  for (const [key, value] of Object.entries(tree)) {
    if (typeof value === "string") {
      flat[`${prefix}${key}`] = value;
    } else {
      Object.assign(flat, flatten(value, `${prefix}${key}.`));
    }
  }
  return flat;
}

describe("action labels", () => {
  it("say what the web interface says, in both languages", () => {
    for (const [language, web] of [
      ["en", webEn],
      ["fr", webFr],
    ] as const) {
      expect(knownLabels(language)).toEqual({ types: flatten(web.types), phases: web.phases });
    }
  });

  it("name a deployment and its last step in French", () => {
    expect(actionLabel({ type: "service.deploy", title: "Deploy web" }, "fr")).toBe("Déploiement");
    expect(actionTypeLabel("service.deploy", "fr")).toBe("Déploiement");
    expect(phaseLabel("verify", "fr")).toBe("Vérification de la stabilité");
  });

  it("fall back to what the panel sent when the app does not know it", () => {
    expect(actionLabel({ type: "future.thing", title: "Future thing" }, "fr")).toBe("Future thing");
    expect(actionTypeLabel("future.thing", "fr")).toBe("future.thing");
    expect(phaseLabel("constructor", "fr")).toBe("constructor");
  });
});
