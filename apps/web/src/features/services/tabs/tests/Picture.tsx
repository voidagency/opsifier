import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../../../lib/cn";
import { useSeen } from "../../../../lib/useSeen";
import { Dialog, Skeleton } from "../../../../ui";
import { useServiceParams } from "../../api";
import { testPictureQuery } from "./api";

/**
 * A picture kept with a run, small in its place and whole on a click. It is read once it comes into
 * view: a run can hold a hundred of them.
 */
export function Picture({
  run,
  file,
  label,
  description,
  className,
}: {
  run: string;
  file: string;
  /** What the picture shows, such as "/contact on a phone". */
  label: string;
  description?: string;
  /** The size it takes in its place. */
  className: string;
}) {
  const { t } = useTranslation("service-tests");
  const { project, service } = useServiceParams();
  const [open, setOpen] = useState(false);
  const [place, seen] = useSeen<HTMLDivElement>();
  const picture = useQuery({ ...testPictureQuery(project, service, run, file), enabled: seen });

  if (picture.isError) {
    return (
      <div
        className={cn("grid place-items-center rounded-sm border bg-wash p-2 text-xs text-muted", className)}
      >
        {t("picture.failed")}
      </div>
    );
  }
  if (picture.data === undefined) {
    return (
      <div ref={place} className={className}>
        <Skeleton className="size-full" />
      </div>
    );
  }
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={t("picture.open", { label })}
        className={cn("block overflow-hidden rounded-sm border bg-wash hover:border-accent", className)}
      >
        <img src={picture.data} alt="" className="block size-full object-cover object-top-left" />
      </button>
      <Dialog open={open} onOpenChange={setOpen} size="lg" title={label} description={description}>
        <img src={picture.data} alt={label} className="mx-auto block h-auto max-w-full rounded-sm border" />
      </Dialog>
    </>
  );
}
