import {
  type ActionEntry,
  actionEntry,
  backupConfigEntry,
  backupsDocument,
  databaseNameList,
  type ImportFilesRequest,
  type ImportSqlRequest,
  importOptions,
  type ResolveRestoreRequest,
  type RestoreBackupRequest,
  type RestoreFromPathRequest,
  type RunBackupRequest,
  restoreEntry,
  type SaveBackupConfigRequest,
  storageProviderOptions,
} from "@opsifier/contract";
import { queryOptions } from "@tanstack/react-query";
import { api, apiUrl, type UploadOptions } from "../../lib/api";
import { withBinding } from "../../lib/session-binding";
import { serviceKey } from "../services/api";

const base = (project: string, service: string) => `/projects/${project}/services/${service}/backups`;

export const backupsKey = (project: string, service: string) =>
  [...serviceKey(project, service), "backups"] as const;

export const backupsQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: backupsKey(project, service),
    queryFn: ({ signal }) => api.get(base(project, service), { schema: backupsDocument, signal }),
    staleTime: 0,
  });

export const destinationsQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: [...backupsKey(project, service), "destinations"] as const,
    queryFn: ({ signal }) =>
      api.get(`${base(project, service)}/destinations`, { schema: storageProviderOptions, signal }),
    staleTime: 0,
  });

export const databasesQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: [...backupsKey(project, service), "databases"] as const,
    queryFn: ({ signal }) =>
      api.get(`${base(project, service)}/databases`, { schema: databaseNameList, signal }),
    staleTime: 0,
    retry: false,
  });

/**
 * Where a browser fetches one stored file from. It is a plain link: the session cookie goes with it,
 * and over plain HTTP the session's second secret is in the address.
 */
export const backupDownloadUrl = (project: string, service: string, id: string): string =>
  withBinding(apiUrl(`${base(project, service)}/${encodeURIComponent(id)}/download`));

export const backupsApi = {
  createConfig: (project: string, service: string, body: SaveBackupConfigRequest) =>
    api.post(`${base(project, service)}/configs`, { body, schema: backupConfigEntry }),
  updateConfig: (project: string, service: string, id: string, body: SaveBackupConfigRequest) =>
    api.put(`${base(project, service)}/configs/${id}`, { body, schema: backupConfigEntry }),
  deleteConfig: (project: string, service: string, id: string) =>
    api.delete(`${base(project, service)}/configs/${id}`),
  run: (project: string, service: string, id: string, body: RunBackupRequest) =>
    api.post(`${base(project, service)}/configs/${id}/run`, { body, schema: actionEntry }),
  restore: (project: string, service: string, id: string, body: RestoreBackupRequest) =>
    api.post(`${base(project, service)}/${id}/restore`, { body, schema: actionEntry }),
  restoreFromPath: (project: string, service: string, body: RestoreFromPathRequest) =>
    api.post(`${base(project, service)}/restore`, { body, schema: actionEntry }),
  removeBackup: (project: string, service: string, id: string) =>
    api.delete(`${base(project, service)}/${id}`, { schema: actionEntry }),
  resolveRestore: (project: string, service: string, id: string, body: ResolveRestoreRequest) =>
    api.post(`${base(project, service)}/restores/${id}/resolve`, { body, schema: restoreEntry }),
  discardEarlierCopy: (project: string, service: string, id: string, body: ResolveRestoreRequest) =>
    api.post(`${base(project, service)}/restores/${id}/discard-earlier-copy`, { body, schema: restoreEntry }),
};

const importBase = (project: string, service: string) => `/projects/${project}/services/${service}/import`;

/** What can be brought into this service from a file made elsewhere. */
export const importOptionsQuery = (project: string, service: string) =>
  queryOptions({
    queryKey: [...serviceKey(project, service), "import"] as const,
    queryFn: ({ signal }) => api.get(importBase(project, service), { schema: importOptions, signal }),
    staleTime: 0,
  });

export type SendingOptions = Required<Pick<UploadOptions<unknown>, "signal" | "onProgress">>;

/** A file on this device, which is sent, or one already at a storage provider, which is named. */
export type ImportSource = ({ file: File } & SendingOptions) | { storageProviderId: string; path: string };

type ImportChoices<T> = Omit<T, "storageProviderId" | "path">;

/** What is asked is the same either way. It goes in the address when the body is the file. */
function startImport(
  path: string,
  source: ImportSource,
  choices: ImportChoices<ImportSqlRequest> | ImportChoices<ImportFilesRequest>,
): Promise<ActionEntry> {
  if (!("file" in source)) {
    return api.post(path, { body: { ...source, ...choices }, schema: actionEntry });
  }
  const { file, ...sending } = source;
  const query = { fileName: file.name, ...choices };
  return api.upload("POST", `${path}/upload`, file, { query, schema: actionEntry, ...sending });
}

export const importApi = {
  sql: (project: string, service: string, source: ImportSource, choices: ImportChoices<ImportSqlRequest>) =>
    startImport(`${importBase(project, service)}/sql`, source, choices),
  files: (
    project: string,
    service: string,
    source: ImportSource,
    choices: ImportChoices<ImportFilesRequest>,
  ) => startImport(`${importBase(project, service)}/files`, source, choices),
};
