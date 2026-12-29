import { ClientError } from "@opsifier/client";
import { describe, expect, it } from "vitest";
import type { Translate } from "../i18n/I18nProvider";
import { en, fr } from "../i18n/messages";
import { translate } from "../i18n/translate";
import { describeError } from "./describe-error";

const french: Translate = (key, vars) => translate(fr, "fr", key, vars);
const english: Translate = (key, vars) => translate(en, "en", key, vars);
const refused = (code: string, params?: Record<string, string | number>) =>
  new ClientError(code, "The panel's own message.", 409, undefined, params);

describe("describeError", () => {
  it("says what the panel refused in the person's language", () => {
    expect(describeError(refused("service_busy"), french)).toBe(fr.refusals.service_busy);
    expect(describeError(refused("service_busy"), english)).toBe(en.refusals.service_busy);
    expect(fr.refusals.service_busy).not.toBe(en.refusals.service_busy);
  });

  it("names what the refusal is about", () => {
    expect(describeError(refused("node_busy", { node: "front" }), french)).toContain("front");
  });

  it("keeps the panel's message when it has no words for a refusal, or lacks what they name", () => {
    expect(describeError(refused("something_new"), french)).toBe("The panel's own message.");
    expect(describeError(refused("node_busy"), french)).toBe("The panel's own message.");
    expect(describeError(refused("toString"), french)).toBe("The panel's own message.");
  });

  it("says what happened on the phone in its own words", () => {
    expect(describeError(new ClientError("unreachable", "…"), french)).toBe(fr.errors.unreachable);
    expect(describeError(new ClientError("not_found", "…", 404), french)).toBe(fr.errors.not_found);
    expect(describeError(new ClientError("unauthorized", "…", 401), french)).toBe(fr.errors.session);
    expect(describeError(undefined, french)).toBe(fr.common.unknownError);
  });
});
