import { type Approval, type ApprovalWhat, approvalActions, approvalStatus } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import type { Translate } from "../../i18n/I18nProvider";
import { en, fr } from "../../i18n/messages";
import { type Language, languages, translate } from "../../i18n/translate";
import { approvalTone, askerOf, canBeRead, failureOf, groupsOf, titleOf } from "./words";

const trees = { en, fr };
const speak =
  (language: Language): Translate =>
  (key, vars) =>
    translate(trees[language], language, key, vars);

const callOf = (more: Partial<ApprovalWhat> = {}): Approval["calls"][number] => ({
  method: "POST",
  path: "/api/v1/server-purpose/allowlist",
  body: null,
  what: {
    action: "exemption_path",
    title: "In English",
    server: null,
    project: "shop",
    service: "web",
    values: { value: "/files/*", path: "/hook" },
    addresses: ["shop.example.com"],
    ...more,
  },
  outcome: null,
});
const request = (more: Partial<Approval> = {}): Approval => ({
  id: "abc",
  status: "waiting",
  reason: "The pictures don't show",
  calls: [callOf()],
  revision: "first",
  refusedBefore: null,
  askedBy: "admin@example.com",
  apiKey: "robot",
  address: null,
  askedAt: "2026-12-31T10:00:00.000Z",
  expiresAt: "2027-01-01T10:00:00.000Z",
  answeredBy: null,
  answeredAt: null,
  comment: null,
  page: "/approvals/abc",
  canAnswer: true,
  ...more,
});

describe.each(languages)("what a program asks for, in %s", (language) => {
  const t = speak(language);

  // Everything that one of them may be said with.
  const values = { value: "203.0.113.0/24", path: "/hook", open: "yes", site: "Shop", from: "1.4.0" };

  it.each(approvalActions)("has words for %s", (action) => {
    const [group] = groupsOf(t, [callOf({ action, values })]);
    const said = [group?.effect, ...(group?.warnings ?? []), group?.places[0]?.changes[0]?.title].join(" ");
    // Neither a sentence nobody wrote, which shows as its key, nor a blank left in one.
    expect(said).not.toMatch(/approvals\.|\{\{|undefined|null/);
  });

  it.each(approvalStatus.options)("has words for a request that is %s", (status) => {
    expect(t(`approvals.status.${status}`)).not.toContain("approvals.");
    expect(["ok", "busy", "bad", "off"]).toContain(approvalTone(request({ status })));
  });
});

describe("what a program asks for", () => {
  it("is in the words the web app has", () => {
    expect(titleOf(speak("en"), request())).toBe("Open /files/* without a password on shop/web");
    expect(titleOf(speak("fr"), request())).toBe("Ouvrir /files/* sans mot de passe sur shop/web");
    expect(titleOf(speak("fr"), request({ calls: [callOf(), callOf(), callOf()] }))).toBe(
      "Ouvrir /files/* sans mot de passe sur shop/web et 2 autres",
    );
  });

  it("says how large a range is as each language writes a number", () => {
    const effectOf = (language: Language) =>
      groupsOf(speak(language), [callOf({ action: "exemption_ip", values: { value: "203.0.0.0/16" } })])[0]
        ?.effect;
    expect(effectOf("en")).toMatch(/^This range holds 65,536 addresses\. /);
    expect(effectOf("fr")).toMatch(/^Cette plage compte 65\s536 adresses\. /);
  });

  it("is the panel's own sentence when the panel is newer than the app, which then can't approve it", () => {
    const t = speak("fr");
    const newer = callOf({ action: "volume_removed" as never });
    expect(titleOf(t, request({ calls: [newer] }))).toBe("In English");
    expect(canBeRead(t, request({ calls: [callOf(), newer] }))).toBe(false);
    expect(canBeRead(t, request())).toBe(true);
  });

  it("names the key that asks, and the person when there is none", () => {
    expect(askerOf(speak("fr"), request())).toBe("la clé d'API « robot »");
    expect(askerOf(speak("fr"), request({ apiKey: null }))).toBe("admin@example.com");
  });

  it("says why a call failed, whatever little the panel answered", () => {
    const t = speak("fr");
    const failed = (status: number, answer: unknown) =>
      failureOf(t, { ...callOf(), outcome: { status, answer } });
    expect(failed(204, null)).toBeNull();
    expect(failed(409, { error: { code: "approval_outdated", message: "In English" } })).toBe(
      t("refusals.approval_outdated"),
    );
    expect(failed(409, { error: { code: "never_heard_of", message: "In English" } })).toBe("In English");
    expect(failed(502, null)).toBe(t("approvals.noAnswer"));
  });
});
