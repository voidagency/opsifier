import {
  isRegistryImagePattern,
  isRegistryTagPattern,
  MAX_REGISTRY_KEPT_DAYS,
  MAX_REGISTRY_KEPT_VERSIONS,
  MAX_REGISTRY_PRODUCTION_TAGS,
  type RegistryCleanupSettings,
  type RegistryKeep,
} from "@opsifier/contract";

/** A rule as it is typed. Its key follows it when it is moved. */
export interface RuleDraft {
  key: number;
  images: string;
  tags: string;
  keep: RegistryKeep["type"];
  amount: string;
}

export interface CleanupDraft {
  rules: RuleDraft[];
  production: string;
  downloadedDays: string;
  /** Whether what no longer has a tag stays for good, or for so many days. */
  untagged: "always" | "days";
  untaggedDays: string;
}

export type RuleProblem = "tags" | "images" | "days" | "latest";

export interface CleanupProblems {
  /** By the key of the rule. */
  rules: Map<number, RuleProblem>;
  production: "wrong" | "tooMany" | null;
  downloadedDays: boolean;
  untaggedDays: boolean;
}

/** What a new rule keeps, for somebody to change before they look at what it does. */
const NEW_RULE = { keep: "days", amount: "30" } as const;

let lastKey = 0;
export const newRule = (tags = ""): RuleDraft => {
  lastKey += 1;
  return { key: lastKey, images: "*", tags, ...NEW_RULE };
};

const amountOf = (keep: RegistryKeep): string =>
  keep.type === "days" ? String(keep.days) : keep.type === "latest" ? String(keep.count) : "";

export const draftOf = ({
  rules,
  production,
  downloadedDays,
  untaggedDays,
}: RegistryCleanupSettings): CleanupDraft => ({
  rules: rules.map(({ images, tags, keep }) => ({
    ...newRule(tags),
    images,
    keep: keep.type,
    amount: amountOf(keep),
  })),
  production: production.join(" "),
  downloadedDays: String(downloadedDays),
  untagged: untaggedDays === null ? "always" : "days",
  untaggedDays: untaggedDays === null ? NEW_RULE.amount : String(untaggedDays),
});

const wordsOf = (typed: string): string[] => [
  ...new Set(typed.split(/[\s,]+/).filter((word) => word !== "")),
];

/** A whole number from `least` to `most`, or null. */
function numberOf(typed: string, least: number, most: number): number | null {
  const value = /^\d+$/.test(typed.trim()) ? Number(typed) : Number.NaN;
  return value >= least && value <= most ? value : null;
}

function keepOf({ keep, amount }: RuleDraft): RegistryKeep | null {
  switch (keep) {
    case "always":
      return { type: "always" };
    case "days": {
      const days = numberOf(amount, 1, MAX_REGISTRY_KEPT_DAYS);
      return days === null ? null : { type: "days", days };
    }
    case "latest": {
      const count = numberOf(amount, 1, MAX_REGISTRY_KEPT_VERSIONS);
      return count === null ? null : { type: "latest", count };
    }
  }
}

/** The settings a draft stands for, or what is wrong in it. */
export function readDraft(
  draft: CleanupDraft,
): { settings: RegistryCleanupSettings } | { problems: CleanupProblems } {
  const problems: CleanupProblems = {
    rules: new Map(),
    production: null,
    downloadedDays: false,
    untaggedDays: false,
  };
  const rules = draft.rules.flatMap((rule) => {
    const tags = rule.tags.trim();
    const images = rule.images.trim();
    const keep = keepOf(rule);
    if (!isRegistryTagPattern(tags)) {
      problems.rules.set(rule.key, "tags");
    } else if (!isRegistryImagePattern(images)) {
      problems.rules.set(rule.key, "images");
    } else if (keep === null) {
      problems.rules.set(rule.key, rule.keep === "latest" ? "latest" : "days");
    } else {
      return [{ images, tags, keep }];
    }
    return [];
  });
  const production = wordsOf(draft.production);
  if (!production.every(isRegistryTagPattern)) {
    problems.production = "wrong";
  } else if (production.length > MAX_REGISTRY_PRODUCTION_TAGS) {
    problems.production = "tooMany";
  }
  const downloadedDays = numberOf(draft.downloadedDays, 0, MAX_REGISTRY_KEPT_DAYS);
  problems.downloadedDays = downloadedDays === null;
  const isKept = draft.untagged === "always";
  const untaggedDays = isKept ? null : numberOf(draft.untaggedDays, 0, MAX_REGISTRY_KEPT_DAYS);
  problems.untaggedDays = !isKept && untaggedDays === null;
  return problems.rules.size > 0 ||
    problems.production !== null ||
    downloadedDays === null ||
    problems.untaggedDays
    ? { problems }
    : { settings: { rules, production, downloadedDays, untaggedDays } };
}

const textOf = ({ rules, production, downloadedDays, untaggedDays }: RegistryCleanupSettings): string =>
  JSON.stringify([
    rules.map(({ images, tags, keep }) => [images, tags, keep.type, amountOf(keep)]),
    production,
    downloadedDays,
    untaggedDays,
  ]);

export const isSame = (one: RegistryCleanupSettings, other: RegistryCleanupSettings): boolean =>
  textOf(one) === textOf(other);
