import type {
  BoxRepository,
  BoxRepositoryLink,
  saveBoxRepositoryRequest,
  saveBoxRepositoryTokenRequest,
} from "@opsifier/contract";
import { isSshRemote } from "@opsifier/contract";
import type { z } from "zod";
import type { AppDeps } from "../../../core/context";
import { FakeDriver } from "../../../core/docker";
import { badRequest, conflict, notFound } from "../../../core/errors";
import type { Access } from "../../access/rules";
import { boxUnavailable } from "../../box/availability";
import { requireBox, requireBoxControl } from "../../box/service";
import { REPOSITORY_TOKEN_CONTEXT, type StoredRepository } from "../../box/spec";
import { isHostKnown } from "../../known-hosts/service";
import { SECRET_VALUE, sealRetired } from "../../services/env-store";
import { saveServiceSpec } from "../../services/repo";
import type { ServiceTarget } from "../../services/service";
import { generateSshKeyPair, sshFingerprint } from "../source/build/ssh-key";
import { repositoryKey, sshHostOf } from "../source/identity";
import { SSH_KEY_CONTEXT } from "../source/stored";

export const SETTINGS_ACTION_TYPE = "box.repository";

function linkOf({ url, folder, sshKey, token }: StoredRepository): BoxRepositoryLink {
  return {
    url,
    folder,
    transport: isSshRemote(url) ? "ssh" : "https",
    sshKey:
      sshKey === null
        ? null
        : {
            publicKey: sshKey.publicKey,
            fingerprint: sshFingerprint(sshKey.publicKey),
            createdAt: sshKey.createdAt,
          },
    token: token === null ? null : { username: token.username, savedAt: token.savedAt },
  };
}

/** What is kept in the panel about a box's repository. Asks the box nothing, so it answers when it is off. */
export async function readRepository(deps: AppDeps, target: ServiceTarget): Promise<BoxRepository> {
  const record = requireBox(deps, target);
  const { repository } = record.spec.box;
  return {
    unavailable: await boxUnavailable(deps, target, record),
    link: repository === null ? null : linkOf(repository),
    simulated: deps.docker instanceof FakeDriver,
  };
}

function linked(repository: StoredRepository | null): StoredRepository {
  if (repository === null) {
    throw conflict("repository_not_linked", "Enter the address of this box's repository first.");
  }
  return repository;
}

export const requireLink = (deps: Pick<AppDeps, "db">, target: ServiceTarget): StoredRepository =>
  linked(requireBox(deps, target).spec.box.repository);

/** The credentials themselves, each with what it is sealed as, to tell which ones a change lets go of. */
const credentialsOf = (
  deps: Pick<AppDeps, "secrets">,
  repository: StoredRepository | null,
): Array<{ sealed: string; open: () => string }> => {
  const { sshKey = null, token = null } = repository ?? {};
  return [
    ...(sshKey === null
      ? []
      : [
          {
            sealed: sshKey.sealedPrivateKey,
            open: () => deps.secrets.unseal(sshKey.sealedPrivateKey, SSH_KEY_CONTEXT),
          },
        ]),
    ...(token === null
      ? []
      : [
          {
            sealed: token.sealedToken,
            open: () => deps.secrets.unseal(token.sealedToken, REPOSITORY_TOKEN_CONTEXT),
          },
        ]),
  ];
};

interface Change {
  deps: AppDeps;
  target: ServiceTarget;
  access: Access;
  actorEmail: string | undefined;
}

/**
 * Saves the settings and says who changed them. What sends a box's commits is held to the same rule as
 * the code it runs: in a box that reaches the server, it is an administrator's to decide.
 */
async function change(
  { deps, target, access, actorEmail }: Change,
  what: string,
  next: (repository: StoredRepository | null) => StoredRepository | null,
): Promise<BoxRepository> {
  const { spec } = requireBoxControl(deps, target, access);
  const before = spec.box.repository;
  const after = next(before);
  const kept = credentialsOf(deps, after).map(({ sealed }) => sealed);
  // One that is replaced may still work at the other end, so logs go on hiding it.
  const gone = credentialsOf(deps, before).filter(({ sealed }) => !kept.includes(sealed));
  saveServiceSpec(
    deps.db,
    target.projectName,
    target.serviceName,
    {
      ...spec,
      box: { ...spec.box, repository: after },
      sealedRetired: sealRetired(
        deps,
        spec.sealedRetired,
        gone.map(({ open }) => ({ name: SECRET_VALUE, value: open() })),
      ),
    },
    new Date(deps.now()),
  );
  deps.actions.record({
    type: SETTINGS_ACTION_TYPE,
    title: `${what} ${target.projectName}/${target.serviceName}`,
    ...target,
    actorEmail,
  });
  return readRepository(deps, target);
}

/** A credential was given for one repository, so it doesn't follow the box to another. */
export function saveLink(
  context: Change,
  { url, folder }: z.output<typeof saveBoxRepositoryRequest>,
): Promise<BoxRepository> {
  const { deps } = context;
  if (isSshRemote(url)) {
    const { host, port } = sshHostOf(url);
    if (!isHostKnown(deps, host, port)) {
      throw badRequest(
        "ssh_host_unknown",
        `Opsifier does not know the identity of ${host}. An administrator can add it under Settings, Known hosts.`,
        { url: "This server's identity is not on the list of known hosts" },
      );
    }
  }
  return change(context, `Link ${repositoryKey(url)} to`, (before) => {
    const same = before !== null && repositoryKey(before.url) === repositoryKey(url);
    return { url, folder, sshKey: same ? before.sshKey : null, token: same ? before.token : null };
  });
}

export const deleteLink = (context: Change): Promise<BoxRepository> =>
  change(context, "Unlink the repository of", (before) => {
    linked(before);
    return null;
  });

/** Makes a key, in place of the one there was. The half that goes on the repository is in the answer. */
export const makeKey = (context: Change): Promise<BoxRepository> =>
  change(context, "Generate an SSH key for the repository of", (before) => {
    const { deps, target } = context;
    const pair = generateSshKeyPair(`opsifier-${target.projectName}-${target.serviceName}`);
    return {
      ...linked(before),
      sshKey: {
        sealedPrivateKey: deps.secrets.seal(pair.privateKey, SSH_KEY_CONTEXT),
        publicKey: pair.publicKey,
        createdAt: new Date(deps.now()).toISOString(),
      },
    };
  });

export const deleteKey = (context: Change): Promise<BoxRepository> =>
  change(context, "Delete the SSH key for the repository of", (before) => {
    const repository = linked(before);
    if (repository.sshKey === null) {
      throw notFound("This box has no SSH key.");
    }
    return { ...repository, sshKey: null };
  });

export const saveToken = (
  context: Change,
  { username, token }: z.output<typeof saveBoxRepositoryTokenRequest>,
): Promise<BoxRepository> =>
  change(context, "Save an access token for the repository of", (before) => {
    const { deps } = context;
    return {
      ...linked(before),
      token: {
        username,
        sealedToken: deps.secrets.seal(token, REPOSITORY_TOKEN_CONTEXT),
        savedAt: new Date(deps.now()).toISOString(),
      },
    };
  });

export const deleteToken = (context: Change): Promise<BoxRepository> =>
  change(context, "Delete the access token for the repository of", (before) => {
    const repository = linked(before);
    if (repository.token === null) {
      throw notFound("This box has no access token.");
    }
    return { ...repository, token: null };
  });
