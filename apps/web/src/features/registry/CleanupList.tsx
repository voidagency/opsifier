import type {
  RegistryCleanupList,
  RegistryCleanupPreview,
  RegistryCleanupSettings,
  RegistryKeptFor,
  RegistryLeavingVersion,
  RegistryUntaggedImage,
} from "@opsifier/contract";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn";
import { formatBytes, formatDateTime, formatDaysAgo, NO_VALUE } from "../../lib/format";
import { Button, FormBanner, Skeleton, Table, TBody, TD, TH, THead, TR } from "../../ui";
import { RuleInWords } from "./CleanupRules";

/** Enough to see what a rule is about. The rest is one click away. */
const SHOWN_AT_FIRST = 20;

/** In days however long ago it was: that is what the clean-up goes by. */
function DaysAgo({ at }: { at: string | null }) {
  const { i18n } = useTranslation("registry");
  return at === null ? (
    NO_VALUE
  ) : (
    <span title={formatDateTime(at, i18n.language)}>{formatDaysAgo(at, i18n.language)}</span>
  );
}

interface Listed {
  /** Of the image and of the version of it. */
  name: string;
  sentAt: string | null;
  bytes: number;
}

const versionAs = ({ image, tag, pushedAt, bytes }: RegistryLeavingVersion): Listed => ({
  name: `${image}:${tag}`,
  sentAt: pushedAt,
  bytes,
});

/** Its digest is cut short: that much tells it from the others. */
const untaggedAs = ({ image, digest, sentAt, bytes }: RegistryUntaggedImage): Listed => ({
  name: `${image}@${digest.slice(0, "sha256:".length + 12)}…`,
  sentAt,
  bytes,
});

function Versions<T>({
  versions,
  total,
  as,
  lastColumn,
  last,
  inShort,
}: {
  versions: readonly T[];
  /** How many there are, which can be more than are listed. */
  total: number;
  as: (version: T) => Listed;
  lastColumn: string;
  last: (version: T) => ReactNode;
  /** What stands under its name where there is no room for columns, when the columns alone wouldn't be clear. */
  inShort?: (version: T) => ReactNode;
}) {
  const { t } = useTranslation("registry");
  const [all, setAll] = useState(false);
  const shown = all ? versions : versions.slice(0, SHOWN_AT_FIRST);
  return (
    <div className="grid gap-2">
      <Table>
        <THead>
          <TR>
            <TH>{t("cleanup.list.version")}</TH>
            <TH className="max-md:hidden">{t("image.columns.pushed")}</TH>
            <TH numeric>{t("image.columns.size")}</TH>
            <TH className="max-md:hidden">{lastColumn}</TH>
          </TR>
        </THead>
        <TBody>
          {shown.map((version) => {
            const { name, sentAt, bytes } = as(version);
            return (
              <TR key={name}>
                <TD className="py-2">
                  <span className="font-mono text-sm [overflow-wrap:anywhere]">{name}</span>
                  <span className="block text-xs text-muted md:hidden">
                    {inShort?.(version) ?? (
                      <>
                        <DaysAgo at={sentAt} /> · {last(version)}
                      </>
                    )}
                  </span>
                </TD>
                <TD className="whitespace-nowrap max-md:hidden">
                  <DaysAgo at={sentAt} />
                </TD>
                <TD numeric className="whitespace-nowrap">
                  {formatBytes(bytes)}
                </TD>
                <TD className="max-md:hidden">{last(version)}</TD>
              </TR>
            );
          })}
        </TBody>
      </Table>
      {shown.length < versions.length ? (
        <div>
          <Button size="sm" onClick={() => setAll(true)}>
            {t("cleanup.list.showAll", { count: versions.length })}
          </Button>
        </div>
      ) : (
        total > versions.length && (
          <p className="text-sm text-muted">
            {t("cleanup.list.more", { shown: versions.length, count: total })}
          </p>
        )
      )}
    </div>
  );
}

function Figure({ label, value, about }: { label: string; value: ReactNode; about: ReactNode }) {
  return (
    <div className="grid content-start gap-0.5">
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="text-lg font-medium tabular-nums">{value}</dd>
      <dd className="text-sm text-muted">{about}</dd>
    </div>
  );
}

function SilentServers({ silent: { count, names } }: Pick<RegistryCleanupList, "silent">) {
  const { t } = useTranslation("registry");
  return (
    <FormBanner tone="warning" title={t("cleanup.silent.title")}>
      {names.length > 0
        ? t("cleanup.silent.named", { servers: names.join(", "), count })
        : t("cleanup.silent.unnamed", { count })}
    </FormBanner>
  );
}

const REASONS: readonly RegistryKeptFor[] = ["used", "production", "downloaded", "undated"];

/** What a set of rules would take away, what it would leave all the same, and the room that gives back. */
export function CleanupList({
  list,
  settings,
  children,
}: {
  list: RegistryCleanupList;
  /** What was looked at, which may no longer be what is typed. */
  settings: RegistryCleanupSettings;
  /** What can be done about it. */
  children: ReactNode;
}) {
  const { t, i18n } = useTranslation("registry");
  const [keptShown, setKeptShown] = useState(false);
  const { leaving, leavingTotal, kept, keptTotal, untagged } = list;
  const { versions, usedBytes, leavingBytes, freedBytes } = list;
  const untaggedTotal = untagged.leavingTotal + untagged.staying;
  return (
    <div className="grid gap-5">
      {list.silent.count > 0 && <SilentServers silent={list.silent} />}
      <dl
        className={cn("grid gap-4 sm:grid-cols-2", untaggedTotal > 0 ? "lg:grid-cols-3" : "lg:max-w-[700px]")}
      >
        <Figure
          label={t("cleanup.list.leaving")}
          value={leavingTotal}
          about={t("cleanup.list.of", { count: versions })}
        />
        {untaggedTotal > 0 && (
          <Figure
            label={t("cleanup.untagged.leaving")}
            value={untagged.leavingTotal}
            about={t("cleanup.untagged.of", { count: untaggedTotal, size: formatBytes(untagged.bytes) })}
          />
        )}
        <Figure
          label={t("cleanup.list.freed")}
          value={formatBytes(freedBytes)}
          about={t("cleanup.list.used", { size: formatBytes(usedBytes) })}
        />
      </dl>
      {leavingTotal + untagged.leavingTotal > 0 && (
        <p className="max-w-[70ch] text-sm text-muted">
          {t("cleanup.list.shared", { size: formatBytes(leavingBytes) })}
        </p>
      )}
      {untagged.staying > 0 && (
        <p className="max-w-[70ch] text-sm text-muted">
          {t(settings.untaggedDays === null ? "cleanup.untagged.never" : "cleanup.untagged.staying")}
        </p>
      )}
      {list.partial && <p className="max-w-[70ch] text-sm text-muted">{t("cleanup.list.partial")}</p>}
      {children}
      {leavingTotal > 0 && (
        <Versions
          versions={leaving}
          total={leavingTotal}
          as={versionAs}
          lastColumn={t("cleanup.list.rule")}
          last={({ rule }) => {
            const decided = settings.rules[rule];
            return decided === undefined ? NO_VALUE : <RuleInWords rule={decided} />;
          }}
        />
      )}
      {untagged.leavingTotal > 0 && (
        <section className="grid gap-3">
          <h3 className="eyebrow">{t("cleanup.untagged.title")}</h3>
          <Versions
            versions={untagged.leaving}
            total={untagged.leavingTotal}
            as={untaggedAs}
            lastColumn={t("cleanup.untagged.since")}
            last={({ since }) => <DaysAgo at={since} />}
            inShort={({ sentAt, since }) =>
              t("cleanup.untagged.short", {
                sent: formatDaysAgo(sentAt, i18n.language),
                since: formatDaysAgo(since, i18n.language),
              })
            }
          />
        </section>
      )}
      {keptTotal > 0 && (
        <section className="grid gap-3">
          <h3 className="eyebrow">{t("cleanup.kept.title")}</h3>
          <p className="max-w-[70ch] text-sm">
            {t("cleanup.kept.about", { count: keptTotal })}{" "}
            <button
              type="button"
              aria-expanded={keptShown}
              className="underline underline-offset-2 hover:text-ink"
              onClick={() => setKeptShown((shown) => !shown)}
            >
              {t(keptShown ? "cleanup.kept.hide" : "cleanup.kept.show")}
            </button>
          </p>
          {keptShown && (
            <Versions
              versions={kept}
              total={keptTotal}
              as={versionAs}
              lastColumn={t("cleanup.kept.why")}
              last={({ keptFor }) =>
                REASONS.includes(keptFor) ? t(`cleanup.kept.reasons.${keptFor}`) : NO_VALUE
              }
            />
          )}
        </section>
      )}
    </div>
  );
}

/** How far the registry has been gone through, which takes a while with thousands of versions. */
export function StillReading({ read, total }: Extract<RegistryCleanupPreview, { status: "reading" }>) {
  const { t } = useTranslation("registry");
  return (
    <div className="grid gap-2">
      <p aria-live="polite" className="text-sm">
        {total === null ? t("cleanup.reading.start") : t("cleanup.reading.at", { read, count: total })}
      </p>
      <Skeleton className="h-24" />
    </div>
  );
}
