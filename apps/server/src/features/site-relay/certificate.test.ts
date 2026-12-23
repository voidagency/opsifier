import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { connect, createServer } from "node:tls";
import { describe, expect, it } from "vitest";
import { type KeyAndCertificate, selfSigned } from "./certificate";

describe("a self-signed certificate", () => {
  it("names who it is for, signs itself and does not end", () => {
    const { key, certificate } = selfSigned("node-1.relay.internal");
    const read = new X509Certificate(certificate);
    expect(read.subject).toBe("CN=node-1.relay.internal");
    expect(read.issuer).toBe(read.subject);
    expect(read.checkHost("node-1.relay.internal")).toBe("node-1.relay.internal");
    expect(read.checkHost("node-2.relay.internal")).toBeUndefined();
    expect(read.verify(read.publicKey)).toBe(true);
    expect(read.ca).toBe(true);
    expect(new Date(read.validFrom).getUTCFullYear()).toBe(2020);
    expect(read.validTo).toContain("9999");
    expect(key).toContain("BEGIN PRIVATE KEY");
  });

  it("is a new one every time", () => {
    const serials = Array.from(
      { length: 50 },
      () => new X509Certificate(selfSigned("a.relay.internal").certificate).serialNumber,
    );
    expect(new Set(serials).size).toBe(50);
    expect(serials.every((serial) => /^[4-7][0-9A-F]{31}$/.test(serial))).toBe(true);
  });

  /** What the visitor's end hears back, or why there was nothing to hear. */
  async function reach(server: KeyAndCertificate, visitor: KeyAndCertificate, trusted: string) {
    const listening = createServer(
      { ...server, cert: server.certificate, ca: [trusted], requestCert: true, minVersion: "TLSv1.3" },
      (socket) => socket.end("hello"),
    );
    listening.on("tlsClientError", () => {});
    listening.listen(0, "127.0.0.1");
    await once(listening, "listening");
    try {
      return await new Promise<string>((resolve) => {
        const socket = connect({
          host: "127.0.0.1",
          port: (listening.address() as AddressInfo).port,
          servername: "node.relay.internal",
          ca: [server.certificate],
          key: visitor.key,
          cert: visitor.certificate,
        });
        let heard = "";
        socket.on("data", (chunk) => {
          heard += chunk.toString();
        });
        socket.on("end", () => resolve(heard === "" ? "refused" : heard));
        socket.on("error", () => resolve("refused"));
      });
    } finally {
      listening.close();
    }
  }

  it("lets the one holder of the other end's certificate through, and nobody else", async () => {
    const [node, panel, stranger] = [
      selfSigned("node.relay.internal"),
      selfSigned("panel.relay.internal"),
      selfSigned("panel.relay.internal"),
    ];
    expect(await reach(node, panel, panel.certificate)).toBe("hello");
    expect(await reach(node, stranger, panel.certificate)).toBe("refused");
  });
});
