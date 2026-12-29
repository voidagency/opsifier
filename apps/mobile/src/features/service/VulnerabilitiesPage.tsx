import type { ServiceRef } from "@opsifier/client";
import {
  type CreateWatchExceptionRequest,
  VULNERABILITY_SEVERITIES,
  type VulnerabilityFinding,
  type VulnerabilitySeverity,
  type WatchException,
  type WatchExceptionKind,
} from "@opsifier/contract";
import * as WebBrowser from "expo-web-browser";
import { useMemo, useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { formatDate, formatRelative } from "../../lib/format";
import { useCall, useFollowAction, useMay, useServerQuery } from "../../state/use-server-query";
import { Banner, Button, Muted, Row, Section, Separator, StatusDot } from "../../ui/components";
import { Chips } from "../../ui/kit/controls";
import { ChoiceRows, SearchField, SwitchRow, TextField } from "../../ui/kit/fields";
import { confirm } from "../../ui/kit/menu";
import { QueryPart } from "../../ui/kit/QueryPart";
import { PulledScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import { Sheet } from "../../ui/kit/sheet";
import type { Tone } from "../../ui/theme";
import { serviceKey } from "./keys";
import { exceptionOf, matching, SHOWN_AT_ONCE, stillCounted } from "./vulnerabilities";

const TONES: Record<VulnerabilitySeverity, Tone> = {
  critical: "bad",
  high: "bad",
  medium: "busy",
  low: "off",
  unknown: "off",
};

const NOTHING_FOUND = { bySeverity: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 }, fixable: 0 };

/** The known vulnerabilities of the image a service runs. */
export function VulnerabilitiesPage({ target }: { target: ServiceRef }) {
  const { t, language } = useI18n();
  const may = useMay();
  const follow = useFollowAction();
  const [severity, setSeverity] = useState<VulnerabilitySeverity | "all">("all");
  const [onlyFixable, setOnlyFixable] = useState(false);
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState<VulnerabilityFinding | null>(null);
  const report = useServerQuery(serviceKey("vulnerabilities", target), (api) => api.vulnerabilities(target));
  const mayRead = may("vulnerabilityExceptions", target.project);
  const exceptions = useServerQuery(
    serviceKey("vulnerability-exceptions", target),
    (api) => api.watch.exceptions(target),
    { enabled: mayRead },
  );
  const active = useMemo(
    () => (exceptions.data?.items ?? []).filter((exception) => exception.active),
    [exceptions.data],
  );
  const refresh = [serviceKey("vulnerabilities", target), serviceKey("vulnerability-exceptions", target)];
  const scan = useCall((api) => api.scanImage(target), { refresh, onDone: follow });
  const end = useCall((api, exception: WatchException) => api.watch.endException(target, exception.id), {
    refresh,
    done: t("work.vulnerabilities.ended"),
  });
  const askEnd = async (exception: WatchException) => {
    const sure = await confirm(t, {
      title: t("work.vulnerabilities.endTitle", { id: exception.advisory }),
      body: t("work.vulnerabilities.endText"),
      action: t("work.vulnerabilities.endAction"),
    });
    if (sure) {
      end.mutate(exception);
    }
  };
  const findings = useMemo(
    () => matching(report.data?.latest?.findings ?? [], { severity, onlyFixable, search }),
    [report.data, severity, onlyFixable, search],
  );
  return (
    <PulledScreen queries={mayRead ? [report, exceptions] : [report]}>
      <QueryPart query={report}>
        {(data) => {
          const latest = data.latest;
          const counted = stillCounted(latest?.summary ?? NOTHING_FOUND, latest?.findings ?? [], active);
          return (
            <>
              {data.unavailable === null ? null : (
                <Banner tone="off" text={t(`work.vulnerabilities.${data.unavailable}`)} />
              )}
              {latest === null ? (
                data.unavailable === null ? (
                  <Muted>{t("work.vulnerabilities.never")}</Muted>
                ) : null
              ) : (
                <>
                  {latest.simulated ? <Banner tone="off" text={t("work.vulnerabilities.simulated")} /> : null}
                  {data.runningImageId !== null && data.runningImageId !== latest.imageId ? (
                    <Banner tone="busy" text={t("work.vulnerabilities.outdated")} />
                  ) : null}
                  {latest.os?.endOfLife ? (
                    <Banner
                      tone="bad"
                      text={t("work.vulnerabilities.endOfLife", {
                        name: `${latest.os.family} ${latest.os.name}`,
                      })}
                    />
                  ) : null}
                  <Section
                    footer={[
                      t("work.vulnerabilities.scanned", {
                        when: formatRelative(latest.scannedAt, language),
                      }),
                      counted.fixable === 0
                        ? null
                        : t("work.vulnerabilities.fixable", { count: counted.fixable }),
                    ]
                      .filter((part) => part !== null)
                      .join(". ")}
                  >
                    {latest.summary.total === 0 ? (
                      <Row title={t("work.vulnerabilities.clean")} left={<StatusDot tone="ok" />} />
                    ) : counted.leftOut === latest.summary.total ? (
                      <Row title={t("work.vulnerabilities.allLeftOut")} left={<StatusDot tone="ok" />} />
                    ) : (
                      <Rows
                        items={VULNERABILITY_SEVERITIES.filter((one) => counted.bySeverity[one] > 0)}
                        keyOf={(one) => one}
                      >
                        {(one) => (
                          <Row
                            title={t(`work.vulnerabilities.severity.${one}`)}
                            left={<StatusDot tone={TONES[one]} />}
                            right={<Muted>{String(counted.bySeverity[one])}</Muted>}
                            onPress={() => setSeverity(one)}
                            chevron={false}
                            accessibilityState={{ selected: severity === one }}
                          />
                        )}
                      </Rows>
                    )}
                  </Section>
                </>
              )}
              {data.unavailable === null && may("scanImage", target.project) ? (
                <Button
                  label={t(latest === null ? "work.vulnerabilities.scan" : "work.vulnerabilities.scanAgain")}
                  variant={latest === null ? "primary" : "secondary"}
                  loading={scan.isPending}
                  onPress={() => scan.mutate(undefined)}
                />
              ) : null}
              {latest === null || latest.summary.total === 0 ? null : (
                <>
                  <SearchField
                    value={search}
                    onChange={setSearch}
                    placeholder={t("work.vulnerabilities.search")}
                  />
                  <Chips
                    options={(["all", ...VULNERABILITY_SEVERITIES] as const).map((one) => ({
                      value: one,
                      label: t(`work.vulnerabilities.severity.${one}`),
                    }))}
                    value={severity}
                    onChange={setSeverity}
                  />
                  <Section>
                    <SwitchRow
                      title={t("work.vulnerabilities.onlyFixable")}
                      value={onlyFixable}
                      onChange={setOnlyFixable}
                    />
                  </Section>
                  <Section
                    title={t("work.vulnerabilities.shown", { count: findings.length })}
                    footer={
                      findings.length > SHOWN_AT_ONCE
                        ? t("work.vulnerabilities.firstOf", {
                            shown: SHOWN_AT_ONCE,
                            count: findings.length,
                          })
                        : undefined
                    }
                  >
                    <Rows
                      items={findings.slice(0, SHOWN_AT_ONCE).map((finding, index) => ({ finding, index }))}
                      keyOf={(one) => String(one.index)}
                      empty={t("work.vulnerabilities.none")}
                    >
                      {({ finding }) => (
                        <Row
                          title={`${finding.id} · ${finding.packageName}`}
                          subtitle={[
                            t(`work.vulnerabilities.severity.${finding.severity}`),
                            finding.fixedVersion === null
                              ? finding.installedVersion
                              : `${finding.installedVersion} → ${finding.fixedVersion}`,
                            exceptionOf(finding, active) === null ? null : t("work.vulnerabilities.leftOut"),
                          ]
                            .filter((part) => part !== null)
                            .join(" · ")}
                          left={
                            <StatusDot
                              tone={exceptionOf(finding, active) === null ? TONES[finding.severity] : "off"}
                            />
                          }
                          onPress={() => setOpen(finding)}
                        />
                      )}
                    </Rows>
                  </Section>
                </>
              )}
            </>
          );
        }}
      </QueryPart>
      {active.length === 0 ? null : (
        <Section title={t("work.vulnerabilities.exceptions")}>
          <Rows items={active} keyOf={(exception) => exception.id}>
            {(exception) => (
              <Row
                title={`${exception.advisory} · ${exception.packageName}`}
                subtitle={t("work.vulnerabilities.by", {
                  reason: exception.reason,
                  author: exception.author ?? "—",
                  date: formatDate(exception.endsAt, language),
                })}
                onPress={
                  may("endVulnerabilityException", target.project) ? () => askEnd(exception) : undefined
                }
                chevron={false}
              />
            )}
          </Rows>
        </Section>
      )}
      {open === null ? null : (
        <Finding
          target={target}
          finding={open}
          exception={exceptionOf(open, active)}
          refresh={refresh}
          onClose={() => setOpen(null)}
        />
      )}
    </PulledScreen>
  );
}

const DAYS = ["30", "90", "180", "365"] as const;
const KINDS: readonly WatchExceptionKind[] = ["accepted_risk", "false_positive"];

/** One vulnerability, and leaving it out of the counts until a day. */
function Finding({
  target,
  finding,
  exception,
  refresh,
  onClose,
}: {
  target: ServiceRef;
  finding: VulnerabilityFinding;
  exception: WatchException | null;
  refresh: readonly (readonly string[])[];
  onClose: () => void;
}) {
  const { t, language } = useI18n();
  const may = useMay();
  const [accepting, setAccepting] = useState(false);
  const [kind, setKind] = useState<WatchExceptionKind>("accepted_risk");
  const [reason, setReason] = useState("");
  const [days, setDays] = useState<(typeof DAYS)[number]>("90");
  const accept = useCall((api, request: CreateWatchExceptionRequest) => api.watch.accept(target, request), {
    refresh,
    done: t("common.saved"),
    onDone: onClose,
  });
  const until = () => new Date(Date.now() + Number(days) * 86_400_000).toISOString().slice(0, 10);
  const mayAccept = exception === null && may("acceptVulnerability", target.project);
  if (accepting) {
    return (
      <Sheet
        title={t("work.vulnerabilities.acceptTitle", { id: finding.id })}
        onClose={onClose}
        footer={
          <Button
            label={t("common.save")}
            loading={accept.isPending}
            disabled={reason.trim() === ""}
            onPress={() =>
              accept.mutate({
                advisory: finding.id,
                packageName: finding.packageName,
                installedVersion: finding.installedVersion,
                kind,
                reason: reason.trim(),
                endsAt: until(),
              })
            }
          />
        }
      >
        <Muted>{t("work.vulnerabilities.acceptText")}</Muted>
        <Section>
          <ChoiceRows
            options={KINDS.map((one) => ({ value: one, label: t(`work.vulnerabilities.kind.${one}`) }))}
            value={kind}
            onChange={setKind}
          />
        </Section>
        <TextField
          label={t("work.vulnerabilities.reason")}
          value={reason}
          onChangeText={setReason}
          multiline
          autoCapitalize="sentences"
          autoCorrect
          maxLength={2000}
        />
        <Section title={t("work.vulnerabilities.until")}>
          <ChoiceRows
            options={DAYS.map((one) => ({ value: one, label: t(`work.vulnerabilities.days.${one}`) }))}
            value={days}
            onChange={setDays}
          />
        </Section>
      </Sheet>
    );
  }
  const url = finding.url;
  return (
    <Sheet
      title={finding.id}
      onClose={onClose}
      footer={
        mayAccept ? (
          <Button
            label={t("work.vulnerabilities.accept")}
            variant="secondary"
            onPress={() => setAccepting(true)}
          />
        ) : undefined
      }
    >
      {exception === null ? null : (
        <Banner
          tone="off"
          text={t("work.vulnerabilities.by", {
            reason: exception.reason,
            author: exception.author ?? "—",
            date: formatDate(exception.endsAt, language),
          })}
        />
      )}
      {finding.title === null ? null : <Muted>{finding.title}</Muted>}
      <Section>
        <Row title={t("work.vulnerabilities.package")} subtitle={finding.packageName} />
        <Separator />
        <Row title={t("work.vulnerabilities.installed")} subtitle={finding.installedVersion} />
        <Separator />
        <Row
          title={t("work.vulnerabilities.fixed")}
          subtitle={finding.fixedVersion ?? t("work.vulnerabilities.noFix")}
        />
        <Separator />
        <Row title={t("work.vulnerabilities.where")} subtitle={finding.packagePath ?? finding.target} />
        {finding.score === null ? null : (
          <>
            <Separator />
            <Row title={t("work.vulnerabilities.score")} subtitle={String(finding.score)} />
          </>
        )}
      </Section>
      {url?.startsWith("https://") ? (
        <Button
          label={t("work.vulnerabilities.read")}
          variant="secondary"
          onPress={() => {
            WebBrowser.openBrowserAsync(url).catch(() => undefined);
          }}
        />
      ) : null}
    </Sheet>
  );
}
