import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import type { AppDeps } from "../../core/context";
import { joinStreams } from "../../core/link/passage";
import { nodesOf } from "../nodes/manager";
import { askedServer, MAX_HELLO_BYTES } from "./hello";
import { relayName } from "./identity";
import { listRelayNodes } from "./repo";

/**
 * On the network the panel shares with its proxy, and never published. Whoever else got there would only
 * meet the node's own proxy, which lets in this panel's and nobody else by the name it is asked for.
 */
export const LINK_DOOR_PORT = 3443;
const HELLO_TIMEOUT_MS = 10_000;
/** Connections to one node at the same time. They share its link with everything the panel does there. */
const MAX_VISITORS = 500;
const EVERYWHERE = new Set(["0.0.0.0", "::"]);

/**
 * Where this server's proxy brings the visitors of a node whose port 443 it can't get to. What they say is
 * encrypted for the node's own proxy, and stays so: this only reads which node the connection asks for,
 * which every TLS connection says first, and hands the rest on through the panel's link to that node.
 */
export class LinkDoor {
  private server: Server | undefined;
  private opening: Promise<void> | undefined;
  private readonly inside = new Set<Socket>();
  private readonly visitors = new Map<string, number>();
  private shut = false;

  constructor(
    private readonly deps: AppDeps,
    private readonly wanted: number = LINK_DOOR_PORT,
  ) {}

  /** Where it is, for this process. Nothing ever listens on port 0: until it is open, nothing answers. */
  get place(): { host: string; port: number } {
    const place = (this.server?.address() ?? null) as AddressInfo | null;
    return place === null || EVERYWHERE.has(place.address)
      ? { host: "127.0.0.1", port: place?.port ?? 0 }
      : { host: place.address, port: place.port };
  }

  /** Opens it, unless it is. Rejects when something else has its port, and can be asked again. */
  open(): Promise<void> {
    if (this.shut) {
      return Promise.reject(new Error("This panel is stopping."));
    }
    this.opening ??= new Promise<void>((resolve, reject) => {
      const server = createServer({ allowHalfOpen: true, noDelay: true }, (visitor) => this.receive(visitor));
      server.once("error", reject);
      server.listen(this.wanted, this.deps.config.host, () => {
        server.off("error", reject);
        server.on("error", (error) => this.deps.logger.warn({ err: error }, "The door to the nodes failed"));
        this.server = server;
        resolve();
      });
    }).catch((error: unknown) => {
      this.opening = undefined;
      throw error;
    });
    return this.opening;
  }

  async close(): Promise<void> {
    this.shut = true;
    await this.opening?.catch(() => {});
    const { server } = this;
    if (server !== undefined) {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const visitor of this.inside) {
        visitor.destroy();
      }
      await closed;
    }
  }

  private receive(visitor: Socket): void {
    this.inside.add(visitor);
    visitor.on("error", () => {});
    const timer = setTimeout(() => visitor.destroy(), HELLO_TIMEOUT_MS);
    visitor.once("close", () => {
      clearTimeout(timer);
      this.inside.delete(visitor);
    });
    let start = Buffer.alloc(0);
    const read = (chunk: Buffer) => {
      start = Buffer.concat([start, chunk]);
      const name = askedServer(start);
      if (name === undefined && start.length <= MAX_HELLO_BYTES) {
        return;
      }
      clearTimeout(timer);
      visitor.off("data", read);
      visitor.pause();
      this.passOn(visitor, name ?? null, start).catch(() => visitor.destroy());
    };
    visitor.on("data", read);
  }

  private async passOn(visitor: Socket, name: string | null, start: Buffer): Promise<void> {
    const node = listRelayNodes(this.deps.db).find(({ id }) => relayName(id) === name);
    const remote = node === undefined ? undefined : nodesOf(this.deps).find(node.id);
    const count = this.visitors.get(remote?.id ?? "") ?? 0;
    if (remote?.connectedNow !== true || count >= MAX_VISITORS) {
      visitor.destroy();
      return;
    }
    this.visitors.set(remote.id, count + 1);
    visitor.once("close", () => this.visitors.set(remote.id, (this.visitors.get(remote.id) ?? 1) - 1));
    const passage = await remote.client.passage();
    if (visitor.destroyed) {
      passage.destroy();
      return;
    }
    passage.write(start);
    joinStreams(visitor, passage);
  }
}
