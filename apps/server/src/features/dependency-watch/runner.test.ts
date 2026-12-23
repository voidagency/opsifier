import { describe, expect, it, vi } from "vitest";
import type { ToolRunner } from "../../core/tools";
import { createTestContext } from "../../testing/harness";
import { auditPair, parseToolReport } from "./runner";

describe("registry diagnostics", () => {
  it("does not treat an early registry error outside the final 40 lines as a clean audit", async () => {
    const c = await createTestContext();
    try {
      const log = vi.fn();
      let warning = true;
      const tools: ToolRunner = {
        kind: "fake",
        async run({ args, stdout, onLine }) {
          if (args[0] === "network") return { exitCode: 0, tail: [] };
          if (!stdout || !args.includes("audit")) throw Error("Unexpected scanner invocation");
          expect(args).toContain("--read-only");
          expect(args).toContain("--env=COMPOSER_VENDOR_DIR=/tmp/vendor");
          if (warning) onLine?.("The registry could not be fully loaded (fixture diagnostic)");
          const tail = Array.from({ length: 40 }, (_, i) => "Reading metadata " + i);
          for (const line of tail) onLine?.(line);
          stdout.end(Buffer.from('{"advisories":[]}'));
          return { exitCode: 0, tail };
        },
      };
      const scan = () =>
        auditPair(
          { ...c.deps, tools },
          {
            id: "check",
            log,
            signal: new AbortController().signal,
            phase: vi.fn(),
            handOver: vi.fn(),
            commit: vi.fn(),
          },
          {
            root: { manager: "composer", directory: "." },
            manifest: "{}",
            lock: JSON.stringify({ packages: [{ name: "example/pkg", version: "1.0.0" }] }),
          },
        );
      await expect(scan()).rejects.toThrow(/registry/);
      warning = false;
      await expect(scan()).resolves.toMatchObject({ findings: [], packages: [{ name: "example/pkg" }] });
      expect(JSON.stringify(log.mock.calls)).not.toContain("fixture diagnostic");
    } finally {
      await c.close();
    }
  });
  it.each([
    { errors: ["registry unavailable"] },
    { error: "registry unavailable" },
    { "ignored-advisories": { "example/pkg": [{}] } },
    { warnings: ["The repository could not be fully loaded"] },
  ])("refuses incomplete structured output %j", (extra) => {
    expect(() => parseToolReport(0, [], JSON.stringify({ advisories: [], ...extra }), true)).toThrow(
      /registry|incomplete/,
    );
  });
  it("accepts empty diagnostics and ordinary notices", () => {
    expect(
      parseToolReport(
        0,
        ["Reading metadata"],
        JSON.stringify({ advisories: [], errors: [], warnings: [], "ignored-advisories": {} }),
        true,
      ),
    ).toMatchObject({ advisories: [] });
  });
});
