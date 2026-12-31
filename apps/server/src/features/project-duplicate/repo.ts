import { and, eq } from "drizzle-orm";
import type { DbHandle } from "../../core/db";
import { nodeServices, projectMembers } from "../../core/db/schema";

/** What this panel has down as being on a node in one project, services whose creation is under way included. */
export const namesOnNode = (db: DbHandle, project: string, nodeId: string): string[] =>
  db
    .select({ name: nodeServices.name })
    .from(nodeServices)
    .where(and(eq(nodeServices.projectName, project), eq(nodeServices.nodeId, nodeId)))
    .orderBy(nodeServices.name)
    .all()
    .map(({ name }) => name);

/** Gives everyone who reaches one project the same role in another. Returns how many there were. */
export function copyMemberships(db: DbHandle, from: string, to: string, now: Date): number {
  const rows = db.select().from(projectMembers).where(eq(projectMembers.projectName, from)).all();
  if (rows.length > 0) {
    db.insert(projectMembers)
      .values(
        rows.map((row) => ({
          userId: row.userId,
          projectName: to,
          role: row.role,
          createdAt: now,
          updatedAt: now,
        })),
      )
      .run();
  }
  return rows.length;
}
