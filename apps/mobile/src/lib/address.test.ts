import { describe, expect, it } from "vitest";
import { parsePanelAddress } from "./address";

describe("reading a panel's address", () => {
  it("adds https:// when the address has no scheme", () => {
    expect(parsePanelAddress("  panel.example.com ")).toEqual({
      ok: true,
      address: { origin: "https://panel.example.com", host: "panel.example.com", id: "panel.example.com" },
    });
  });

  it("keeps only the origin of an address copied from the browser", () => {
    const parsed = parsePanelAddress("https://panel.example.com/projects/shop?tab=logs#top");
    expect(parsed).toMatchObject({ ok: true, address: { origin: "https://panel.example.com" } });
  });

  it("keeps a port that is not the usual one, in the host and in the id", () => {
    expect(parsePanelAddress("https://203-0-113-7.sslip.io:8443")).toEqual({
      ok: true,
      address: {
        origin: "https://203-0-113-7.sslip.io:8443",
        host: "203-0-113-7.sslip.io:8443",
        id: "203-0-113-7.sslip.io_8443",
      },
    });
  });

  it("refuses plain HTTP unless it is allowed, as in a development build", () => {
    expect(parsePanelAddress("http://panel.example.com")).toEqual({ ok: false, problem: "insecure" });
    expect(parsePanelAddress("http://localhost:3000", { allowHttp: true })).toMatchObject({
      ok: true,
      address: { origin: "http://localhost:3000", id: "localhost_3000" },
    });
  });

  it("refuses credentials written into the address", () => {
    expect(parsePanelAddress("https://me:secret@panel.example.com")).toEqual({
      ok: false,
      problem: "credentials",
    });
  });

  it("says what is wrong with an empty or broken address", () => {
    expect(parsePanelAddress("   ")).toEqual({ ok: false, problem: "empty" });
    expect(parsePanelAddress("panel example com")).toEqual({ ok: false, problem: "invalid" });
    expect(parsePanelAddress("ftp://panel.example.com")).toEqual({ ok: false, problem: "invalid" });
  });

  it("gives an IPv6 address an id a secure store accepts", () => {
    const parsed = parsePanelAddress("https://[2001:db8::1]");
    expect(parsed.ok && parsed.address.id).toMatch(/^[A-Za-z0-9._-]+$/);
  });
});
