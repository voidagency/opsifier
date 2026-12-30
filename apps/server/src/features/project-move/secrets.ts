import type { AppDeps } from "../../core/context";
import { REPOSITORY_TOKEN_CONTEXT } from "../box/spec";
import {
  COMPANION_TOKEN_CONTEXT,
  DATABASE_PASSWORD_CONTEXT,
  DATABASE_ROOT_PASSWORD_CONTEXT,
} from "../databases/spec";
import { FILE_SOURCE_KEY_CONTEXT } from "../file-sources/key";
import {
  REGISTRY_COPY_PASSWORD_CONTEXT,
  REGISTRY_PANEL_PASSWORD_CONTEXT,
  REGISTRY_SERVICES_PASSWORD_CONTEXT,
} from "../registry/spec";
import { SSH_KEY_CONTEXT, WEBHOOK_SECRET_CONTEXT } from "../service-tabs/source/stored";
import { BUILD_SECRET_CONTEXT, ENV_CONTEXT, RETIRED_CONTEXT } from "../services/env-store";
import { BASIC_AUTH_PASSWORD_CONTEXT, REGISTRY_PASSWORD_CONTEXT } from "../services/spec";
import { TEMPLATE_SECRET_CONTEXT } from "../templates/spec";

/** Everything a service's settings seal. Each value opens for the one purpose it was sealed for. */
const CONTEXTS = [
  ENV_CONTEXT,
  RETIRED_CONTEXT,
  BUILD_SECRET_CONTEXT,
  REGISTRY_PASSWORD_CONTEXT,
  BASIC_AUTH_PASSWORD_CONTEXT,
  SSH_KEY_CONTEXT,
  WEBHOOK_SECRET_CONTEXT,
  REPOSITORY_TOKEN_CONTEXT,
  DATABASE_PASSWORD_CONTEXT,
  DATABASE_ROOT_PASSWORD_CONTEXT,
  COMPANION_TOKEN_CONTEXT,
  TEMPLATE_SECRET_CONTEXT,
  FILE_SOURCE_KEY_CONTEXT,
  REGISTRY_PANEL_PASSWORD_CONTEXT,
  REGISTRY_COPY_PASSWORD_CONTEXT,
  REGISTRY_SERVICES_PASSWORD_CONTEXT,
] as const;

/** The name every field that holds a sealed value goes by. */
const SEALED_FIELD = /^sealed/;

/** A value on its way from one server to another, each of which seals with a key of its own. */
interface OpenedSecret {
  $for: string;
  value: string;
}

type Sealing = Pick<AppDeps, "secrets">;

function walk(value: unknown, secret: (value: unknown, field: string) => unknown, field = ""): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => walk(item, secret));
  }
  if (typeof value === "object" && value !== null && !("$for" in value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item, secret, key)]));
  }
  return SEALED_FIELD.test(field) && value !== null && value !== "" ? secret(value, field) : value;
}

/**
 * A service's settings with every secret in them opened, for the server they go to. They only travel
 * inside the link to a node, which is encrypted. One that does not open is refused: left as it is, it
 * would be of no use to the other server and nobody would know.
 */
export function openSecrets(deps: Sealing, settings: unknown): unknown {
  return walk(settings, (sealed, field) => {
    for (const context of CONTEXTS) {
      try {
        return {
          $for: context,
          value: deps.secrets.unseal(sealed as string, context),
        } satisfies OpenedSecret;
      } catch {
        // Sealed for something else.
      }
    }
    throw new Error(`A secret of this service can't be opened (${field}), so it can't be taken elsewhere.`);
  });
}

/** The same settings with every secret sealed again, with this server's key. */
export function sealSecrets(deps: Sealing, settings: unknown): unknown {
  return walk(settings, (opened, field) => {
    const { $for: context, value } = opened as Partial<OpenedSecret>;
    if (typeof value !== "string" || !CONTEXTS.some((known) => known === context)) {
      throw new Error(`A secret arrived in a form this server doesn't know (${field}).`);
    }
    return deps.secrets.seal(value, context as string);
  });
}
