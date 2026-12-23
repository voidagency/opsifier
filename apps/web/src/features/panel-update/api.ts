import {
  type ApplyPanelUpdateRequest,
  actionEntry,
  panelUpdateStatus,
  type RollbackPanelRequest,
} from "@opsifier/contract";
import { api } from "../../lib/api";
import { keyOn, pathOn } from "../nodes/chosen";

export const updateStatusKey = ["system", "update"] as const;

/** Only the server ever talks to the release feed: this asks the server, or a node, what it last learned. */
export const updateStatusQuery = (node: string | null) => ({
  queryKey: keyOn(node, updateStatusKey),
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api.get(pathOn(node, "/system/update"), { schema: panelUpdateStatus, signal }),
  retry: false,
});

export const checkForUpdate = () => api.post("/system/update/check", { schema: panelUpdateStatus });

export const applyUpdate = (request: ApplyPanelUpdateRequest) =>
  api.post("/system/update", { body: request, schema: actionEntry });

export const getAction = (id: string, signal?: AbortSignal) =>
  api.get(`/actions/${id}`, { schema: actionEntry, signal });

export const rollbackUpdate = (node: string | null, request: RollbackPanelRequest) =>
  api.post(pathOn(node, "/system/update/rollback"), { body: request, schema: actionEntry });
