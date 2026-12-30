import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import type { ReadableStream as WebStream } from "node:stream/web";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { AppDeps } from "../../core/context";
import { OpenConnections } from "../../shutdown";
import type { NodeRow } from "./repo";
import { endAnswers, isAway, overLink, serverStopping, streamWork, type WorkContext } from "./work";

/** What a node uses of itself to answer its panel. */
const node = () => ({ logger: { warn: vi.fn() } }) as unknown as AppDeps;

/** A node that does one thing for whoever asks, and can be asked over a real connection. */
async function answering(deps: AppDeps, run: (ctx: WorkContext) => Promise<unknown>) {
  const server = createServer((_asked, answer) => {
    Readable.fromWeb(streamWork(deps, { what: "a build", run }) as WebStream).pipe(answer);
  });
  const open = new OpenConnections(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  const answer = await fetch(`http://127.0.0.1:${port}/`);
  return { open, answer };
}

describe("a node that stops while it works for its panel", () => {
  it("says so before its connections are closed, and none has to be cut", async () => {
    const deps = node();
    const { open, answer } = await answering(
      deps,
      ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    );
    endAnswers(deps);
    expect(await open.close(3000)).toEqual({ silent: 0, late: 0 });
    const said = (await answer.text()).trim().split("\n");
    expect(JSON.parse(said.at(-1) ?? "")).toMatchObject({ t: "failed", code: "server_stopping" });
  });

  it("is one that went away for whoever asked it, and is named", async () => {
    const asked = overLink({ name: "far" } as NodeRow, () => Promise.reject(serverStopping()));
    const error = await asked.catch((reason: unknown) => reason);
    expect(isAway(error)).toBe(true);
    expect(error).toMatchObject({ code: "server_stopping", params: { node: "far" } });
  });
});
