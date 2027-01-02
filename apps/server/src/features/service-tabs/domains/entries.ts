import type { DomainEntry } from "@opsifier/contract";
import type { AppDeps } from "../../../core/context";
import { passwordAskedBy } from "../../server-purpose/asked";
import { requireService, type ServiceTarget } from "../../services/service";
import type { DomainRow } from "./repo";
import { listDomainRows, toEntry } from "./service";

/** A domain as its service shows it, with who asks for a password there. */
export const entryOf = (deps: Pick<AppDeps, "db">, target: ServiceTarget, row: DomainRow): DomainEntry => ({
  ...toEntry(row),
  passwordAskedBy: passwordAskedBy(deps.db, requireService(deps, target).spec, row),
});

export const listDomainEntries = (deps: Pick<AppDeps, "db">, target: ServiceTarget): DomainEntry[] =>
  listDomainRows(deps.db, target).map((row) => entryOf(deps, target, row));
