import {
  type ActionEntry,
  actionsTopic,
  type OutsideDelivery,
  type OutsideProgramState,
  type OutsideSite,
} from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ScrollText, Square, Undo2 } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../../lib/format";
import { useTopic } from "../../lib/realtime";
import { Button, ConfirmDialog, Lamp } from "../../ui";
import { actionDetailQuery, actionsApi } from "../activity/api";
import { actionPhase } from "../activity/labels";
import { outsidePace, refreshOutsideSites } from "../outside-sites/api";
import { useSentence } from "../outside-sites/states";
import { useActionLog } from "../services/LiveAction";
import { outsideDeliveriesApi } from "./api";
import { deliveryLamps, useAskingReason, useDeliverySentence } from "./states";

/** As many as say how things have been going. The others are there on demand. */
const SHOWN = 5;

/** The step that a delivery is at, as its Action tells it. */
function Phase({ id }: { id: string }) {
  const { t } = useTranslation("activity");
  const { data, refetch } = useQuery({ ...actionDetailQuery(id), refetchInterval: outsidePace(true) });
  useTopic<ActionEntry>(actionsTopic, (action) => {
    if (action.id === id) {
      void refetch();
    }
  });
  const phase = data === undefined ? null : actionPhase(data, t);
  return phase === null ? null : <p className="text-sm text-muted">{phase}</p>;
}

/** Stops a delivery, for as long as that can be done. */
function StopButton({ delivery: { id, kind, version, steps } }: { delivery: OutsideDelivery }) {
  const { t } = useTranslation("outside-deliveries");
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState(false);
  // A version that is being put there gets there first, however long that takes, and is undone afterwards.
  const [stopping, setStopping] = useState(false);
  const isLate = steps.some(({ step }) => step === "back");
  const stop = async () => {
    await actionsApi.cancel(id);
    setStopping(true);
    await refreshOutsideSites(queryClient);
  };
  return (
    <>
      <Button
        size="sm"
        icon={<Square aria-hidden="true" className="size-3.5" />}
        pending={stopping && !isLate}
        disabledReason={isLate ? t("stop.late") : undefined}
        onClick={() => setAsking(true)}
      >
        {t("stop.label")}
      </Button>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={t(kind === "back" ? "stop.backTitle" : "stop.title", { version })}
        description={t(kind === "back" ? "stop.backHint" : "stop.hint")}
        confirmLabel={t("stop.label")}
        onConfirm={stop}
      />
    </>
  );
}

/** Brings the version before back, once somebody has read which one that is and what it can cost. */
function BackButton({
  site,
  delivery: { id, version: from },
  version,
  disabledReason,
  onStarted,
}: {
  site: OutsideSite;
  delivery: OutsideDelivery;
  /** The one that would be back. */
  version: string;
  disabledReason: string | undefined;
  onStarted: (action: ActionEntry) => Promise<void>;
}) {
  const { t } = useTranslation("outside-deliveries");
  const [asking, setAsking] = useState(false);
  const label = t("back.label", { version });
  return (
    <>
      <Button
        size="sm"
        icon={<Undo2 aria-hidden="true" className="size-3.5" />}
        disabledReason={disabledReason}
        onClick={() => setAsking(true)}
      >
        {label}
      </Button>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={t("back.title", { version })}
        description={t("back.hint", { name: site.name, from, version })}
        confirmLabel={label}
        onConfirm={async () => onStarted(await outsideDeliveriesApi.goBack(site.id, id))}
      />
    </>
  );
}

function Delivery({ delivery, children }: { delivery: OutsideDelivery; children: ReactNode }) {
  const { t, i18n } = useTranslation("outside-deliveries");
  const told = useDeliverySentence();
  const sentence = useSentence();
  const { id, kind, status, worse, note, askedBy, at } = delivery;
  const word = kind === "back" && (status === "running" || status === "delivered") ? "statusBack" : "status";
  return (
    <li className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2.5 border-b py-3">
      <div className="grid min-w-0 flex-1 basis-72 justify-items-start gap-1">
        <Lamp state={deliveryLamps[status]} label={t(`${word}.${status}`)} showLabel />
        <p className="text-sm wrap-anywhere">{told(delivery)}</p>
        {status === "running" && <Phase id={id} />}
        {worse.length > 0 && (
          <div className="text-sm">
            <p className="text-xs text-muted">
              {t(`worse.${status === "running" || status === "undone" ? status : "stuck"}`)}
            </p>
            <ul className="mt-0.5 grid gap-0.5 border-l pl-3">
              {worse.map((finding) => (
                <li key={finding.key} className="wrap-anywhere">
                  {sentence(finding)}
                </li>
              ))}
            </ul>
          </div>
        )}
        <p className="text-xs wrap-anywhere text-muted">
          {t("list.by", { who: askedBy, when: formatDateTime(at, i18n.language) })}
          {note !== null && ` · ${note}`}
        </p>
      </div>
      <div className="flex flex-wrap gap-2">{children}</div>
    </li>
  );
}

/** What was put online of a site, the newest first, and what can still be done about it. */
export function Deliveries({
  site,
  program,
  deliveries,
  onStarted,
}: {
  site: OutsideSite;
  /** Null once it is removed: what it had put online stays. */
  program: OutsideProgramState | null;
  deliveries: readonly OutsideDelivery[];
  onStarted: (action: ActionEntry) => Promise<void>;
}) {
  const { t } = useTranslation(["outside-deliveries", "activity"]);
  const [all, setAll] = useState(false);
  const { openLog, logDialog } = useActionLog();
  const askingReason = useAskingReason();
  // The one that can be undone may be an old one, when those after it changed nothing.
  const shown = deliveries.filter(({ canGoBack }, index) => all || index < SHOWN || canGoBack);
  const others = deliveries.length - shown.length;
  return (
    <div className="grid grid-cols-1 justify-items-start gap-3">
      <ol aria-label={t("list.label")} className="w-full border-t">
        {shown.map((delivery) => {
          const { id, status, previous, canGoBack } = delivery;
          return (
            <Delivery key={id} delivery={delivery}>
              {status === "running" && <StopButton delivery={delivery} />}
              {canGoBack && previous !== null && program !== null && (
                <BackButton
                  site={site}
                  delivery={delivery}
                  version={previous}
                  disabledReason={askingReason(site, program)}
                  onStarted={onStarted}
                />
              )}
              <Button
                size="sm"
                variant="ghost"
                icon={<ScrollText aria-hidden="true" className="size-3.5" />}
                onClick={() => openLog(id)}
              >
                {t("activity:view")}
              </Button>
            </Delivery>
          );
        })}
      </ol>
      {others > 0 && (
        <Button size="sm" onClick={() => setAll(true)}>
          {t("list.more", { count: others })}
        </Button>
      )}
      {logDialog}
    </div>
  );
}
