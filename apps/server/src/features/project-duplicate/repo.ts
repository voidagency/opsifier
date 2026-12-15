import { eq } from "drizzle-orm";
import type { DbHandle } from "../../core/db";
import { projectMembers } from "../../core/db/schema";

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
