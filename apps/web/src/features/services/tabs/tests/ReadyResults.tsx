import {
  type FoundPoint,
  foundPoints,
  type ReadyLanguage,
  type ReadyOutcome,
  readyPointName,
  readyReasonText,
  type TestRunDetail,
} from "@opsifier/contract";
import { useTranslation } from "react-i18next";
import { Lamp, type VisualState } from "../../../../ui";
import { useServiceParams } from "../../api";
import { testPicturePath } from "./api";
import { Picture } from "./Picture";

/** What could not be seen has a sign of its own: it is neither good nor bad. */
const POINT_STATES: Record<ReadyOutcome, VisualState> = {
  failed: "failed",
  undone: "unknown",
  warned: "degraded",
  passed: "running",
  skipped: "stopped",
};

/** The language of the words that the panel, the phone and the command line share. */
export function useReadyLanguage(): ReadyLanguage {
  const { i18n } = useTranslation();
  return i18n.language.startsWith("fr") ? "fr" : "en";
}

function PointRow({ run, point }: { run: string; point: FoundPoint }) {
  const { t } = useTranslation("service-tests");
  const { project, service } = useServiceParams();
  const language = useReadyLanguage();
  const name = readyPointName(point, language);
  // The same thing seen on both screens is one thing.
  const seen = [...new Set(point.seen)];
  return (
    <li className="grid grid-cols-1 gap-2 border-b py-2.5">
      <div className="flex items-start gap-2.5">
        <Lamp
          state={POINT_STATES[point.outcome]}
          still
          label={t(`points.${point.outcome}`)}
          className="mt-1 self-start"
        />
        <div className="min-w-0 flex-1">
          <p className="text-sm [overflow-wrap:anywhere]">
            {name}
            {point.only !== null && <span className="text-muted"> · {t(`only.${point.only}`)}</span>}
          </p>
          {point.reason !== null && (
            <p className="max-w-[75ch] text-sm text-muted">{readyReasonText(point.reason, language)}</p>
          )}
          {seen.length > 0 && (
            <ul aria-label={t("points.seen", { name })} className="mt-1 grid gap-0.5">
              {seen.map((one) => (
                <li key={one} className="font-mono text-xs text-muted [overflow-wrap:anywhere]">
                  {one}
                </li>
              ))}
            </ul>
          )}
          {point.more > 0 && <p className="text-xs text-muted">{t("points.more", { count: point.more })}</p>}
        </div>
      </div>
      {point.pictures.length > 0 && (
        <div className="flex flex-wrap gap-2 sm:pl-6">
          {point.pictures.map(({ file, device }) => (
            <Picture
              key={file}
              path={testPicturePath(project, service, run, file)}
              label={t(`picture.${device}`, { path: name })}
              className={device === "phone" ? "h-28 w-16" : "h-28 w-44"}
            />
          ))}
        </div>
      )}
    </li>
  );
}

/** Each point of a ready-made check, in the order it is read, with what was seen of it. */
export function ReadyResults({ run }: { run: TestRunDetail }) {
  const { t } = useTranslation("service-tests");
  const points = foundPoints(run.tests);
  return points.length === 0 ? null : (
    <ul aria-label={t("results.points")} className="w-full border-t">
      {points.map((point) => (
        <PointRow key={`${point.code}:${point.page}:${point.only}`} run={run.id} point={point} />
      ))}
    </ul>
  );
}
