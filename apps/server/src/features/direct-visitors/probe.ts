import { get } from "node:http";
import { isIP } from "node:net";
import { checkServerIdentity, connect } from "node:tls";

const TIMEOUT_MS = 8_000;

/** Whether a web server answers on port 80 of an address, whatever it says. */
export function answersOnHttp(address: string, port = 80): Promise<boolean> {
  return new Promise((resolve) => {
    const asked = get(
      { host: address, port, path: "/", headers: { host: address }, timeout: TIMEOUT_MS, agent: false },
      (response) => {
        response.destroy();
        resolve(true);
      },
    );
    asked.on("timeout", () => asked.destroy(new Error("Too slow.")));
    asked.on("error", () => resolve(false));
  });
}

/**
 * Whether a server shows a certificate for a host that has not ended, to a visitor who comes for that host.
 * Who certifies it is not looked at: a server can be made to go by an authority of its own.
 */
export function servesCertificate(address: string, host: string, port = 443): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({
      host: address,
      port,
      servername: isIP(host) === 0 ? host : undefined,
      // Only looked at: nothing is sent, and nothing it answers is read.
      rejectUnauthorized: false,
      ALPNProtocols: ["http/1.1"],
    });
    const end = (answer: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(answer);
    };
    const timer = setTimeout(() => end(false), TIMEOUT_MS);
    socket.on("secureConnect", () => {
      const certificate = socket.getPeerCertificate();
      end(
        checkServerIdentity(host, certificate) === undefined &&
          Date.parse(certificate.valid_to) > Date.now() &&
          Date.parse(certificate.valid_from) <= Date.now(),
      );
    });
    socket.on("error", () => end(false));
    socket.on("close", () => end(false));
  });
}
