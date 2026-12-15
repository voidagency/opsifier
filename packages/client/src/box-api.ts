import type {
  ActionEntry,
  BoxDependencies,
  BoxDetail,
  BoxHooks,
  BoxIdeStatus,
  BoxPresetId,
  BoxProcessesStatus,
  BoxRepository,
  BoxRepositoryAccess,
  BoxRepositoryStatus,
  CloneBoxRepositoryRequest,
  CommitBoxRepositoryRequest,
  CreateBoxRequest,
  IssueBoxIdeTokenRequest,
  IssuedBoxIdeToken,
  PushBoxRepositoryRequest,
  RepositoryDiff,
  SaveBoxModulesRequest,
  SaveBoxProcessesRequest,
  SaveBoxRepositoryRequest,
  SaveBoxRepositoryTokenRequest,
  ServiceDetail,
  SwitchBoxBranchRequest,
  UpdateBoxDependenciesRequest,
} from "@opsifier/contract";
import type { RouteRef, ServiceRef } from "./api";
import { BARE_NOT_FOUND, ClientError } from "./errors";
import type { RequestOptions } from "./http";

const BOX = "/api/v1/projects/{project}/services/{service}/box";
const REPOSITORY = `${BOX}/repository` as const;

/** The routes of a box, listed with the others in `ROUTES`. */
export const BOX_ROUTES = {
  createBox: { method: "POST", path: "/api/v1/projects/{project}/box" },
  box: { method: "GET", path: BOX },
  applyBoxPreset: { method: "POST", path: `${BOX}/preset` },
  saveBoxModules: { method: "PUT", path: `${BOX}/modules` },
  saveBoxProcesses: { method: "PUT", path: `${BOX}/processes` },
  boxProcesses: { method: "GET", path: `${BOX}/processes/status` },
  restartBoxProcess: { method: "POST", path: `${BOX}/processes/{process}/restart` },
  saveBoxHooks: { method: "PUT", path: `${BOX}/hooks` },
  boxEditor: { method: "GET", path: `${BOX}/ide` },
  saveBoxEditor: { method: "PUT", path: `${BOX}/ide` },
  issueBoxEditorToken: { method: "POST", path: `${BOX}/ide/token` },
  revokeBoxEditorToken: { method: "DELETE", path: `${BOX}/ide/token` },
  boxDependencies: { method: "GET", path: `${BOX}/dependencies` },
  checkBoxDependencies: { method: "POST", path: `${BOX}/dependencies/check` },
  updateBoxDependencies: { method: "POST", path: `${BOX}/dependencies/update` },
  boxRepository: { method: "GET", path: REPOSITORY },
  linkBoxRepository: { method: "PUT", path: REPOSITORY },
  unlinkBoxRepository: { method: "DELETE", path: REPOSITORY },
  makeBoxRepositoryKey: { method: "POST", path: `${REPOSITORY}/ssh-key` },
  deleteBoxRepositoryKey: { method: "DELETE", path: `${REPOSITORY}/ssh-key` },
  saveBoxRepositoryToken: { method: "PUT", path: `${REPOSITORY}/token` },
  deleteBoxRepositoryToken: { method: "DELETE", path: `${REPOSITORY}/token` },
  testBoxRepository: { method: "POST", path: `${REPOSITORY}/test` },
  boxRepositoryStatus: { method: "GET", path: `${REPOSITORY}/status` },
  boxRepositoryDiff: { method: "GET", path: `${REPOSITORY}/diff` },
  cloneBoxRepository: { method: "POST", path: `${REPOSITORY}/clone` },
  pullBoxRepository: { method: "POST", path: `${REPOSITORY}/pull` },
  switchBoxBranch: { method: "POST", path: `${REPOSITORY}/branch` },
  commitBoxRepository: { method: "POST", path: `${REPOSITORY}/commit` },
  pushBoxRepository: { method: "POST", path: `${REPOSITORY}/push` },
} as const satisfies Record<string, RouteRef>;

type Call = <T>(route: RouteRef, params?: Record<string, string>, options?: RequestOptions) => Promise<T>;

/**
 * The panel answers 404 for a service that is not a box, and for something missing inside one, as it does
 * for a service that is not there. The service is looked up before that answer is passed on, so that only
 * the last of the three reads as if it could be out of reach.
 */
function tellingWhatIsMissing(ask: Call, lookUp: (target: ServiceRef) => Promise<ServiceDetail>): Call {
  return async <T>(route: RouteRef, params: Record<string, string> = {}, options?: RequestOptions) => {
    try {
      return await ask<T>(route, params, options);
    } catch (error) {
      const { project, service } = params;
      const says = error instanceof ClientError && error.status === 404 ? error.message : BARE_NOT_FOUND;
      if (says === BARE_NOT_FOUND || project === undefined || service === undefined) {
        throw error;
      }
      const found = await lookUp({ project, service }).catch(() => undefined);
      if (found === undefined) {
        throw error;
      }
      throw found.type === "box"
        ? new ClientError("not_in_box", says, 404)
        : new ClientError("not_a_box", `${project}/${service} is not a box.`, 404);
    }
  };
}

/**
 * The calls about a box. Linking its repository, giving it a key or a token, sending its commits and
 * opening its editor take a person's session: the panel refuses them to any API key.
 */
export function boxApi(ask: Call, lookUp: (target: ServiceRef) => Promise<ServiceDetail>) {
  const call = tellingWhatIsMissing(ask, lookUp);
  return {
    create: (project: string, request: CreateBoxRequest) =>
      call<ServiceDetail>(BOX_ROUTES.createBox, { project }, { body: request }),
    detail: (target: ServiceRef) => call<BoxDetail>(BOX_ROUTES.box, target),
    /** Replaces the modules, processes and hooks, and leaves every file alone. */
    applyPreset: (target: ServiceRef, preset: BoxPresetId) =>
      call<BoxDetail>(BOX_ROUTES.applyBoxPreset, target, { body: { preset } }),
    /** The whole configuration each time: a module that is not sent is off. */
    saveModules: (target: ServiceRef, modules: SaveBoxModulesRequest) =>
      call<BoxDetail>(BOX_ROUTES.saveBoxModules, target, { body: modules }),
    /** The whole list each time. */
    saveProcesses: (target: ServiceRef, request: SaveBoxProcessesRequest) =>
      call<BoxDetail>(BOX_ROUTES.saveBoxProcesses, target, { body: request }),
    processes: (target: ServiceRef) => call<BoxProcessesStatus>(BOX_ROUTES.boxProcesses, target),
    restartProcess: (target: ServiceRef, process: string) =>
      call<ActionEntry>(BOX_ROUTES.restartBoxProcess, { ...target, process }),
    saveHooks: (target: ServiceRef, hooks: BoxHooks) =>
      call<BoxDetail>(BOX_ROUTES.saveBoxHooks, target, { body: hooks }),

    editor: (target: ServiceRef) => call<BoxIdeStatus>(BOX_ROUTES.boxEditor, target),
    saveEditor: (target: ServiceRef, enabled: boolean) =>
      call<BoxIdeStatus>(BOX_ROUTES.saveBoxEditor, target, { body: { enabled } }),
    /** The token is in this answer and nowhere else. It ends the one before it. */
    issueEditorToken: (target: ServiceRef, request: IssueBoxIdeTokenRequest) =>
      call<IssuedBoxIdeToken>(BOX_ROUTES.issueBoxEditorToken, target, { body: request }),
    revokeEditorToken: (target: ServiceRef) => call<BoxIdeStatus>(BOX_ROUTES.revokeBoxEditorToken, target),

    /** What the last check found, and what the last update did. */
    dependencies: (target: ServiceRef) => call<BoxDependencies>(BOX_ROUTES.boxDependencies, target),
    checkDependencies: (target: ServiceRef) => call<ActionEntry>(BOX_ROUTES.checkBoxDependencies, target),
    updateDependencies: (target: ServiceRef, request: UpdateBoxDependenciesRequest) =>
      call<ActionEntry>(BOX_ROUTES.updateBoxDependencies, target, { body: request }),

    repository: (target: ServiceRef) => call<BoxRepository>(BOX_ROUTES.boxRepository, target),
    linkRepository: (target: ServiceRef, request: SaveBoxRepositoryRequest) =>
      call<BoxRepository>(BOX_ROUTES.linkBoxRepository, target, { body: request }),
    unlinkRepository: (target: ServiceRef) => call<BoxRepository>(BOX_ROUTES.unlinkBoxRepository, target),
    /** Makes a key in place of the one there was. The half for the repository is in the answer. */
    makeRepositoryKey: (target: ServiceRef) => call<BoxRepository>(BOX_ROUTES.makeBoxRepositoryKey, target),
    deleteRepositoryKey: (target: ServiceRef) =>
      call<BoxRepository>(BOX_ROUTES.deleteBoxRepositoryKey, target),
    saveRepositoryToken: (target: ServiceRef, request: SaveBoxRepositoryTokenRequest) =>
      call<BoxRepository>(BOX_ROUTES.saveBoxRepositoryToken, target, { body: request }),
    deleteRepositoryToken: (target: ServiceRef) =>
      call<BoxRepository>(BOX_ROUTES.deleteBoxRepositoryToken, target),
    testRepository: (target: ServiceRef) =>
      call<BoxRepositoryAccess>(BOX_ROUTES.testBoxRepository, target, { timeoutMs: 120_000 }),
    /** Where the box's copy stands: its branch, its changes and its commits. Git is asked in the box. */
    repositoryStatus: (target: ServiceRef) =>
      call<BoxRepositoryStatus>(BOX_ROUTES.boxRepositoryStatus, target, { timeoutMs: 120_000 }),
    repositoryDiff: (target: ServiceRef, path: string) =>
      call<RepositoryDiff>(BOX_ROUTES.boxRepositoryDiff, target, { query: { path }, timeoutMs: 120_000 }),
    clone: (target: ServiceRef, request: CloneBoxRepositoryRequest) =>
      call<ActionEntry>(BOX_ROUTES.cloneBoxRepository, target, { body: request }),
    pull: (target: ServiceRef) => call<ActionEntry>(BOX_ROUTES.pullBoxRepository, target),
    switchBranch: (target: ServiceRef, request: SwitchBoxBranchRequest) =>
      call<ActionEntry>(BOX_ROUTES.switchBoxBranch, target, { body: request }),
    commit: (target: ServiceRef, request: CommitBoxRepositoryRequest) =>
      call<ActionEntry>(BOX_ROUTES.commitBoxRepository, target, { body: request }),
    push: (target: ServiceRef, request: PushBoxRepositoryRequest) =>
      call<ActionEntry>(BOX_ROUTES.pushBoxRepository, target, { body: request }),
  };
}

export type BoxApi = ReturnType<typeof boxApi>;
