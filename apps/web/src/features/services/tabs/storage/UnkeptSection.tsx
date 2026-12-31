import { isCleanAbsolutePath, volumeMountSpec } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { HardDrive } from "lucide-react";
import { useTranslation } from "react-i18next";
import { formatBytes, formatDateTime, formatRelativeTime } from "../../../../lib/format";
import { errorMessage } from "../../../../lib/forms";
import { Button, ErrorState, FormBanner, MonoValue, SectionIntro, Skeleton, Tooltip } from "../../../../ui";
import { useServiceParams } from "../../api";
import { unkeptQuery } from "./api";

export interface VolumeToAdd {
  path: string;
  /** The image has files there too. */
  inImage: boolean;
}

const canHoldVolume = (path: string): boolean =>
  isCleanAbsolutePath(path) && volumeMountSpec.shape.mountPath.safeParse(path).success;

/** What a service writes where nothing is mounted, and loses with its container. Not there when that means nothing. */
export function UnkeptSection({ onAdd }: { onAdd: (volume: VolumeToAdd) => void }) {
  const { t, i18n } = useTranslation(["service-storage", "common"]);
  const { project, service } = useServiceParams();
  const { data, isPending, isError, error, refetch } = useQuery(unkeptQuery(project, service));
  if (data?.lookedAt === null) {
    return null;
  }

  const row = (volume: VolumeToAdd, detail: string, at: string | null) => (
    <li
      key={volume.path}
      className="grid items-center justify-items-start gap-x-3 gap-y-2 border-b py-2.5 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_auto]"
    >
      <span className="grid w-full min-w-0 gap-0.5">
        <span className="min-w-0 text-sm">
          <MonoValue value={volume.path} truncate />
        </span>
        <span className="text-xs text-muted">
          {detail}
          {at !== null && (
            <>
              {" · "}
              <Tooltip content={formatDateTime(at, i18n.language)}>
                <span>{t("unkept.last", { when: formatRelativeTime(at, i18n.language) })}</span>
              </Tooltip>
            </>
          )}
        </span>
      </span>
      {canHoldVolume(volume.path) && (
        <Button
          size="sm"
          icon={<HardDrive aria-hidden="true" className="size-4" />}
          onClick={() => onAdd(volume)}
        >
          {t("unkept.keep")}
        </Button>
      )}
    </li>
  );

  const body = () => {
    if (isPending) {
      return <Skeleton className="h-6" />;
    }
    if (isError) {
      return <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />;
    }
    const { folders, dataFolders, others, partial } = data;
    if (folders.length === 0 && dataFolders.length === 0) {
      return <p className="text-sm text-muted">{t(partial ? "unkept.noneFound" : "unkept.none")}</p>;
    }
    return (
      <div className="grid gap-4">
        <FormBanner tone="warning">{t("unkept.goes")}</FormBanner>
        <ul className="border-y">
          {folders.map(({ path, files, bytes, inImage, lastWrittenAt }) =>
            row(
              { path, inImage },
              `${t("unkept.files", { count: files })} · ${formatBytes(bytes)}`,
              lastWrittenAt,
            ),
          )}
          {dataFolders.map((path) => row({ path, inImage: false }, t("unkept.data"), null))}
        </ul>
        {(others > 0 || partial) && (
          <p className="text-xs text-muted">
            {[others > 0 && t("unkept.others", { count: others }), partial && t("unkept.partial")]
              .filter((line) => line !== false)
              .join(" ")}
          </p>
        )}
      </div>
    );
  };

  return (
    <section className="grid gap-x-10 gap-y-4 border-t px-4 py-6 md:px-6 lg:grid-cols-[minmax(0,260px)_minmax(0,720px)] lg:px-8">
      <SectionIntro pictogram="logs" title={t("unkept.title")} description={t("unkept.description")} />
      {body()}
    </section>
  );
}
