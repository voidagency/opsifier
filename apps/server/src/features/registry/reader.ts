import {
  MAX_REGISTRY_IMAGES,
  REGISTRY_PAGE_SIZE,
  type RegistryImageDetail,
  type RegistryImagePage,
  type RegistryImageSort,
  type RegistryImagesFields,
  type RegistryOverview,
  type RegistryState,
} from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { conflict, notFound } from "../../core/errors";
import { directorySize, readFolderDisk } from "../server/disk";
import { listDomainRows } from "../service-tabs/domains/service";
import { qualifiedName } from "../services/compile";
import { findService } from "../services/repo";
import type { ServiceTarget } from "../services/service";
import { indexActiveActions, readLiveState, statusOf } from "../services/status";
import { settingsInForce, settingsOf } from "./apply";
import { unusedIn } from "./cleanup/work";
import { countTags, type ListedImage, listImages, listTags, summarize } from "./client";
import { datesIn } from "./copies/inherited";
import { listingsOf } from "./copies/listing";
import { findImages } from "./images-folder";
import { Memo } from "./memo";
import { answered, askingAs, keyOf, type RegistryRecord, requireRegistry, targetOf } from "./record";
import { namesIn, Removal, type TagOutcome } from "./removal";
import { hasEnded } from "./spec";
import { type AskOptions, RegistryUnreachableError } from "./transport";

/** A page that shows how a registry is doing says that it does not answer rather than wait longer. */
const PROMPT = { seconds: 5 };
/** Somebody who searches, sorts and turns pages looks at the same list. */
const LIST_KEPT_MS = 10_000;
/** Adding up what the images take goes through every file of theirs. */
const ROOM_KEPT_MS = 60_000;
/** How long after its task started a registry that says nothing yet is still taken to be starting. */
const STARTING_MS = 60_000;

const byName = (one: ListedImage, other: ListedImage): number => one.name.localeCompare(other.name, "en");

const ORDERS: Record<RegistryImageSort, (one: ListedImage, other: ListedImage) => number> = {
  name: byName,
  pushed: (one, other) => (other.pushedAt ?? "").localeCompare(one.pushedAt ?? "") || byName(one, other),
  size: (one, other) => other.bytes - one.bytes || byName(one, other),
  downloads: (one, other) => other.downloads - one.downloads || byName(one, other),
};

type Room = Pick<RegistryOverview, "usedBytes" | "freeBytes">;

/** What the pages of the registries of one server read, and the little they remember of it. */
export class RegistryReader {
  private readonly lists: Memo<{ images: ListedImage[]; total: number }>;
  private readonly rooms: Memo<Room>;

  constructor(private readonly deps: AppDeps) {
    this.lists = new Memo(LIST_KEPT_MS, deps.now);
    this.rooms = new Memo(ROOM_KEPT_MS, deps.now);
  }

  async overview(target: ServiceTarget): Promise<RegistryOverview> {
    const { deps } = this;
    const record = requireRegistry(deps, target);
    const { accesses, copyOf } = record.spec.registry;
    const [answer, disk] = await Promise.all([this.look(record), this.diskOf(record)]);
    const domains = listDomainRows(deps.db, target);
    const main = domains.find((row) => row.isPrimary);
    return {
      ...answer,
      address: main?.host ?? null,
      otherAddresses: domains.filter((row) => row !== main).map(({ host }) => host),
      https: main?.https ?? false,
      ...disk,
      accesses: {
        total: accesses.length,
        ended: accesses.filter((access) => hasEnded(access, deps.now())).length,
      },
      copyOf: copyOf === null ? null : { project: copyOf.projectName, service: copyOf.serviceName },
    };
  }

  /** The panel has just changed its images: the next page is not to show them as they were. */
  forget(target: ServiceTarget): void {
    this.lists.forget(keyOf(target));
    const id = findService(this.deps.db, target.projectName, target.serviceName)?.id;
    if (id != null) {
      listingsOf(this.deps).forget(id);
    }
  }

  /** What it says of itself, or why it says nothing. */
  private async look(
    record: RegistryRecord,
  ): Promise<Pick<RegistryOverview, "state" | "settings" | "images" | "lastPushedAt">> {
    const silent = { images: null, lastPushedAt: null };
    if (record.spec.stopped) {
      return { state: "stopped", settings: "stopped", ...silent };
    }
    try {
      const [{ images, lastPushedAt }, inForce, dates] = await Promise.all([
        summarize(askingAs(this.deps, record), PROMPT),
        settingsInForce(this.deps, record, settingsOf(this.deps, record), PROMPT),
        datesIn(this.deps, record),
      ]);
      return {
        state: "answering",
        settings: inForce ? "applied" : "pending",
        images,
        lastPushedAt: dates.ofLastPush(lastPushedAt),
      };
    } catch (error) {
      if (!(error instanceof RegistryUnreachableError)) {
        throw error;
      }
      this.deps.logger.debug({ err: error, target: targetOf(record) }, "A registry did not answer");
      const state = await this.whySilent(record);
      return { state, settings: state === "stopped" ? "stopped" : "pending", ...silent };
    }
  }

  private async whySilent(record: RegistryRecord): Promise<RegistryState> {
    const { deps } = this;
    const live = await readLiveState(deps);
    const { status } = statusOf(live, record, deps.now());
    if (status === "stopped") {
      return "stopped";
    }
    if (status === "undeployed") {
      return indexActiveActions(deps).has(keyOf(targetOf(record))) ? "starting" : "stopped";
    }
    const tasks = live?.tasks.get(qualifiedName(record.projectName, record.name)) ?? [];
    const justStarted = tasks.some(
      ({ state, updatedAt }) => state === "running" && deps.now() - Date.parse(updatedAt) < STARTING_MS,
    );
    return status === "starting" || justStarted ? "starting" : "unreachable";
  }

  /** What its images take, and what is left where they are, which may be a disk of their own. */
  async diskOf(record: RegistryRecord): Promise<Room & Pick<RegistryOverview, "disk">> {
    // Looked for each time: one that has just gone is not shown with the room it had.
    const images = await findImages(this.deps, record);
    if (images === null || images.disk === null || images.disk === "missing") {
      return { usedBytes: null, freeBytes: null, disk: images?.disk ?? null };
    }
    const { path, disk } = images;
    const room = await this.rooms.get(`${keyOf(targetOf(record))}/${disk}`, async () => {
      const [usedBytes, reading] = await Promise.all([directorySize(path), readFolderDisk(this.deps, path)]);
      return { usedBytes, freeBytes: reading?.freeBytes ?? null };
    });
    return { ...room, disk };
  }

  /** All of them, as somebody who picks one goes through them. Rejects when it does not answer. */
  listOf(record: RegistryRecord, options?: AskOptions): Promise<{ images: ListedImage[]; total: number }> {
    return this.lists.get(keyOf(targetOf(record)), () => listImages(askingAs(this.deps, record), options));
  }

  async images(
    target: ServiceTarget,
    { search, sort, page }: RegistryImagesFields,
  ): Promise<RegistryImagePage> {
    const record = requireRegistry(this.deps, target);
    const ask = askingAs(this.deps, record);
    const dates = await datesIn(this.deps, record);
    return answered(this.deps, target, async () => {
      const { images: listed, total } = await this.lists.get(keyOf(target), () => listImages(ask));
      const images = listed.map((image) => ({
        ...image,
        pushedAt: dates.ofLastPush(image.pushedAt, image.name),
      }));
      const wanted = search.toLowerCase();
      const found = images.filter(({ name }) => name.includes(wanted)).sort(ORDERS[sort]);
      const start = (page - 1) * REGISTRY_PAGE_SIZE;
      const shown = found.slice(start, start + REGISTRY_PAGE_SIZE);
      const tags = await countTags(
        ask,
        shown.map(({ name }) => name),
      ).catch(() => []);
      return {
        images: shown.map((image, index) => ({ ...image, tags: tags[index] ?? null })),
        page,
        found: found.length,
        total,
        partial: total > MAX_REGISTRY_IMAGES,
      };
    });
  }

  async image(target: ServiceTarget, name: string): Promise<RegistryImageDetail> {
    const record = requireRegistry(this.deps, target);
    const ask = askingAs(this.deps, record);
    const dates = await datesIn(this.deps, record);
    const { tags, total } = await answered(this.deps, target, () =>
      listTags(ask, name, undefined, (tag) => dates.ofVersion(name, tag)),
    );
    if (tags.length === 0) {
      throw notFound("This image is not in the registry.");
    }
    return { name, tags, total };
  }

  async deleteTag(
    target: ServiceTarget,
    { image, tag, confirm }: { image: string; tag: string; confirm: string },
    actorEmail: string | undefined,
  ): Promise<{ image: string; tag: string }> {
    const ask = askingAs(this.deps, requireRegistry(this.deps, target));
    if (confirm !== tag) {
      throw conflict("confirmation_mismatch", "Type the tag exactly to confirm.", {
        confirm: "Does not match the tag",
      });
    }
    const outcomes = new Map<string, TagOutcome>();
    try {
      await answered(this.deps, target, async () => {
        const digest = (await namesIn(ask, image)).get(tag);
        const removal = new Removal(this.deps, { ask, image, findFree: unusedIn(this.deps) });
        await removal.tags(digest === undefined ? [] : [{ tag, digest }], (_, outcome) =>
          outcomes.set(tag, outcome),
        );
      });
    } catch (error) {
      if (outcomes.get(tag) !== "deleted") {
        throw error;
      }
      this.deps.logger.info({ err: error, image }, "What a tag named could not all be deleted with it");
    }
    this.forget(target);
    const outcome = outcomes.get(tag);
    if (outcome === "moved") {
      throw conflict(
        "registry_tag_moved",
        `${image}:${tag} was sent again a moment ago, and names another version now. Look at that one first.`,
      );
    }
    if (outcome !== "deleted") {
      throw notFound("This tag is not in the registry any more.");
    }
    this.deps.actions.record({
      type: "registry.tag-delete",
      title: `Delete ${image}:${tag} from ${keyOf(target)}`,
      ...target,
      actorEmail,
    });
    return { image, tag };
  }
}

const readers = new WeakMap<AppDeps, RegistryReader>();

export function readerOf(deps: AppDeps): RegistryReader {
  const reader = readers.get(deps) ?? new RegistryReader(deps);
  readers.set(deps, reader);
  return reader;
}
