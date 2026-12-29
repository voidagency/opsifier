import type { Attacker, AttackWatch } from "@opsifier/contract";
import { useState } from "react";
import { Text, View } from "react-native";
import { useI18n } from "../../i18n/I18nProvider";
import { formatMoment } from "../../lib/format";
import { useCall, useFollowAction, useMay, useServerQuery } from "../../state/use-server-query";
import { Banner, Button, Card, Muted, Row, Section, StatusDot } from "../../ui/components";
import { Chips, CopyRow } from "../../ui/kit/controls";
import { LineChart } from "../../ui/kit/LineChart";
import { confirm } from "../../ui/kit/menu";
import { QueryPart } from "../../ui/kit/QueryPart";
import { PulledScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import { Sheet } from "../../ui/kit/sheet";
import { monoFont, space, type Tone, usePalette } from "../../ui/theme";
import { useOneServer } from "./one-server";

const PERIODS = ["1", "7", "30"] as const;
type Period = (typeof PERIODS)[number];

const TONES: Record<AttackWatch["state"], Tone> = {
  off: "off",
  starting: "busy",
  watching: "ok",
  failed: "bad",
  stopping: "busy",
};

/** What visitors sent that looks like an attack. It is watched, never blocked. */
export function AttacksPage() {
  const { t, language } = useI18n();
  const may = useMay();
  const follow = useFollowAction();
  const { key, on, choice } = useOneServer();
  const [period, setPeriod] = useState<Period>("7");
  const [open, setOpen] = useState<Attacker | null>(null);
  const watch = useServerQuery([...key, "attacks", period], (api) => on(api).attacks.read(Number(period)), {
    refetchInterval: (data) => (data?.state === "starting" || data?.state === "stopping" ? 5_000 : 60_000),
  });
  const turn = useCall((api, enabled: boolean) => on(api).attacks.turn(enabled), {
    refresh: [[...key, "attacks"]],
    onDone: (entry) => follow(entry),
  });
  const ask = async (enabled: boolean) => {
    const words = enabled ? "start" : "stop";
    const sure = await confirm(t, {
      title: t(`panel.attacks.${words}Title`),
      body: t(`panel.attacks.${words}Body`),
      action: t(`panel.attacks.${words}`),
      destructive: !enabled,
    });
    if (sure) {
      turn.mutate(enabled);
    }
  };
  return (
    <PulledScreen queries={[watch]}>
      {choice}
      <Muted>{t("panel.attacks.lead")}</Muted>
      <QueryPart query={watch}>
        {(data) => (
          <>
            <Section>
              <Row
                title={t(`panel.attacks.state.${data.state}`)}
                subtitle={data.state === "off" ? t("panel.attacks.off") : undefined}
                left={<StatusDot tone={TONES[data.state]} />}
              />
            </Section>
            {data.problem === null ? null : (
              <Banner
                tone="bad"
                text={[t(`panel.attacks.problem.${data.problem.code}`), data.problem.detail]
                  .filter((part) => part !== null)
                  .join("\n")}
              />
            )}
            {data.state === "off" ? (
              may("setAttackWatch") ? (
                <Button
                  label={t("panel.attacks.start")}
                  loading={turn.isPending}
                  onPress={() => {
                    ask(true).catch(() => undefined);
                  }}
                />
              ) : null
            ) : (
              <>
                <Seen data={data} period={period} onPeriod={setPeriod} onOpen={setOpen} />
                {may("setAttackWatch") && data.state !== "stopping" ? (
                  <Button
                    label={t("panel.attacks.stop")}
                    variant="secondary"
                    loading={turn.isPending}
                    onPress={() => {
                      ask(false).catch(() => undefined);
                    }}
                  />
                ) : null}
              </>
            )}
          </>
        )}
      </QueryPart>
      {open === null ? null : (
        <Sheet title={open.address} onClose={() => setOpen(null)}>
          {open.known === null ? null : (
            <Banner tone="busy" text={t(`panel.attacks.knownWhy.${open.known}`)} />
          )}
          <Section>
            <CopyRow title={open.network ?? t("panel.attacks.addresses")} value={open.address} mono />
          </Section>
          <Section title={t("panel.attacks.count", { count: open.attacks })}>
            <Rows items={open.kinds} keyOf={(kind) => kind}>
              {(kind) => <Row title={t(`panel.attacks.kinds.${kind}`)} />}
            </Rows>
          </Section>
          <Words title={t("panel.attacks.sites")} words={open.targets} />
          <Words title={t("panel.attacks.asked")} words={open.paths} />
          <Words title={t("panel.attacks.rules")} words={open.rules} />
          <Muted>
            {`${t("panel.attacks.seen")} ${t("panel.attacks.seenFromTo", {
              from: formatMoment(open.firstAt, language),
              to: formatMoment(open.lastAt, language),
            })}`}
          </Muted>
        </Sheet>
      )}
    </PulledScreen>
  );
}

function Seen({
  data,
  period,
  onPeriod,
  onOpen,
}: {
  data: AttackWatch;
  period: Period;
  onPeriod: (period: Period) => void;
  onOpen: (attacker: Attacker) => void;
}) {
  const { t } = useI18n();
  const first = data.timeline[0];
  const last = data.timeline.at(-1);
  return (
    <>
      <Chips
        options={PERIODS.map((value) => ({ value, label: t(`panel.attacks.days.d${value}`) }))}
        value={period}
        onChange={onPeriod}
      />
      <Card>
        <View style={{ flexDirection: "row", gap: space.lg, padding: space.lg }}>
          <Figure label={t("panel.attacks.attacks")} value={data.attacks} />
          <Figure label={t("panel.attacks.addresses")} value={data.addresses} />
          <Figure label={t("panel.attacks.known")} value={data.knownAddresses} />
        </View>
        {first === undefined || last === undefined || data.attacks === 0 ? null : (
          <LineChart
            title={t("panel.attacks.trend")}
            series={[
              {
                label: t("panel.attacks.attacks"),
                points: data.timeline.map(({ at, attacks }) => ({ at: Date.parse(at), value: attacks })),
              },
            ]}
            format={(value) => String(Math.round(value))}
            from={Date.parse(first.at)}
            to={Date.parse(last.at)}
            peakLabel={t("panel.attacks.peak")}
          />
        )}
      </Card>
      {data.addressesCanBeForged ? <Banner tone="busy" text={t("panel.attacks.forged")} /> : null}
      <Section
        title={t("panel.attacks.from")}
        footer={
          data.addresses > data.attackers.length
            ? t("panel.attacks.shown", { shown: data.attackers.length, total: data.addresses })
            : undefined
        }
      >
        <Rows items={data.attackers} keyOf={(one) => one.address} empty={t("panel.attacks.none")}>
          {(one) => (
            <Row
              title={one.address}
              subtitle={[
                one.kinds.map((kind) => t(`panel.attacks.kinds.${kind}`)).join(", "),
                [one.country, one.network].filter((part) => part !== null).join(", "),
              ]
                .filter((part) => part !== "")
                .join(" · ")}
              left={<StatusDot tone={one.known === null ? "bad" : "busy"} />}
              right={<Muted>{String(one.attacks)}</Muted>}
              onPress={() => onOpen(one)}
            />
          )}
        </Rows>
      </Section>
    </>
  );
}

function Figure({ label, value }: { label: string; value: number }) {
  const palette = usePalette();
  return (
    <View style={{ flex: 1 }} accessible accessibilityLabel={`${label}, ${value}`}>
      <Text style={{ color: palette.ink, fontSize: 22, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
        {String(value)}
      </Text>
      <Text style={{ color: palette.muted, fontSize: 13 }}>{label}</Text>
    </View>
  );
}

/** Short words the person may want to copy, one to a line. */
function Words({ title, words }: { title: string; words: readonly string[] }) {
  const palette = usePalette();
  return words.length === 0 ? null : (
    <Section title={title}>
      <Text
        selectable
        style={{ color: palette.ink, fontFamily: monoFont, fontSize: 13, lineHeight: 20, padding: space.lg }}
      >
        {words.join("\n")}
      </Text>
    </Section>
  );
}
