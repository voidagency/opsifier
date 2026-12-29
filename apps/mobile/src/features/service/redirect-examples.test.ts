import { saveRedirectRequest } from "@opsifier/contract";
import { expect, it } from "vitest";
import { REDIRECT_EXAMPLES, redirectExample } from "./redirect-examples";

/** What a browser asking for `address` is sent to. */
const sentTo = (kind: Parameters<typeof redirectExample>[0], host: string, address: string) => {
  const { regex, replacement } = redirectExample(kind, host);
  const rule = new RegExp(regex);
  return rule.test(address) ? address.replace(rule, replacement) : null;
};

it("sends www to the bare name and back, whichever of the two the service has", () => {
  for (const host of ["example.com", "www.example.com"]) {
    expect(sentTo("stripWww", host, "https://www.example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(sentTo("stripWww", host, "https://example.com/a")).toBeNull();
    expect(sentTo("addWww", host, "http://example.com/a")).toBe("https://www.example.com/a");
    expect(sentTo("addWww", host, "https://www.example.com/a")).toBeNull();
  }
});

it("sends an old name or an old folder to the service's own", () => {
  expect(sentTo("oldDomain", "shop.example.com", "https://old.example.com/cart")).toBe(
    "https://shop.example.com/cart",
  );
  expect(sentTo("oldPath", "shop.example.com", "https://shop.example.com/old/cart")).toBe(
    "https://shop.example.com/new/cart",
  );
  expect(sentTo("oldPath", "shop.example.com", "https://shop.example.com/new/cart")).toBeNull();
});

it("doesn't take the dots of a name for any character", () => {
  expect(sentTo("addWww", "example.com", "https://exampleXcom/a")).toBeNull();
});

it("starts from rules that the panel takes", () => {
  for (const kind of REDIRECT_EXAMPLES) {
    const rule = { enabled: true, permanent: false, ...redirectExample(kind, "shop.example.com") };
    expect(saveRedirectRequest.safeParse(rule).success).toBe(true);
  }
});
