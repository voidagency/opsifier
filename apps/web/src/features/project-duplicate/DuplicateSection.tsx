import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../../ui";
import { DuplicateProjectDialog } from "./DuplicateProjectDialog";

/** The project settings' way to make a copy: what it takes, then the dialog. */
export function DuplicateSection({ project }: { project: string }) {
  const { t } = useTranslation("project-duplicate");
  const [open, setOpen] = useState(false);
  return (
    <div className="grid justify-items-start gap-3">
      <ul className="grid max-w-[60ch] list-disc gap-1 pl-5 text-sm text-muted">
        <li>{t("section.kept")}</li>
        <li>{t("section.data")}</li>
        <li>{t("section.left")}</li>
      </ul>
      <Button onClick={() => setOpen(true)}>{t("section.button")}</Button>
      <DuplicateProjectDialog project={project} open={open} onOpenChange={setOpen} />
    </div>
  );
}
