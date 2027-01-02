import {
  type BasicAuthEntry,
  type BasicAuthException,
  type CreateBasicAuthExceptionRequest,
  type CreateBasicAuthRequest,
  MAX_BASIC_AUTH_EXCEPTIONS,
  type RevealedSecret,
  type StoredBasicAuthEntry,
  type StoredBasicAuthException,
  type UpdateBasicAuthRequest,
} from "@opsifier/contract";
import bcrypt from "bcryptjs";
import { nanoid } from "nanoid";
import type { AppDeps } from "../../../core/context";
import { badRequest, conflict, notFound } from "../../../core/errors";
import { assertNotRegistry } from "../../registry/limits";
import { saveServiceSpec } from "../../services/repo";
import { requireService, type ServiceTarget, writeProxyConfig } from "../../services/service";
import { type AppServiceSpec, BASIC_AUTH_PASSWORD_CONTEXT } from "../../services/spec";
import { externalUrl, listDomainRows } from "../domains/service";

/** Traefik checks this cost on every request, so it stays as low as bcrypt's usual default. */
const BCRYPT_COST = 10;

const toEntry = ({ id, username, sealedPassword }: StoredBasicAuthEntry): BasicAuthEntry => ({
  id,
  username,
  revealable: sealedPassword !== null,
});

async function save(
  deps: AppDeps,
  target: ServiceTarget,
  change: Pick<AppServiceSpec, "basicAuth"> | Pick<AppServiceSpec, "basicAuthExceptions">,
): Promise<void> {
  const record = requireService(deps, target);
  const spec = { ...record.spec, ...change };
  saveServiceSpec(deps.db, target.projectName, target.serviceName, spec, new Date(deps.now()));
  await writeProxyConfig(deps, target, spec);
}

const apply = (deps: AppDeps, target: ServiceTarget, basicAuth: StoredBasicAuthEntry[]): Promise<void> =>
  save(deps, target, { basicAuth });

/** The hash for Traefik, and the password sealed so that it can be shown again. */
export async function protectPassword(
  deps: AppDeps,
  password: string,
): Promise<Pick<StoredBasicAuthEntry, "passwordHash" | "sealedPassword">> {
  return {
    passwordHash: await bcrypt.hash(password, BCRYPT_COST),
    sealedPassword: deps.secrets.seal(password, BASIC_AUTH_PASSWORD_CONTEXT),
  };
}

const TAKEN = "This username is already in the list";
const ASKS_ALREADY = "A registry asks everyone for an access of its own, and Docker only sends one password.";

function assertUsernameFree(
  entries: readonly StoredBasicAuthEntry[],
  username: string,
  ownId?: string,
): void {
  if (entries.some((entry) => entry.username === username && entry.id !== ownId)) {
    throw conflict("basic_auth_taken", TAKEN, { username: TAKEN });
  }
}

function requireEntry(entries: readonly StoredBasicAuthEntry[], id: string): StoredBasicAuthEntry {
  const entry = entries.find((candidate) => candidate.id === id);
  if (entry === undefined) {
    throw notFound("This entry does not exist.");
  }
  return entry;
}

export function listBasicAuth(deps: AppDeps, target: ServiceTarget): BasicAuthEntry[] {
  return requireService(deps, target).spec.basicAuth.map(toEntry);
}

export async function addBasicAuth(
  deps: AppDeps,
  target: ServiceTarget,
  request: CreateBasicAuthRequest,
): Promise<BasicAuthEntry> {
  const record = requireService(deps, target);
  assertNotRegistry(record, ASKS_ALREADY);
  assertUsernameFree(record.spec.basicAuth, request.username);
  const secret = await protectPassword(deps, request.password);

  // Hashing yields to other requests, so the list is read again after it.
  const current = requireService(deps, target).spec.basicAuth;
  assertUsernameFree(current, request.username);
  const entry: StoredBasicAuthEntry = { id: nanoid(), username: request.username, ...secret };
  await apply(deps, target, [...current, entry]);
  return toEntry(entry);
}

export async function updateBasicAuth(
  deps: AppDeps,
  target: ServiceTarget,
  id: string,
  request: UpdateBasicAuthRequest,
): Promise<BasicAuthEntry> {
  const entries = requireService(deps, target).spec.basicAuth;
  requireEntry(entries, id);
  assertUsernameFree(entries, request.username, id);
  const secret = request.password === undefined ? undefined : await protectPassword(deps, request.password);

  const current = requireService(deps, target).spec.basicAuth;
  const existing = requireEntry(current, id);
  assertUsernameFree(current, request.username, id);
  const updated: StoredBasicAuthEntry = {
    id,
    username: request.username,
    passwordHash: secret?.passwordHash ?? existing.passwordHash,
    sealedPassword: secret === undefined ? existing.sealedPassword : secret.sealedPassword,
  };
  await apply(
    deps,
    target,
    current.map((entry) => (entry.id === id ? updated : entry)),
  );
  return toEntry(updated);
}

export async function deleteBasicAuth(deps: AppDeps, target: ServiceTarget, id: string): Promise<void> {
  const entries = requireService(deps, target).spec.basicAuth;
  requireEntry(entries, id);
  await apply(
    deps,
    target,
    entries.filter((entry) => entry.id !== id),
  );
}

/**
 * Reads one user's password, and leaves a line in the activity log naming who asked. The only
 * place on the API where a basic auth password is ever returned.
 */
export function revealBasicAuthPassword(
  deps: AppDeps,
  target: ServiceTarget,
  id: string,
  actorEmail: string | undefined,
): RevealedSecret {
  const entry = requireEntry(requireService(deps, target).spec.basicAuth, id);
  if (entry.sealedPassword === null) {
    throw conflict(
      "password_not_kept",
      "This password was set before the panel kept basic auth passwords. Give this user a new password to be able to show it.",
    );
  }
  const value = deps.secrets.unseal(entry.sealedPassword, BASIC_AUTH_PASSWORD_CONTEXT);
  deps.actions.record({
    type: "service.security-reveal",
    title: `Reveal the basic auth password of ${entry.username} on ${target.projectName}/${target.serviceName}`,
    projectName: target.projectName,
    serviceName: target.serviceName,
    actorEmail,
  });
  return { value };
}

/** The address of each of the service's domains, by id, as its Domains tab shows it. */
function domainAddresses(deps: AppDeps, target: ServiceTarget): Map<string, string> {
  return new Map(listDomainRows(deps.db, target).map((row) => [row.id, externalUrl(row)]));
}

const toException = (
  exception: StoredBasicAuthException,
  domains: ReadonlyMap<string, string>,
): BasicAuthException => ({
  ...exception,
  domain: exception.kind === "domain" ? (domains.get(exception.value) ?? null) : null,
});

export function listBasicAuthExceptions(deps: AppDeps, target: ServiceTarget): BasicAuthException[] {
  const domains = domainAddresses(deps, target);
  return requireService(deps, target).spec.basicAuthExceptions.map((exception) =>
    toException(exception, domains),
  );
}

const DUPLICATE = "This exception is already in the list";
const NOT_A_DOMAIN = "Choose one of this service's domains";

/** Applied at once: the proxy lets these requests through without the service's basic auth. */
export async function addBasicAuthException(
  deps: AppDeps,
  target: ServiceTarget,
  request: CreateBasicAuthExceptionRequest,
): Promise<BasicAuthException> {
  const record = requireService(deps, target);
  assertNotRegistry(record, ASKS_ALREADY);
  const current = record.spec.basicAuthExceptions;
  const domains = domainAddresses(deps, target);
  if (request.kind === "domain" && !domains.has(request.value)) {
    throw badRequest("basic_auth_exception_domain", `${NOT_A_DOMAIN}.`, { value: NOT_A_DOMAIN });
  }
  const path = request.kind === "method" ? request.path : undefined;
  if (
    current.some(
      (exception) =>
        exception.kind === request.kind && exception.value === request.value && exception.path === path,
    )
  ) {
    throw conflict("basic_auth_exception_exists", DUPLICATE, { value: DUPLICATE });
  }
  if (current.length >= MAX_BASIC_AUTH_EXCEPTIONS) {
    throw conflict(
      "basic_auth_exceptions_full",
      `A service can have at most ${MAX_BASIC_AUTH_EXCEPTIONS} exceptions.`,
    );
  }
  const exception: StoredBasicAuthException = {
    id: nanoid(),
    kind: request.kind,
    value: request.value,
    ...(path === undefined ? {} : { path }),
  };
  await save(deps, target, { basicAuthExceptions: [...current, exception] });
  return toException(exception, domains);
}

export async function deleteBasicAuthException(
  deps: AppDeps,
  target: ServiceTarget,
  id: string,
): Promise<void> {
  const current = requireService(deps, target).spec.basicAuthExceptions;
  if (!current.some((exception) => exception.id === id)) {
    throw notFound("This exception does not exist.");
  }
  await save(deps, target, { basicAuthExceptions: current.filter((exception) => exception.id !== id) });
}
