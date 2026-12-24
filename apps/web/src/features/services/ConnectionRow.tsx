import type { ReactNode } from "react";
import { Pictogram, type PictogramName } from "../../ui";

/** One way to reach a service: whether it works, from where, and at what address. */
export function ConnectionRow({
  lamp,
  pictogram,
  label,
  children,
}: {
  lamp?: ReactNode;
  pictogram: PictogramName;
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b py-2.5 last:border-b-0">
      {lamp}
      <Pictogram name={pictogram} className="text-muted" />
      <span className="min-w-0 flex-1 basis-44 text-sm">{label}</span>
      <span className="min-w-0 max-w-full">{children}</span>
    </div>
  );
}
