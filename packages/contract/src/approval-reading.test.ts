import { describe, expect, it } from "vitest";
import {
  type ApprovalCall,
  type ApprovalWhat,
  approvalFailure,
  approvalGroups,
  approvalWords,
  type SayApproval,
} from ".";

/** Says which sentence was asked for, and with what: the words themselves belong to each app. */
const say: SayApproval = (sentence, vars) =>
  Object.keys(vars).length === 0 ? sentence : `${sentence} ${JSON.stringify(vars)}`;

const what = (more: Partial<ApprovalWhat> = {}): ApprovalWhat => ({
  action: "exemption_path",
  title: "In English",
  server: null,
  project: "shop",
  service: "web",
  values: { value: "/files/*" },
  addresses: ["shop.example.com"],
  ...more,
});
const call = (more: Partial<ApprovalWhat> = {}, outcome: ApprovalCall["outcome"] = null): ApprovalCall => ({
  method: "POST",
  path: "/api/v1/server-purpose/allowlist",
  body: null,
  what: what(more),
  outcome,
});

describe("the words of a change", () => {
  it("name the server, the panel's own one included", () => {
    const vars = { value: "/files/*", project: "shop", service: "web" };
    expect(approvalWords(say, what()).title).toBe(
      `what.exemption_path ${JSON.stringify({ ...vars, server: "panelServer" })}`,
    );
    expect(approvalWords(say, what({ server: "edge" })).effect).toBe(
      `effect.exemption_path ${JSON.stringify({ ...vars, server: "edge" })}`,
    );
  });

  it("say apart where it happens, when the sentence doesn't", () => {
    const whereOf = (more: Partial<ApprovalWhat>) => approvalWords(say, what(more)).where;
    expect(whereOf({ server: "edge" })).toBe("edge");
    expect(whereOf({ action: "exemption_removed", server: "edge" })).toBe("edge");
    expect(whereOf({})).toBeNull();
    // This one names it already.
    expect(whereOf({ action: "proxy_restart", server: "edge" })).toBeNull();
  });

  it("are the panel's own when it is newer than the app, which then has nothing to add", () => {
    const newer = what({ action: "volume_removed" as never, server: "edge" });
    expect(approvalWords(say, newer)).toEqual({
      title: "In English",
      effect: null,
      warnings: [],
      where: "edge",
    });
  });

  it("leave nothing unsaid of a change that is about no service", () => {
    const { title } = approvalWords(say, what({ action: "proxy_restart", project: null, service: null }));
    expect(title).toContain('"project":"","service":""');
  });

  it("say how many addresses a range lets in, and nothing of a single one", () => {
    const effectOf = (value: string) =>
      approvalWords(say, what({ action: "exemption_ip", values: { value } })).effect;
    expect(effectOf("203.0.113.0/24")).toMatch(/^range {"count":256} effect\.exemption_ip /);
    expect(effectOf("2001:db8::/32")).toMatch(/^wideRange effect\.exemption_ip /);
    expect(effectOf("203.0.113.7")).toMatch(/^effect\.exemption_ip /);
  });

  it("warn of what opens more than it says", () => {
    const warningsOf = (more: Partial<ApprovalWhat>) => approvalWords(say, what(more)).warnings;
    expect(warningsOf({})).toEqual([]);
    expect(warningsOf({ values: { value: "/index.php/*" } })).toEqual(["risks.script"]);
    expect(warningsOf({ action: "exemption_ip", values: { value: "10.0.0.1" } })).toEqual(["risks.internal"]);
    expect(
      warningsOf({ action: "exemption_method", values: { value: "POST", path: "/index.php/api" } }),
    ).toEqual(["risks.script"]);
    // A restart is no exemption, whatever its values look like.
    expect(warningsOf({ action: "proxy_restart", values: { value: "/index.php" } })).toEqual([]);
    expect(
      warningsOf({ action: "site_direct", server: "edge", values: { value: "a", open: "yes" } }),
    ).toEqual([expect.stringMatching(/^opens .*"server":"edge"/)]);
  });
});

describe("changes that go together", () => {
  it("say what holds for all of them once, and keep apart what differs", () => {
    const groups = approvalGroups(say, [
      call({ values: { value: "/files/*" } }),
      call({ values: { value: "/files/*" }, service: "web" }),
      call({ values: { value: "/files/*" }, addresses: ["other.example.com"] }),
      call({ action: "proxy_restart", project: null, service: null, values: {} }),
    ]);
    expect(groups.map(({ places }) => places.map(({ changes }) => changes.length))).toEqual([[2, 1], [1]]);
    expect(
      groups.flatMap(({ places }) => places.flatMap(({ changes }) => changes)).map(({ key }) => key),
    ).toEqual(["0", "1", "2", "3"]);
  });

  it("never join two on different servers, whose sentence names neither", () => {
    const places = approvalGroups(
      (sentence) => sentence,
      [call({ server: "edge", addresses: [] }), call({ server: "main-2", addresses: [] })],
    ).flatMap((group) => group.places);
    expect(places.map(({ where, changes }) => [where, changes.length])).toEqual([
      ["edge", 1],
      ["main-2", 1],
    ]);
  });

  it("never join two whose warnings differ", () => {
    // The same effect in plain words, and only one of them can open the whole site.
    const plain: SayApproval = (sentence) => sentence;
    const groups = approvalGroups(plain, [
      call({ values: { value: "/files/*" } }),
      call({ values: { value: "/index.php/*" } }),
    ]);
    expect(groups.map(({ warnings }) => warnings)).toEqual([[], ["risks.script"]]);
  });
});

describe("why a call did not go through", () => {
  it("is nothing for one that did, or that was never made", () => {
    expect(approvalFailure(call())).toBeNull();
    expect(approvalFailure(call({}, { status: 204, answer: null }))).toBeNull();
    expect(approvalFailure(call({}, { status: 302, answer: null }))).toBeNull();
  });

  it("is what the panel answered, even when that is little", () => {
    const error = { code: "domain_taken", message: "It is taken", params: { host: "a.example.com" } };
    expect(approvalFailure(call({}, { status: 409, answer: { error } }))).toEqual({ status: 409, ...error });
    // The panel stopped before it had an answer.
    expect(
      approvalFailure(call({}, { status: 0, answer: { error: { code: "approval_interrupted" } } })),
    ).toEqual({
      status: 0,
      code: "approval_interrupted",
      message: null,
    });
    expect(approvalFailure(call({}, { status: 502, answer: null }))).toEqual({
      status: 502,
      code: "",
      message: null,
    });
  });
});
