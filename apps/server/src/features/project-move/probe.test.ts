import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROBE_SCRIPT } from "./probe";

let tools: string;

beforeEach(() => {
  tools = mkdtempSync(join(tmpdir(), "opsifier-probe-test-"));
});

afterEach(() => {
  rmSync(tools, { recursive: true, force: true });
});

const command = (name: string, script: string) => {
  writeFileSync(join(tools, name), `#!/bin/sh\n${script}\n`);
  chmodSync(join(tools, name), 0o755);
};

/** Runs the script with an `nc` that does what `script` says, and tells how long it took. */
async function probe(script: string): Promise<{ output: string; ms: number }> {
  command("nc", script);
  command("timeout", 'shift; exec "$@"');
  const begun = performance.now();
  const { stdout } = await promisify(execFile)("/bin/sh", ["-c", PROBE_SCRIPT], {
    env: {
      PATH: `${tools}:/usr/bin:/bin:/usr/sbin:/sbin`,
      PROBE_SERVICE: "shop_web",
      PROBE_PORT: "80",
      PROBE_HOST: "shop.example.com",
      PROBE_PATH: "/",
    },
    timeout: 15_000,
  });
  return { output: stdout, ms: performance.now() - begun };
}

describe("asking a site for a page from the proxy's container", () => {
  // The one of the proxy's image stays connected to whatever it is sent from, long after the site has gone.
  it("is over as soon as the site has begun to answer", async () => {
    const { output, ms } = await probe(
      `read -r line; echo "$line$1:$2" >"${tools}/asked"; printf "HTTP/1.1 200 OK\\r\\nServer: test\\r\\n\\r\\nhello"; exec sleep 10`,
    );

    expect(output).toBe("opsifier-answered HTTP/1.1 200 OK\nopsifier-ok\n");
    expect(ms).toBeLessThan(5_000);
    expect(readFileSync(join(tools, "asked"), "utf8")).toBe("GET / HTTP/1.1\rshop_web:80\n");
  });

  it("tells a site that nothing answers for", async () => {
    const { output } = await probe("exit 1");
    expect(output).toBe("opsifier-answered \nopsifier-ok\n");
  });

  it("leaves nothing behind", async () => {
    const left = () => readdirSync("/tmp").filter((name) => name.startsWith("opsifier-probe-")).length;
    const before = left();
    await probe('printf "HTTP/1.1 503 Service Unavailable\\r\\n"');
    expect(left()).toBe(before);
  });
});
