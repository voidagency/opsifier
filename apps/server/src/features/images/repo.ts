import { IMAGE_BUILDS_KEPT, type RepositoryRef } from "@opsifier/contract";
import {
  and,
  asc,
  count,
  countDistinct,
  desc,
  eq,
  getTableColumns,
  gte,
  inArray,
  isNotNull,
  lt,
  max,
  ne,
  notInArray,
  type SQL,
  sql,
} from "drizzle-orm";
import type { Db, DbHandle } from "../../core/db";
import {
  imageBuilders,
  imageBuilds,
  imageDestinations,
  imageKnownRefs,
  images,
  imageTags,
  imageTroubles,
} from "../../core/db/schema";

export type DestinationRow = typeof imageDestinations.$inferSelect;
export type BuilderRow = typeof imageBuilders.$inferSelect;
export type ImageRow = typeof images.$inferSelect;
export type BuildRow = typeof imageBuilds.$inferSelect;
export type TagRow = typeof imageTags.$inferSelect;
export type TroubleRow = typeof imageTroubles.$inferSelect;
export type KnownRef = typeof imageKnownRefs.$inferSelect;

// Destinations.

export const listDestinations = (db: DbHandle): DestinationRow[] =>
  db.select().from(imageDestinations).orderBy(asc(imageDestinations.name)).all();

export const findDestination = (db: DbHandle, id: string): DestinationRow | undefined =>
  db.select().from(imageDestinations).where(eq(imageDestinations.id, id)).get();

export const findDestinationByName = (db: DbHandle, name: string): DestinationRow | undefined =>
  db.select().from(imageDestinations).where(eq(imageDestinations.name, name)).get();

export const insertDestination = (
  db: DbHandle,
  values: typeof imageDestinations.$inferInsert,
): DestinationRow => db.insert(imageDestinations).values(values).returning().get();

export const updateDestination = (
  db: DbHandle,
  id: string,
  changes: Partial<Omit<DestinationRow, "id">>,
): DestinationRow | undefined =>
  db.update(imageDestinations).set(changes).where(eq(imageDestinations.id, id)).returning().get();

export const deleteDestination = (db: DbHandle, id: string): void => {
  db.delete(imageDestinations).where(eq(imageDestinations.id, id)).run();
};

// Builders.

export const listBuilders = (db: DbHandle): BuilderRow[] =>
  db.select().from(imageBuilders).orderBy(asc(imageBuilders.createdAt), asc(imageBuilders.id)).all();

export const findBuilder = (db: DbHandle, id: string): BuilderRow | undefined =>
  db.select().from(imageBuilders).where(eq(imageBuilders.id, id)).get();

/** One server at most builds the images that name none: the one before gives its place in the same breath. */
export function saveBuilder(db: Db, values: typeof imageBuilders.$inferInsert): BuilderRow {
  return db.transaction((tx) => {
    if (values.isDefault === true) {
      tx.update(imageBuilders).set({ isDefault: false }).where(eq(imageBuilders.isDefault, true)).run();
    }
    const { id: _id, createdAt: _createdAt, ...changes } = values;
    return tx
      .insert(imageBuilders)
      .values(values)
      .onConflictDoUpdate({ target: imageBuilders.id, set: changes })
      .returning()
      .get();
  });
}

export const updateBuilder = (
  db: DbHandle,
  id: string,
  changes: Partial<Omit<BuilderRow, "id">>,
): BuilderRow | undefined =>
  db.update(imageBuilders).set(changes).where(eq(imageBuilders.id, id)).returning().get();

export const deleteBuilder = (db: DbHandle, id: string): void => {
  db.delete(imageBuilders).where(eq(imageBuilders.id, id)).run();
};

// Images.

export const findImage = (db: DbHandle, project: string, name: string): ImageRow | undefined =>
  db
    .select()
    .from(images)
    .where(and(eq(images.projectName, project), eq(images.name, name)))
    .get();

export const findImageById = (db: DbHandle, id: string): ImageRow | undefined =>
  db.select().from(images).where(eq(images.id, id)).get();

/** The image a signal belongs to, by what names it in its address. */
export const findImageBySignal = (db: DbHandle, signalId: string): ImageRow | undefined =>
  db.select().from(images).where(eq(images.signalId, signalId)).get();

/** By project and name. Null for those of every project. */
export const listImages = (db: DbHandle, projects: readonly string[] | null = null): ImageRow[] =>
  db
    .select()
    .from(images)
    .where(projects === null ? undefined : inArray(images.projectName, [...projects]))
    .orderBy(asc(images.projectName), asc(images.name))
    .all();

export const countImages = (db: DbHandle, project: string): number =>
  db.select({ count: count() }).from(images).where(eq(images.projectName, project)).get()?.count ?? 0;

export const insertImage = (db: DbHandle, values: typeof images.$inferInsert): ImageRow =>
  db.insert(images).values(values).returning().get();

export const updateImageRow = (
  db: DbHandle,
  id: string,
  changes: Partial<Omit<ImageRow, "id">>,
): ImageRow | undefined => db.update(images).set(changes).where(eq(images.id, id)).returning().get();

/** Its builds and its names go with it. What the registries hold stays there. */
export const deleteImageRow = (db: DbHandle, id: string): void => {
  db.delete(images).where(eq(images.id, id)).run();
};

// The branches and tags of its repository.

export const listKnownRefs = (db: DbHandle, imageId: string): KnownRef[] =>
  db.select().from(imageKnownRefs).where(eq(imageKnownRefs.imageId, imageId)).all();

export const findKnownRef = (
  db: DbHandle,
  imageId: string,
  kind: KnownRef["kind"],
  name: string,
): KnownRef | undefined =>
  db
    .select()
    .from(imageKnownRefs)
    .where(
      and(eq(imageKnownRefs.imageId, imageId), eq(imageKnownRefs.kind, kind), eq(imageKnownRefs.name, name)),
    )
    .get();

/** Far below what one statement of SQLite takes. */
const REFS_AT_ONCE = 1000;

/** Where these are now. One that is not among them stays as it was known. */
export function noteRefs(
  db: DbHandle,
  imageId: string,
  refs: ReadonlyArray<Pick<RepositoryRef, "kind" | "name" | "commit">>,
): void {
  for (let from = 0; from < refs.length; from += REFS_AT_ONCE) {
    db.insert(imageKnownRefs)
      .values(
        refs
          .slice(from, from + REFS_AT_ONCE)
          .map(({ kind, name, commit }) => ({ imageId, kind, name, commit, movedTo: null })),
      )
      .onConflictDoUpdate({
        target: [imageKnownRefs.imageId, imageKnownRefs.kind, imageKnownRefs.name],
        set: { commit: sql`excluded.${sql.identifier("commit")}`, movedTo: null },
      })
      .run();
  }
}

/** Where a Git tag was moved to while its image stays that of the commit it is known at. */
export const noteMovedTag = (db: DbHandle, imageId: string, name: string, movedTo: string | null): void => {
  db.update(imageKnownRefs)
    .set({ movedTo })
    .where(
      and(eq(imageKnownRefs.imageId, imageId), eq(imageKnownRefs.kind, "tag"), eq(imageKnownRefs.name, name)),
    )
    .run();
};

export const forgetRefs = (db: DbHandle, imageId: string): void => {
  db.delete(imageKnownRefs).where(eq(imageKnownRefs.imageId, imageId)).run();
};

// Builds.

export type NewBuild = Omit<typeof imageBuilds.$inferInsert, "number" | "rank" | "status" | "queuedAt"> & {
  /** The place it takes among the image's builds. Its own number unless it is one done again. */
  rank?: number;
};

export function insertBuild(db: Db, values: NewBuild): BuildRow {
  return db.transaction((tx) => {
    const last = tx
      .select({ number: max(imageBuilds.number) })
      .from(imageBuilds)
      .where(eq(imageBuilds.imageId, values.imageId))
      .get();
    const number = (last?.number ?? 0) + 1;
    return tx
      .insert(imageBuilds)
      .values({
        ...values,
        number,
        rank: values.rank ?? number,
        status: "waiting",
        queuedAt: values.requestedAt,
      })
      .returning()
      .get();
  });
}

export const updateBuild = (
  db: DbHandle,
  id: string,
  changes: Partial<Omit<BuildRow, "id">>,
): BuildRow | undefined =>
  db.update(imageBuilds).set(changes).where(eq(imageBuilds.id, id)).returning().get();

export const findBuild = (db: DbHandle, imageId: string, number: number): BuildRow | undefined =>
  db
    .select()
    .from(imageBuilds)
    .where(and(eq(imageBuilds.imageId, imageId), eq(imageBuilds.number, number)))
    .get();

export const findBuildById = (db: DbHandle, id: string): BuildRow | undefined =>
  db.select().from(imageBuilds).where(eq(imageBuilds.id, id)).get();

/** The branch or the tag a commit was last built from, when this image was ever built from one there. */
export const findBuiltRef = (
  db: DbHandle,
  imageId: string,
  repository: string,
  commit: string,
): Pick<BuildRow, "refKind" | "refName"> | undefined =>
  db
    .select({ refKind: imageBuilds.refKind, refName: imageBuilds.refName })
    .from(imageBuilds)
    .where(
      and(
        eq(imageBuilds.imageId, imageId),
        eq(imageBuilds.repository, repository),
        eq(imageBuilds.commit, commit),
        ne(imageBuilds.refKind, "commit"),
      ),
    )
    .orderBy(desc(imageBuilds.number))
    .limit(1)
    .get();

/**
 * What this image weighed the time before, by the same recipe and for the same processor: a stage made to develop
 * weighs nothing like the one that is delivered. Null when it was never built that way.
 */
export const sizeBefore = (
  db: DbHandle,
  {
    imageId,
    number,
    platform,
    dockerfile,
    context,
    stage,
  }: Pick<BuildRow, "imageId" | "number" | "platform" | "dockerfile" | "context" | "stage">,
): number | null =>
  db
    .select({ sizeBytes: imageBuilds.sizeBytes })
    .from(imageBuilds)
    .where(
      and(
        eq(imageBuilds.imageId, imageId),
        lt(imageBuilds.number, number),
        eq(imageBuilds.platform, platform),
        eq(imageBuilds.dockerfile, dockerfile),
        eq(imageBuilds.context, context),
        eq(imageBuilds.stage, stage),
        isNotNull(imageBuilds.sizeBytes),
      ),
    )
    .orderBy(desc(imageBuilds.number))
    .limit(1)
    .get()?.sizeBytes ?? null;

/** One more than asked tells whether there are others. */
export function listBuilds(
  db: DbHandle,
  imageId: string,
  { limit, before }: { limit: number; before?: number | undefined },
): { rows: BuildRow[]; more: boolean } {
  const rows = db
    .select()
    .from(imageBuilds)
    .where(
      and(
        eq(imageBuilds.imageId, imageId),
        before === undefined ? undefined : lt(imageBuilds.number, before),
      ),
    )
    .orderBy(desc(imageBuilds.number))
    .limit(limit + 1)
    .all();
  return { rows: rows.slice(0, limit), more: rows.length > limit };
}

const OPEN_STATUSES = ["waiting", "running"] as const;

export interface OpenBuild {
  build: BuildRow;
  image: ImageRow;
}

/** What waits and what runs, whoever it belongs to, in the order it was asked for. */
export const listOpenBuilds = (db: DbHandle): OpenBuild[] =>
  db
    .select({ build: imageBuilds, image: images })
    .from(imageBuilds)
    .innerJoin(images, eq(images.id, imageBuilds.imageId))
    .where(inArray(imageBuilds.status, [...OPEN_STATUSES]))
    .orderBy(asc(imageBuilds.queuedAt), asc(imageBuilds.returns), asc(sql`${imageBuilds}.rowid`))
    .all();

export const listOpenBuildsOf = (db: DbHandle, imageId: string): BuildRow[] =>
  db
    .select()
    .from(imageBuilds)
    .where(and(eq(imageBuilds.imageId, imageId), inArray(imageBuilds.status, [...OPEN_STATUSES])))
    .orderBy(asc(imageBuilds.number))
    .all();

/** The last build that did more than wait. */
export const findLastBuild = (db: DbHandle, imageId: string): BuildRow | undefined =>
  db
    .select()
    .from(imageBuilds)
    .where(and(eq(imageBuilds.imageId, imageId), notInArray(imageBuilds.status, ["waiting"])))
    .orderBy(desc(imageBuilds.number))
    .limit(1)
    .get();

export const lastBuildNumber = (db: DbHandle, imageId: string): number =>
  db
    .select({ number: max(imageBuilds.number) })
    .from(imageBuilds)
    .where(eq(imageBuilds.imageId, imageId))
    .get()?.number ?? 0;

/** The last build that sent the image all of this makes, whether its names could then be given or not. */
export const findBuilt = (
  db: DbHandle,
  imageId: string,
  commit: string,
  contentKey: string,
): BuildRow | undefined =>
  db
    .select()
    .from(imageBuilds)
    .where(
      and(
        eq(imageBuilds.imageId, imageId),
        eq(imageBuilds.contentKey, contentKey),
        eq(imageBuilds.commit, commit),
        sql`${imageBuilds.digest} IS NOT NULL`,
      ),
    )
    .orderBy(desc(imageBuilds.number))
    .limit(1)
    .get();

/** How many images have failed for the same reason since then, among the builds nobody started by hand. */
export const countFailedAlike = (db: DbHandle, code: string, since: Date): number =>
  db
    .select({ count: countDistinct(imageBuilds.imageId) })
    .from(imageBuilds)
    .where(
      and(
        eq(imageBuilds.status, "failed"),
        inArray(imageBuilds.trigger, ["push", "watch"]),
        gte(imageBuilds.finishedAt, since),
        sql`json_extract(${imageBuilds.problem}, '$.code') = ${code}`,
      ),
    )
    .get()?.count ?? 0;

/** Forgets the oldest builds of an image, but for those one of its names leads to. */
export function pruneBuilds(db: DbHandle, imageId: string): void {
  const oldestKept = db
    .select({ number: imageBuilds.number })
    .from(imageBuilds)
    .where(eq(imageBuilds.imageId, imageId))
    .orderBy(desc(imageBuilds.number))
    .limit(1)
    .offset(IMAGE_BUILDS_KEPT - 1)
    .get();
  if (oldestKept === undefined) {
    return;
  }
  const led = db
    .select({ build: imageTags.build })
    .from(imageTags)
    .where(and(eq(imageTags.imageId, imageId), eq(imageTags.moves, true)));
  db.delete(imageBuilds)
    .where(
      and(
        eq(imageBuilds.imageId, imageId),
        lt(imageBuilds.number, oldestKept.number),
        notInArray(imageBuilds.status, [...OPEN_STATUSES]),
        notInArray(imageBuilds.number, led),
      ),
    )
    .run();
}

// Names.

export const findTag = (db: DbHandle, imageId: string, name: string): TagRow | undefined =>
  db
    .select()
    .from(imageTags)
    .where(and(eq(imageTags.imageId, imageId), eq(imageTags.name, name)))
    .get();

/** The names that lead to one image. */
export const listTagsOf = (db: DbHandle, imageId: string, digest: string): TagRow[] =>
  db
    .select()
    .from(imageTags)
    .where(and(eq(imageTags.imageId, imageId), eq(imageTags.digest, digest)))
    .orderBy(asc(imageTags.name))
    .all();

export function saveTag(db: DbHandle, values: typeof imageTags.$inferInsert): void {
  const { imageId: _imageId, name: _name, ...changes } = values;
  db.insert(imageTags)
    .values(values)
    .onConflictDoUpdate({ target: [imageTags.imageId, imageTags.name], set: changes })
    .run();
}

/** A name, and where the Git tag it was built from was moved to since. */
export type ShownTag = TagRow & { movedTo: string | null };

export function listTags(
  db: DbHandle,
  imageId: string,
  { q = "", limit }: { q?: string; limit: number },
): { rows: ShownTag[]; total: number } {
  const wanted: SQL | undefined = and(
    eq(imageTags.imageId, imageId),
    // As it is written: a name can hold the underscore, which a pattern would take for anything.
    q === "" ? undefined : sql`instr(lower(${imageTags.name}), ${q.toLowerCase()}) > 0`,
  );
  return {
    rows: db
      .select({ ...getTableColumns(imageTags), movedTo: imageKnownRefs.movedTo })
      .from(imageTags)
      .leftJoin(
        imageBuilds,
        and(eq(imageBuilds.imageId, imageTags.imageId), eq(imageBuilds.number, imageTags.build)),
      )
      .leftJoin(
        imageKnownRefs,
        and(
          eq(imageKnownRefs.imageId, imageTags.imageId),
          eq(imageBuilds.refKind, "tag"),
          eq(imageKnownRefs.kind, "tag"),
          eq(imageKnownRefs.name, imageBuilds.refName),
        ),
      )
      .where(wanted)
      .orderBy(desc(imageTags.updatedAt), desc(imageTags.rank), asc(imageTags.name))
      .limit(limit)
      .all(),
    total: db.select({ count: count() }).from(imageTags).where(wanted).get()?.count ?? 0,
  };
}

// Troubles.

const isTrouble = (kind: TroubleRow["kind"], subject: string) =>
  and(eq(imageTroubles.kind, kind), eq(imageTroubles.subject, subject));

export const listTroubles = (db: DbHandle): TroubleRow[] =>
  db.select().from(imageTroubles).orderBy(asc(imageTroubles.kind), asc(imageTroubles.subject)).all();

export const findTrouble = (
  db: DbHandle,
  kind: TroubleRow["kind"],
  subject: string,
): TroubleRow | undefined => db.select().from(imageTroubles).where(isTrouble(kind, subject)).get();

export function saveTrouble(db: DbHandle, values: TroubleRow): void {
  const { kind: _kind, subject: _subject, ...changes } = values;
  db.insert(imageTroubles)
    .values(values)
    .onConflictDoUpdate({ target: [imageTroubles.kind, imageTroubles.subject], set: changes })
    .run();
}

export const deleteTrouble = (db: DbHandle, kind: TroubleRow["kind"], subject: string): void => {
  db.delete(imageTroubles).where(isTrouble(kind, subject)).run();
};
