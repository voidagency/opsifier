import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppDeps } from "../../core/context";
import { badRequest } from "../../core/errors";
import { dockerCliEnv } from "../service-tabs/source/build/environment";
import type { ReadCertificate } from "./read";

/** Nothing listens there. The client reads the certificate before it finds out. */
const NOWHERE = "tcp://127.0.0.1:1";
const TIMEOUT_MS = 15_000;
/** How the client says that it can't use the certificate it was given. */
const REFUSED = /failed to retrieve context tls info: (.+)/;

/** What the client had to say of it. Null when it could use it, or could not be asked. */
async function askClient(
  deps: Pick<AppDeps, "tools" | "config" | "logger">,
  { chain, key }: Pick<ReadCertificate, "chain" | "key">,
): Promise<string | null> {
  const directory = await mkdtemp(join(tmpdir(), "opsifier-certificate-"));
  try {
    const [chainFile, keyFile] = [join(directory, "chain.pem"), join(directory, "key.pem")];
    await writeFile(chainFile, chain, { mode: 0o600 });
    await writeFile(keyFile, key, { mode: 0o600 });
    const { tail } = await deps.tools.run({
      command: "docker",
      args: [
        ...["--tls", "--tlscacert", "", "--tlscert", chainFile, "--tlskey", keyFile],
        ...["--host", NOWHERE, "version"],
      ],
      env: dockerCliEnv(deps),
      timeoutMs: TIMEOUT_MS,
    });
    return tail.map((line) => REFUSED.exec(line)?.[1]).find((reason) => reason !== undefined) ?? null;
  } catch (error) {
    deps.logger.warn({ err: error }, "Could not have a certificate read the way the proxy reads it");
    return null;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * Refuses a certificate that the proxy would not read, before anything makes room for it: its names would
 * be left with one of the proxy's own making. The proxy is stricter than what reads certificates here, and
 * Docker's client goes by the same library, so it is handed this one, to call nobody with.
 */
export async function assertProxyReads(
  deps: Pick<AppDeps, "tools" | "config" | "logger">,
  read: Pick<ReadCertificate, "chain" | "key">,
): Promise<void> {
  const reason = await askClient(deps, read);
  if (reason !== null) {
    const message = `The proxy can't read this certificate (${reason}). It goes against the standard in a way others may let pass: ask the authority to issue it again.`;
    throw badRequest("certificate_unusable", message, { certificate: message }, { reason });
  }
}
