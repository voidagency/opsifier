import { ClientError, type PanelApi, type ServiceRef } from "@opsifier/client";
import {
  type BoxRepository,
  type BoxRepositoryLink,
  type BoxRepositoryStatus,
  type BoxWorkingCopy,
  type CommitBoxRepositoryRequest,
  gitHostOf,
  isSshRemote,
  tokenUsernameFor,
} from "@opsifier/contract";
import { asPerson } from "./accounts";
import { formatTime, renderFields, renderTable } from "./format";
import {
  type Command,
  type CommandContext,
  type CommandResult,
  detachOption,
  type Form,
  followed,
  label,
  onlyService,
  requireYes,
  runForm,
  serviceBefore,
  textFlag,
  usage,
  yesOption,
} from "./shared";
import { workspaceFolderFrom, workspacePath } from "./workspace";

/**
 * The Git repository a box works on. Linking it, giving the box its key or its token, and sending its
 * commits are a person's business, so those forms use the session of `opsifier login --web`.
 */

const SHORT_SHA = 10;

// ---- where it stands ----

function credentialText({ t }: CommandContext, { transport, sshKey, token }: BoxRepositoryLink): string {
  if (transport === "ssh") {
    return sshKey === null ? t("git.noKey") : t("git.hasKey", { fingerprint: sshKey.fingerprint });
  }
  return token === null
    ? t("git.noToken")
    : t("git.hasToken", { username: token.username, date: formatTime(token.savedAt) });
}

/** The branch checked out and how it compares with the repository's, as of the last time that was read. */
function branchText({ t }: CommandContext, copy: BoxWorkingCopy): string {
  const { branch, head, follows, ahead, behind } = copy;
  if (branch === null) {
    return t("git.detached", { commit: head?.slice(0, SHORT_SHA) ?? "-" });
  }
  if (follows === null) {
    return t("git.branchAlone", { branch });
  }
  return t(ahead === 0 && behind === 0 ? "git.branchLevel" : "git.branch", {
    branch,
    follows,
    ahead,
    behind,
  });
}

function workingCopyText(context: CommandContext, copy: BoxWorkingCopy): string[] {
  const { t } = context;
  return [
    ...(copy.operation === null ? [] : [t("git.unfinished", { operation: copy.operation })]),
    ...(copy.matchesLink === false ? [t("git.otherOrigin", { origin: copy.origin ?? "-" })] : []),
    "",
    copy.changes.length === 0
      ? t("git.noChanges")
      : [
          t("git.changes", { count: copy.changes.length + copy.changesOmitted }),
          renderTable(
            [t("col.change"), t("col.file")],
            copy.changes.map(({ kind, path }) => [t(`git.kind.${kind}`), path]),
          ),
          ...(copy.changesOmitted === 0 ? [] : [t("git.moreChanges", { count: copy.changesOmitted })]),
        ].join("\n"),
    ...(copy.commits.length === 0
      ? []
      : [
          "",
          t("git.commits", { count: copy.commits.length + copy.commitsOmitted }),
          renderTable(
            [t("col.commit"), t("col.author"), t("col.created"), t("col.subject")],
            copy.commits.map(({ sha, author, committedAt, subject }) => [
              sha.slice(0, SHORT_SHA),
              author,
              formatTime(committedAt),
              subject,
            ]),
          ),
        ]),
  ];
}

/** Why there is nothing to work on. There is something to clone only once a repository is linked. */
function problemText(
  { t }: CommandContext,
  target: ServiceRef,
  { link }: BoxRepository,
  { folder, problem }: BoxRepositoryStatus,
): string {
  const params = { folder: workspacePath(folder), target: label(target) };
  if (problem?.code === "failed") {
    return t("git.unreadable", { ...params, detail: problem.detail });
  }
  return t(link === null ? "git.noRepository" : "git.notCloned", params);
}

function statusText(
  context: CommandContext,
  target: ServiceRef,
  repository: BoxRepository,
  status: BoxRepositoryStatus | null,
): string {
  const { t, styles } = context;
  const { link, unavailable, simulated } = repository;
  const fields: Array<[string, string]> =
    link === null
      ? [[t("field.repository"), t("git.notLinked")]]
      : [
          [t("field.repository"), link.url],
          [t("field.folder"), workspacePath(link.folder)],
          [t("field.access"), credentialText(context, link)],
        ];
  const copy = status?.workingCopy ?? null;
  if (copy !== null) {
    fields.push([t("field.branch"), branchText(context, copy)]);
  }
  return [
    renderFields(fields),
    ...(simulated ? [styles.dim(t("simulated"))] : []),
    ...(unavailable === null ? [] : [t(`box.${unavailable}`, { target: label(target) })]),
    ...(status === null
      ? []
      : copy === null
        ? [problemText(context, target, repository, status)]
        : workingCopyText(context, copy)),
  ].join("\n");
}

async function show(context: CommandContext, next: number): Promise<CommandResult> {
  const target = await onlyService(context, next);
  const repository = await context.api.box.repository(target);
  const status = repository.unavailable === null ? await context.api.box.repositoryStatus(target) : null;
  return {
    data: { repository, status },
    text: () => statusText(context, target, repository, status),
  };
}

/** The box's copy as it is now, or why there is none to work on. */
async function workingCopyOf(context: CommandContext, api: PanelApi, target: ServiceRef) {
  const status = await api.box.repositoryStatus(target);
  if (status.workingCopy === null) {
    const repository = await api.box.repository(target);
    throw new ClientError("no_repository", problemText(context, target, repository, status), 409);
  }
  return status.workingCopy;
}

// ---- the link and what opens it ----

/**
 * The address as Git hosts hand it out: the account some put in front of the host is left out, since it
 * is not part of the address. A password or a token there is refused, as it should not be here at all.
 */
function addressFrom(context: CommandContext, value: string): string {
  const address = value.trim();
  const [, account] = /^https:\/\/([^/@]*)@/i.exec(address) ?? [];
  if (account?.includes(":") === true) {
    throw usage(context.t("usage.gitSecret"));
  }
  return account === undefined ? address : address.replace(/^(https:\/\/)[^/@]*@/i, "$1");
}

/** What a key can't do on Bitbucket Cloud, and where that answers over SSH. */
const bitbucketNotes = ({ t }: CommandContext, target: ServiceRef, url: string): readonly string[] =>
  gitHostOf(url) === "bitbucket" && isSshRemote(url)
    ? [t("git.bitbucketKey", { target: label(target) })]
    : [];

async function link(context: CommandContext, next: number): Promise<CommandResult> {
  const { t } = context;
  const { target, value } = await serviceBefore(context, next, "<address>");
  const url = addressFrom(context, value);
  const { api } = await asPerson(context);
  const repository = await api.box.linkRepository(target, {
    url,
    folder: workspaceFolderFrom(textFlag(context, "folder") ?? "."),
  });
  return {
    data: repository,
    text: () =>
      [
        t("git.linked", { target: label(target), url }),
        context.styles.dim(t(isSshRemote(url) ? "git.nextKey" : "git.nextToken", { target: label(target) })),
        ...bitbucketNotes(context, target, url).map(context.styles.dim),
      ].join("\n"),
  };
}

async function unlink(context: CommandContext, next: number): Promise<CommandResult> {
  const { t } = context;
  const target = await onlyService(context, next);
  requireYes(context, t("confirm.gitUnlink", { target: label(target) }));
  const { api } = await asPerson(context);
  const repository = await api.box.unlinkRepository(target);
  return { data: repository, text: () => t("git.unlinked", { target: label(target) }) };
}

/** An address opens with one or the other: what is made or saved for the wrong one would never be used. */
function assertOpensWith(
  { t }: CommandContext,
  target: ServiceRef,
  { transport, url }: BoxRepositoryLink,
  wanted: BoxRepositoryLink["transport"],
): void {
  if (transport !== wanted) {
    throw new ClientError(
      "other_credential",
      t(transport === "ssh" ? "git.takesKey" : "git.takesToken", { url, target: label(target) }),
      409,
    );
  }
}

async function linkOf(context: CommandContext, api: PanelApi, target: ServiceRef) {
  const repository = await api.box.repository(target);
  if (repository.link === null) {
    throw new ClientError(
      "repository_not_linked",
      context.t("git.linkFirst", { target: label(target) }),
      409,
    );
  }
  return { repository, link: repository.link };
}

/** Shows the half of the key that goes on the repository, after making the key when there is none yet. */
async function key(context: CommandContext, next: number): Promise<CommandResult> {
  const { t, flags } = context;
  const target = await onlyService(context, next);
  if (flags.new === true && flags.delete === true) {
    throw usage(t("usage.keyBothWays"));
  }
  if (flags.delete === true) {
    requireYes(context, t("confirm.gitDeleteKey"));
    const { api } = await asPerson(context);
    const repository = await api.box.deleteRepositoryKey(target);
    return { data: repository, text: () => t("git.keyDeleted", { target: label(target) }) };
  }
  const { api } = await asPerson(context);
  const { repository, link: linked } = await linkOf(context, api, target);
  assertOpensWith(context, target, linked, "ssh");
  const replaces = linked.sshKey !== null && flags.new === true;
  if (replaces) {
    requireYes(context, t("confirm.gitNewKey"));
  }
  const made = linked.sshKey === null || replaces ? await api.box.makeRepositoryKey(target) : repository;
  const notes = bitbucketNotes(context, target, linked.url);
  return {
    data: made,
    text: () =>
      [
        made.link?.sshKey?.publicKey.trim() ?? "-",
        context.styles.dim(t(notes.length === 0 ? "git.keyHint" : "git.keyHintRead", { url: linked.url })),
        ...notes.map(context.styles.dim),
      ].join("\n"),
  };
}

/** The token is asked for, or read from standard input. It is never an argument, and never shown. */
async function token(context: CommandContext, next: number): Promise<CommandResult> {
  const { t, flags } = context;
  const target = await onlyService(context, next);
  if (flags.delete === true) {
    requireYes(context, t("confirm.gitDeleteToken", { target: label(target) }));
    const { api } = await asPerson(context);
    const repository = await api.box.deleteRepositoryToken(target);
    return { data: repository, text: () => t("git.tokenDeleted", { target: label(target) }) };
  }
  const { api } = await asPerson(context);
  const { link: linked } = await linkOf(context, api, target);
  assertOpensWith(context, target, linked, "https");
  const username = textFlag(context, "username") ?? tokenUsernameFor(linked.url);
  if (username === "") {
    throw usage(t("usage.gitUsername", { url: linked.url }));
  }
  const secret = (await context.readSecret(t("git.tokenPrompt", { url: linked.url }))).trim();
  if (secret === "") {
    throw usage(t("usage.gitToken"));
  }
  const repository = await api.box.saveRepositoryToken(target, { username, token: secret });
  return {
    data: repository,
    text: () =>
      [
        t("git.tokenSaved", { target: label(target), username }),
        context.styles.dim(t("git.nextTest", { target: label(target) })),
      ].join("\n"),
  };
}

async function test(context: CommandContext, next: number): Promise<CommandResult> {
  const { t } = context;
  const target = await onlyService(context, next);
  const access = await context.api.box.testRepository(target);
  if (!access.read) {
    // A script that goes on after this needs to be told it can't.
    if (context.mode === "json") {
      context.print(JSON.stringify(access, null, 2));
    }
    throw new ClientError("action_failed", t("git.cannotRead", { reason: access.detail }));
  }
  return {
    data: access,
    text: () =>
      [
        access.write === true ? t("git.canWrite") : t("git.readOnly", { reason: access.detail }),
        t("git.remoteBranches", {
          main: access.defaultBranch ?? "-",
          branches: access.branches.join(", ") || "-",
        }),
      ].join("\n"),
  };
}

// ---- working on it ----

async function clone(context: CommandContext, next: number): Promise<CommandResult> {
  const { t, api, styles } = context;
  const target = await onlyService(context, next);
  const replace = context.flags.replace === true;
  if (replace) {
    requireYes(context, t("confirm.gitReplace", { target: label(target) }));
  }
  const action = await api.box.clone(target, { branch: textFlag(context, "branch") ?? null, replace });
  return followed(context, action, target, async (ended) => {
    // It ran when the box started, before these files were there.
    const { hooks } = await api.box.detail(target);
    return hooks.start.trim() === ""
      ? ended
      : {
          ...ended,
          text: () =>
            [ended.text(), styles.dim(t("git.nextStartHook", { target: label(target) }))].join("\n"),
        };
  });
}

async function diff(context: CommandContext, next: number): Promise<CommandResult> {
  const { target, value: path } = await serviceBefore(context, next, "<file>");
  const found = await context.api.box.repositoryDiff(target, path);
  return {
    data: found,
    text: () =>
      found.binary
        ? context.t("git.binary", { path, kind: context.t(`git.kind.${found.kind}`) })
        : [found.text.trimEnd(), ...(found.truncated ? [context.t("git.truncated")] : [])].join("\n"),
  };
}

/** `Ada Lovelace <ada@example.com>`, as Git writes an author. */
function authorFrom(
  context: CommandContext,
  identity: BoxWorkingCopy["identity"],
): CommitBoxRepositoryRequest["author"] {
  const value = textFlag(context, "author");
  if (value === undefined) {
    if (identity === null) {
      throw usage(context.t("usage.gitAuthor"));
    }
    return identity;
  }
  const [, name, email] = /^\s*([^<>]+?)\s*<\s*([^<>\s]+)\s*>\s*$/.exec(value) ?? [];
  if (name === undefined || email === undefined) {
    throw usage(context.t("usage.gitAuthorForm", { value }));
  }
  return { name, email };
}

/** The changed files named with --file, each of them or every one in a folder, or all of them. */
function chosenPaths(context: CommandContext, copy: BoxWorkingCopy, named: readonly string[]): string[] {
  const { t } = context;
  if (context.flags.all === true) {
    const left = copy.changes.filter(({ committable }) => !committable).map(({ path }) => path);
    if (left.length > 0) {
      context.warn(t("git.leftOut", { files: left.join(", ") }));
    }
    if (copy.changesOmitted > 0) {
      context.warn(t("git.moreToCommit", { count: copy.changesOmitted }));
    }
    const paths = copy.changes.filter(({ committable }) => committable).map(({ path }) => path);
    if (paths.length === 0) {
      throw new ClientError("nothing_to_commit", t("git.nothingToCommit"), 409);
    }
    return paths;
  }
  const chosen = named.map((name) => {
    const wanted = name.replace(/^\.\//, "").replace(/\/+$/, "");
    return {
      name,
      paths: copy.changes
        .filter(({ path, committable }) => path === wanted || (committable && path.startsWith(`${wanted}/`)))
        .map(({ path }) => path),
    };
  });
  const unchanged = chosen.filter(({ paths }) => paths.length === 0).map(({ name }) => name);
  if (unchanged.length > 0) {
    throw new ClientError("nothing_to_commit", t("git.unchanged", { files: unchanged.join(", ") }), 409);
  }
  return [...new Set(chosen.flatMap(({ paths }) => paths))];
}

async function commit(context: CommandContext, next: number): Promise<CommandResult> {
  const { t, api } = context;
  const files = (context.flags.file as string[] | undefined) ?? [];
  if ((context.flags.all === true) === files.length > 0) {
    throw usage(t("usage.gitFiles"));
  }
  // Repeated, each one is a paragraph, as with git itself.
  const message = ((context.flags.message as string[] | undefined) ?? []).join("\n\n").trim();
  if (message === "") {
    throw usage(t("usage.gitMessage"));
  }
  const target = await onlyService(context, next);
  const copy = await workingCopyOf(context, api, target);
  if (copy.branch === null) {
    throw new ClientError("no_branch", t("git.needsBranch"), 409);
  }
  const action = await api.box.commit(target, {
    paths: chosenPaths(context, copy, files),
    message,
    author: authorFrom(context, copy.identity),
    branch: copy.branch,
    head: copy.head,
  });
  return followed(context, action, target);
}

async function push(context: CommandContext, next: number): Promise<CommandResult> {
  const { t } = context;
  const target = await onlyService(context, next);
  const { api } = await asPerson(context);
  const { link: linked } = await linkOf(context, api, target);
  const copy = await workingCopyOf(context, api, target);
  const to = textFlag(context, "to") ?? copy.branch;
  if (copy.head === null || to === null) {
    throw new ClientError("no_branch", t(copy.head === null ? "git.noCommit" : "git.needsBranch"), 409);
  }
  const toFollowed = to === copy.follows;
  if (toFollowed && copy.behind > 0) {
    throw new ClientError("behind", t("git.pullFirst", { branch: to, count: copy.behind }), 409);
  }
  if (toFollowed && copy.ahead === 0) {
    return { data: copy, text: () => t("git.nothingToPush", { branch: to }) };
  }
  // For another branch than the one it follows, what counts is what no branch there has yet.
  const count = toFollowed ? copy.ahead : copy.commits.length + copy.commitsOmitted;
  requireYes(
    context,
    t(count === 0 ? "confirm.gitPushBranch" : "confirm.gitPush", {
      count,
      commit: copy.head.slice(0, SHORT_SHA),
      branch: to,
      url: linked.url,
    }),
  );
  const action = await api.box.push(target, { to, commit: copy.head });
  return followed(context, action, target);
}

const FORMS: Readonly<Record<string, Form>> = {
  "": { run: show },
  status: { run: show },
  link: { flags: ["folder"], run: link },
  unlink: { flags: ["yes"], run: unlink },
  key: { flags: ["new", "delete", "yes"], run: key },
  token: { flags: ["username", "delete", "yes"], run: token },
  test: { run: test },
  clone: { flags: ["branch", "replace", "yes", "detach"], run: clone },
  pull: {
    flags: ["detach"],
    async run(context, next) {
      const target = await onlyService(context, next);
      return followed(context, await context.api.box.pull(target), target);
    },
  },
  branch: {
    flags: ["create", "detach"],
    async run(context, next) {
      const { target, value: name } = await serviceBefore(context, next, "<branch>");
      const create = context.flags.create === true;
      return followed(context, await context.api.box.switchBranch(target, { name, create }), target);
    },
  },
  diff: { run: diff },
  commit: { flags: ["message", "all", "file", "author", "detach"], run: commit },
  push: { flags: ["to", "yes", "detach"], run: push },
};

export const GIT_COMMAND: Command = {
  name: "git",
  group: "everyday",
  verbs: Object.keys(FORMS).filter((form) => form !== ""),
  args: "[<project>/<service>]",
  more: [
    "git link [<project>/<service>] <address> [--folder web]",
    "git key [<project>/<service>] [--new --yes | --delete --yes]",
    "git token [<project>/<service>] [--username <name>] [--delete --yes]",
    "git test [<project>/<service>]",
    "git clone [<project>/<service>] [--branch main] [--replace --yes]",
    "git branch [<project>/<service>] <branch> [--create]",
    "git diff [<project>/<service>] <file>",
    'git commit [<project>/<service>] -m <message> (--all | --file <path>…) [--author "Ada <ada@example.com>"]',
    "git pull [<project>/<service>]",
    "git push [<project>/<service>] [--to <branch>] --yes",
    "git unlink [<project>/<service>] --yes",
  ],
  options: {
    folder: { type: "string", description: "flag.gitFolder" },
    new: { type: "boolean", description: "flag.newKey" },
    delete: { type: "boolean", description: "flag.deleteCredential" },
    username: { type: "string", description: "flag.username" },
    branch: { type: "string", description: "flag.cloneBranch" },
    replace: { type: "boolean", description: "flag.replace" },
    create: { type: "boolean", description: "flag.createBranch" },
    message: { type: "string", short: "m", multiple: true, description: "flag.message" },
    all: { type: "boolean", short: "a", description: "flag.allChanges" },
    file: { type: "string", multiple: true, description: "flag.commitFile" },
    author: { type: "string", description: "flag.author" },
    to: { type: "string", description: "flag.pushTo" },
    ...detachOption,
    ...yesOption,
  },
  run: (context) => runForm(context, "git", FORMS),
};
