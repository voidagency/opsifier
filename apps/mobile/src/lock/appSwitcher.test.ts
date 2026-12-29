import { beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ current: null as { setHidden: ReturnType<typeof vi.fn> } | null }));
vi.mock("expo", () => ({ requireOptionalNativeModule: () => native.current }));

describe("the phone's app switcher", () => {
  beforeEach(() => vi.resetModules());

  it("is told by Android's module what to hide", async () => {
    native.current = { setHidden: vi.fn(async () => undefined) };
    const { hideInAppSwitcher } = await import("./appSwitcher");
    await hideInAppSwitcher(true);
    await hideInAppSwitcher(false);
    expect(native.current.setHidden.mock.calls).toEqual([[true], [false]]);
  });

  it("needs nothing on a phone without the module", async () => {
    native.current = null;
    const { hideInAppSwitcher } = await import("./appSwitcher");
    await expect(hideInAppSwitcher(true)).resolves.toBeUndefined();
  });
});
