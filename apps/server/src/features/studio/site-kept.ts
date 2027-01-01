import { type StudioSite, studioSite } from "@opsifier/contract";
import { z } from "zod";
import type { AppDeps } from "../../core/context";
import { findServiceById } from "../services/repo";

/** The site a project shows, as its row keeps it: by its service's identifier too, since that one can be renamed. */
const keptSite = studioSite.extend({ serviceId: z.string() });
export type KeptSite = z.infer<typeof keptSite>;

/** The site a project shows, by the name its service has now. Null for a project that runs its own server. */
export function readSite(deps: Pick<AppDeps, "db">, kept: string | null): KeptSite | null {
  if (kept === null) {
    return null;
  }
  const parsed = keptSite.safeParse(JSON.parse(kept));
  if (!parsed.success) {
    return null;
  }
  const record = findServiceById(deps.db, parsed.data.serviceId);
  return record === undefined
    ? parsed.data
    : { ...parsed.data, project: record.projectName, service: record.name };
}

/** A site as people see it: the identifier is the panel's to know. */
export function publicSite(site: KeptSite | null): StudioSite | null {
  if (site === null) {
    return null;
  }
  const { serviceId: _serviceId, ...shown } = site;
  return shown;
}
