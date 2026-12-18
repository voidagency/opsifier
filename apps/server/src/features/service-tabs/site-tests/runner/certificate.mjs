import { isIP } from "node:net";
import { connect } from "node:tls";

const PATIENCE_MS = 10_000;

/**
 * Why a visitor's browser would not trust the certificate at an address, or null when it would, or when
 * nothing answers there. `address` is where to knock for it when the host's name leads elsewhere.
 */
export function certificateProblem({ protocol, hostname, port }, address = null) {
  if (protocol !== "https:") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const socket = connect(
      {
        host: address ?? hostname,
        port: Number(port || 443),
        ...(isIP(hostname) === 0 && { servername: hostname }),
        rejectUnauthorized: false,
        timeout: PATIENCE_MS,
      },
      () => {
        resolve(socket.authorized ? null : String(socket.authorizationError ?? "unknown"));
        socket.destroy();
      },
    );
    socket.on("error", () => resolve(null));
    socket.on("timeout", () => {
      resolve(null);
      socket.destroy();
    });
  });
}
