import { Outlet } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import { ErrorState, Skeleton, useDocumentTitle } from "../../ui";
import { useServiceParams } from "../services/api";
import { useServiceDetail } from "../services/detail";
import { RenameDialog } from "../services/RenameDialog";
import { ServiceHeader } from "../services/ServiceHeader";
import { ServiceToolbar } from "../services/ServiceLayout";

/** The frame of every box tab. It is a service like an App, so it has the same identity and toolbar. */
export function BoxLayout() {
  const { t } = useTranslation("box");
  const { project, service } = useServiceParams();
  const { detail, error, refetch } = useServiceDetail(project, service);
  const [renaming, setRenaming] = useState(false);
  useDocumentTitle(service);

  if (detail === undefined) {
    return (
      <div className="px-4 py-6 md:px-6 lg:px-8">
        {error ? (
          <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
        ) : (
          <Skeleton className="h-16" />
        )}
      </div>
    );
  }

  return (
    <>
      <ServiceHeader
        project={project}
        service={service}
        detail={detail}
        toolbar={<ServiceToolbar detail={detail} />}
        onRename={() => setRenaming(true)}
      />
      <Outlet />
      <RenameDialog project={project} service={service} open={renaming} onOpenChange={setRenaming} />
    </>
  );
}
