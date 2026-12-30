import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import {
  Button,
  EmptyState,
  ErrorState,
  Field,
  FormBanner,
  Input,
  PageHeader,
  Select,
  Skeleton,
  toast,
} from "../../ui";
import { useCurrentUser } from "../auth/session";
import { projectsQuery } from "../projects/api";
import { githubStatusQuery } from "../services/tabs/source/api";
import { imageDestinationsQuery, imagesApi, imagesKey } from "./api";
import { requestOf } from "./draft";
import { ImageFields } from "./ImageFields";
import { useImageForm } from "./useImageForm";

function NewImageForm({ projects, registry }: { projects: readonly string[]; registry: string }) {
  const { t } = useTranslation(["images", "common"]);
  const [project, setProject] = useState(projects[0] ?? "");
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const github = useQuery(githubStatusQuery);
  const { form, problems } = useImageForm({ registry }, async (draft) => {
    const image = await imagesApi.create(project, { ...requestOf(draft), name: draft.name.trim() });
    toast.success(t("create.done"));
    void queryClient.invalidateQueries({ queryKey: imagesKey });
    await navigate({
      // A repository elsewhere may still need the key that its settings make.
      to: draft.host === "git" ? "/images/$project/$image/settings" : "/images/$project/$image",
      params: { project, image: image.name },
    });
    return image;
  });
  return (
    <form onSubmit={form.handleSubmit} noValidate className="grid grid-cols-1 max-w-[900px] gap-10">
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2" aria-label={t("create.what")}>
        <Field label={t("form.project")} hint={t("form.projectHint")}>
          <Select
            className="min-w-0"
            value={project}
            onValueChange={setProject}
            options={projects.map((name) => ({ value: name, label: name }))}
          />
        </Field>
        <Field label={t("form.name")} hint={t("form.nameHint")} error={problems.name}>
          <Input
            {...form.field("name")}
            mono
            placeholder="app"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
          />
        </Field>
      </section>
      <ImageFields
        form={form}
        problems={problems}
        project={project}
        settings={null}
        admin
        github={github.data?.configured ?? false}
      />
      {form.banner && <FormBanner>{form.banner}</FormBanner>}
      <div>
        <Button type="submit" variant="primary" pending={form.pending}>
          {t("create.submit")}
        </Button>
      </div>
    </form>
  );
}

/** A new image: where its code is, how it is built, where it goes and what follows its repository. */
export function NewImagePage() {
  const { t } = useTranslation(["images", "common"]);
  const admin = useCurrentUser()?.role === "admin";
  const projects = useQuery(projectsQuery);
  const registries = useQuery({ ...imageDestinationsQuery, enabled: admin });
  const names = projects.data?.projects.map(({ name }) => name) ?? [];
  const failure = projects.error ?? registries.error;
  const [registry, ...others] = registries.data?.items ?? [];
  return (
    <>
      <PageHeader title={t("create.label")} description={t("create.description")} />
      <div className="px-4 py-6 md:px-6 lg:px-8">
        {!admin ? (
          <EmptyState
            illustration="no-deployments"
            title={t("create.adminOnly")}
            description={t("empty.member")}
          />
        ) : projects.data !== undefined && registries.data !== undefined ? (
          names.length === 0 ? (
            <EmptyState
              illustration="no-projects"
              title={t("create.noProject")}
              description={t("create.noProjectHint")}
            />
          ) : (
            <NewImageForm
              projects={names}
              registry={registry !== undefined && others.length === 0 ? registry.id : ""}
            />
          )
        ) : failure !== null ? (
          <ErrorState
            message={errorMessage(failure, t)}
            onRetry={() => Promise.all([projects.refetch(), registries.refetch()])}
          />
        ) : (
          <div className="grid grid-cols-1 gap-3">
            <Skeleton className="h-12" />
            <Skeleton className="h-40" />
          </div>
        )}
      </div>
    </>
  );
}
