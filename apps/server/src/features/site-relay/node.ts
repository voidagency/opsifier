import type { AppDeps } from "../../core/context";
import { RELAY_FILE, RELAYED_ADDRESS } from "../../core/proxy";
import { refreshGateCookies } from "../server-purpose/service";
import { rewriteCompanionRoutes } from "../service-tabs/companions/service";
import { rewriteAllRoutes } from "../service-tabs/domains/changes";
import type { KeyAndCertificate } from "./certificate";
import { relayIdentity } from "./identity";
import { heldRelay } from "./node-routes";

const NAME = "opsifier-relay";

/**
 * The way in for the visitors a panel's proxy passes on: this node's own port 443, for whoever asks for
 * the node by the name only the panel uses and shows the panel's certificate. What comes in goes to the
 * proxy's own inner entry point, where it is read like any other request.
 */
export const relayFile = (own: KeyAndCertificate & { name: string }, panelCertificate: string): object => ({
  tcp: {
    routers: {
      [NAME]: {
        rule: `HostSNI(\`${own.name}\`)`,
        entryPoints: ["websecure"],
        service: NAME,
        tls: { options: NAME },
      },
    },
    services: { [NAME]: { loadBalancer: { servers: [{ address: RELAYED_ADDRESS }] } } },
  },
  tls: {
    options: {
      [NAME]: {
        minVersion: "VersionTLS13",
        alpnProtocols: ["http/1.1"],
        clientAuth: { clientAuthType: "RequireAndVerifyClientCert", caFiles: [panelCertificate] },
      },
    },
    certificates: [{ certFile: own.certificate, keyFile: own.key }],
  },
});

/** What the routing files of each node were last brought in line with. */
const applied = new WeakMap<AppDeps, string>();

/** On a node: lets its panel's proxy in, or nobody when the panel said nothing of it. */
export async function writeRelayFile(deps: AppDeps): Promise<void> {
  const relay = heldRelay(deps.db);
  if (relay === null) {
    await deps.proxy.removeOwnFile(RELAY_FILE);
  } else {
    await deps.proxy.writeOwnFile(RELAY_FILE, relayFile(relayIdentity(deps), relay.certificate));
  }
}

/** On a node: brings its routes in line with what its panel last said of the visitors it passes on. */
export async function applyRelay(deps: AppDeps): Promise<void> {
  const wanted = JSON.stringify(heldRelay(deps.db));
  if (applied.get(deps) === wanted) {
    return;
  }
  await writeRelayFile(deps);
  await rewriteAllRoutes(deps);
  await rewriteCompanionRoutes(deps);
  // Every other route asks for the password too, and who has one may just have changed.
  await refreshGateCookies(deps);
  applied.set(deps, wanted);
}
