import type { ServiceRef } from "@opsifier/client";
import type {
  ImagesToPull,
  RegistryCopies,
  RegistryShares,
  RegistryToPull,
  TagsToPull,
} from "@opsifier/contract";
import { formatTime, renderTable, sizeText } from "./format";
import {
  argument,
  type Command,
  type CommandContext,
  type CommandResult,
  label,
  noMoreArguments,
  oneArgument,
  onlyFlags,
  parseTarget,
  positiveInteger,
  textFlag,
} from "./shared";

/**
 * What the registries of the panel give to its own projects: the images one can take with no password, the
 * versions of an image, and the projects a registry is open to. It only reads. A registry is opened to a
 * project in the panel, by somebody signed in: no key gives itself a right.
 */

const DEFAULT_LIMIT = 20;

/** Page after page of a list, until there are as many as were asked for. */
async function gather<Page extends { found: number }, Row>(
  limit: number,
  read: (page: number) => Promise<Page>,
  rowsOf: (page: Page) => readonly Row[],
): Promise<{ first: Page; rows: Row[] }> {
  const first = await read(1);
  const rows = [...rowsOf(first)];
  for (let page = 2; rows.length < Math.min(limit, first.found); page += 1) {
    const next = rowsOf(await read(page));
    if (next.length === 0) {
      break;
    }
    rows.push(...next);
  }
  return { first, rows: rows.slice(0, limit) };
}

/** Why the images of a registry are not in the list. */
const quietText = ({ t }: CommandContext, registries: readonly RegistryToPull[]): string[] =>
  registries.flatMap(({ address, project, service, state }) =>
    state === "answering"
      ? []
      : [
          t(`images.${state}`, {
            registry:
              project !== null && service !== null
                ? `${project}/${service}`
                : (address ?? t("images.aRegistry")),
          }),
        ],
  );

const restText = ({ t }: CommandContext, found: number, shown: number): string[] =>
  found > shown ? [t("images.more", { count: found - shown, found })] : [];

function imagesText(context: CommandContext, project: string, answer: Omit<ImagesToPull, "page">): string {
  const { t } = context;
  const { images, found, total, registries } = answer;
  const none =
    registries.length === 0 ? "empty.openRegistries" : total > 0 ? "empty.imagesFound" : "empty.imagesToPull";
  return [
    images.length === 0
      ? t(none, { project })
      : renderTable(
          [t("col.image"), t("col.version"), t("col.sent")],
          images.map(({ image, newestTag, pushedAt }) => [image, newestTag ?? "-", formatTime(pushedAt)]),
        ),
    ...restText(context, found, images.length),
    ...quietText(context, registries),
  ].join("\n");
}

function versionsText(context: CommandContext, { tags, found }: Omit<TagsToPull, "page">): string {
  const { t } = context;
  return [
    renderTable(
      [t("col.version"), t("col.processors"), t("col.sent"), t("col.size")],
      tags.map(({ tag, platforms, pushedAt, bytes }) => [
        tag,
        platforms.map((platform) => platform.replace(/^linux\//, "")).join(", "),
        formatTime(pushedAt),
        sizeText(bytes),
      ]),
    ),
    ...restText(context, found, tags.length),
  ].join("\n");
}

function sharesText(
  context: CommandContext,
  target: ServiceRef,
  answer: RegistryShares,
  copies: RegistryCopies | null,
): string {
  const { t } = context;
  const { shares, hidden, missing } = answer;
  if (copies?.role === "copy") {
    return t("images.ofOriginal", { target: label(target), original: label(copies.original) });
  }
  return [
    ...(shares.length > 0
      ? [
          renderTable(
            [t("col.project"), t("col.images"), t("col.services")],
            shares.map(({ project, images, services }) => [
              project ?? t("images.everyProject"),
              images.join(", "),
              String(services),
            ]),
          ),
        ]
      : hidden === 0
        ? [t("empty.registryShares", { target: label(target) })]
        : []),
    ...(hidden > 0 ? [t("images.hidden", { count: hidden })] : []),
    ...(missing.length > 0 ? [t("images.missing", { servers: missing.join(", ") })] : []),
  ].join("\n");
}

async function run(context: CommandContext): Promise<CommandResult> {
  const { api, flags } = context;
  const named = argument(context, 0, "<project>");
  if (named.includes("/")) {
    const target = parseTarget(context, oneArgument(context, 0, "<project>/<registry>"));
    onlyFlags(context, "images <project>/<registry>", []);
    const answer = await api.registryShares(target);
    // A copy opens nothing itself, and nobody can open it: that is said of its original.
    const isBare = answer.shares.length === 0 && answer.hidden === 0;
    const copies = isBare ? await api.registryCopies(target) : null;
    return { data: answer, text: () => sharesText(context, target, answer, copies) };
  }

  const limit = flags.limit === undefined ? DEFAULT_LIMIT : positiveInteger(context, String(flags.limit));
  const image = context.positionals[1];
  noMoreArguments(context, 2);
  if (image !== undefined) {
    onlyFlags(context, "images <project> <image>", ["limit"]);
    const { first, rows } = await gather(
      limit,
      (page) => api.tagsToPull(named, { image, page }),
      ({ tags }) => tags,
    );
    const answer = { image: first.image, tags: rows, found: first.found, total: first.total };
    return { data: answer, text: () => versionsText(context, answer) };
  }

  const search = textFlag(context, "search") ?? "";
  const { first, rows } = await gather(
    limit,
    (page) => api.imagesToPull(named, { search, page }),
    ({ images }) => images,
  );
  const { found, total, partial, registries } = first;
  const answer = { images: rows, found, total, partial, registries };
  return { data: answer, text: () => imagesText(context, named, answer) };
}

export const IMAGES_COMMAND: Command = {
  name: "images",
  group: "everyday",
  args: "<project> [<image>]",
  more: ["images <project>/<registry>"],
  options: {
    search: { type: "string", description: "flag.searchImages" },
    limit: { type: "string", short: "n", description: "flag.limit" },
  },
  run,
};
