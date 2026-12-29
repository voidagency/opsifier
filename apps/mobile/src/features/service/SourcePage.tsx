import type { ServiceRef } from "@opsifier/client";
import { type SaveSourceRequest, type ServiceSource, saveSourceRequest } from "@opsifier/contract";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { formatBytes, formatRelative } from "../../lib/format";
import { useCall, useMay, useServerQuery } from "../../state/use-server-query";
import { Banner, Button, Muted, Row, Section } from "../../ui/components";
import { SearchField, SwitchRow, TextField } from "../../ui/kit/fields";
import { QueryPart } from "../../ui/kit/QueryPart";
import { PulledScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import { Sheet } from "../../ui/kit/sheet";
import { repositoryOf } from "./image-reference";
import { serviceKey } from "./keys";

type Source<Type extends ServiceSource["type"]> = Extract<ServiceSource, { type: Type }>;

/** Where the code or the image of a service comes from. */
export function SourcePage({ target }: { target: ServiceRef }) {
  const { t } = useI18n();
  const source = useServerQuery(serviceKey("source", target), (api) => api.source(target));
  return (
    <PulledScreen queries={[source]}>
      <Muted>{t("work.source.lead")}</Muted>
      <QueryPart query={source}>
        {(data) => {
          if (data.source === null) {
            return <Banner tone="off" text={t("work.source.none")} />;
          }
          const key = JSON.stringify(data.source);
          switch (data.source.type) {
            case "image":
              return <ImageSource key={key} target={target} saved={data.source} />;
            case "github":
              return <GithubSource key={key} target={target} saved={data.source} />;
            case "git":
              return <GitSource key={key} target={target} saved={data.source} />;
            default:
              return <SentSource saved={data.source} />;
          }
        }}
      </QueryPart>
    </PulledScreen>
  );
}

/** Saves a source, build settings left as they are. */
function useSaveSource(target: ServiceRef) {
  const { t } = useI18n();
  return useCall((api, next: SaveSourceRequest) => api.saveSource(target, next), {
    refresh: [serviceKey("source", target), serviceKey("pending", target), serviceKey("service", target)],
    done: t("pages.nextDeployment"),
  });
}

function ImageSource({ target, saved }: { target: ServiceRef; saved: Source<"image"> }) {
  const { t } = useI18n();
  const maySave = useMay()("saveSource", target.project);
  const save = useSaveSource(target);
  const [image, setImage] = useState(saved.image);
  const next = saveSourceRequest.safeParse({
    type: "image",
    image,
    username: saved.username ?? undefined,
  });
  // The panel forgets a registry's password with its repository, and this screen never asks for one.
  const moved = saved.hasPassword && repositoryOf(image) !== repositoryOf(saved.image);
  return (
    <>
      <TextField
        label={t("work.source.image")}
        hint={saved.hasPassword ? t("work.source.keptPassword") : t("work.source.imageHint")}
        error={moved ? t("work.source.otherRepository") : null}
        value={image}
        onChangeText={setImage}
        keyboardType="url"
        mono
        editable={maySave}
      />
      {maySave ? (
        <Button
          label={t("common.save")}
          loading={save.isPending}
          disabled={!next.success || moved || image.trim() === saved.image}
          onPress={() => next.success && save.mutate(next.data)}
        />
      ) : null}
    </>
  );
}

function GithubSource({ target, saved }: { target: ServiceRef; saved: Source<"github"> }) {
  const { t } = useI18n();
  const may = useMay();
  const maySave = may("saveSource", target.project);
  const save = useSaveSource(target);
  const [typed, setTyped] = useState({ repository: saved.repository, ref: saved.ref, path: saved.path });
  const [picking, setPicking] = useState<"repository" | "ref" | null>(null);
  const next = saveSourceRequest.safeParse({ type: "github", ...typed });
  const auto = useCall((api, enabled: boolean) => api.pages.setAutoDeploy(target, enabled), {
    refresh: [serviceKey("source", target)],
    done: (_answer, enabled) => t(enabled ? "work.source.autoDeployOn" : "work.source.autoDeployOff"),
  });
  return (
    <>
      <TextField
        label={t("work.source.repository")}
        hint={t("work.source.repositoryHint")}
        value={typed.repository}
        onChangeText={(repository) => setTyped({ ...typed, repository })}
        keyboardType="url"
        editable={maySave}
      />
      {maySave && may("githubRepositories") ? (
        <Button
          label={t("work.source.pick")}
          variant="secondary"
          compact
          onPress={() => setPicking("repository")}
        />
      ) : null}
      <TextField
        label={t("work.source.ref")}
        hint={t("work.source.refHint")}
        value={typed.ref}
        onChangeText={(ref) => setTyped({ ...typed, ref })}
        editable={maySave}
      />
      {maySave && may("githubBranches") ? (
        <Button
          label={t("work.source.pickBranch")}
          variant="secondary"
          compact
          onPress={() => setPicking("ref")}
        />
      ) : null}
      <TextField
        label={t("work.source.path")}
        value={typed.path}
        onChangeText={(path) => setTyped({ ...typed, path })}
        mono
        editable={maySave}
      />
      {maySave ? (
        <Button
          label={t("common.save")}
          loading={save.isPending}
          disabled={
            !next.success ||
            (typed.repository.trim() === saved.repository &&
              typed.ref.trim() === saved.ref &&
              typed.path.trim() === saved.path)
          }
          onPress={() => next.success && save.mutate(next.data)}
        />
      ) : null}
      <Section>
        <SwitchRow
          title={t("work.source.autoDeploy")}
          subtitle={t("work.source.autoDeployHint")}
          value={saved.autoDeploy}
          onChange={(enabled) => auto.mutate(enabled)}
          disabled={!may("autoDeploy", target.project) || auto.isPending}
        />
      </Section>
      {picking === "repository" ? (
        <PickRepository
          onPick={(repository, branch) => {
            setTyped({ ...typed, repository, ref: branch });
            setPicking(null);
          }}
          onClose={() => setPicking(null)}
        />
      ) : null}
      {picking === "ref" ? (
        <PickBranch
          repository={typed.repository.trim()}
          onPick={(ref) => {
            setTyped({ ...typed, ref });
            setPicking(null);
          }}
          onClose={() => setPicking(null)}
        />
      ) : null}
    </>
  );
}

/** The repositories the panel's GitHub access sees. */
export function PickRepository({
  onPick,
  onClose,
}: {
  onPick: (repository: string, branch: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [search, setSearch] = useState("");
  const found = useServerQuery(["github-repositories", search.trim()], (api, signal) =>
    api.server.github.repositories(search.trim(), signal),
  );
  return (
    <Sheet title={t("work.source.pick")} onClose={onClose}>
      <SearchField value={search} onChange={setSearch} placeholder={t("work.source.search")} />
      <QueryPart query={found}>
        {(data) => (
          <Section>
            <Rows items={data.items} keyOf={(one) => one.fullName} empty={t("work.source.noRepository")}>
              {(one) => (
                <Row
                  title={one.fullName}
                  subtitle={
                    one.private ? `${one.defaultBranch} · ${t("work.source.private")}` : one.defaultBranch
                  }
                  onPress={() => onPick(one.fullName, one.defaultBranch)}
                  chevron={false}
                />
              )}
            </Rows>
          </Section>
        )}
      </QueryPart>
    </Sheet>
  );
}

export function PickBranch({
  repository,
  onPick,
  onClose,
}: {
  repository: string;
  onPick: (branch: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [search, setSearch] = useState("");
  const [owner = "", repo = ""] = repository.split("/");
  const found = useServerQuery(
    ["github-branches", repository, search.trim()],
    (api, signal) => api.server.github.branches(owner, repo, search.trim(), signal),
    { enabled: owner !== "" && repo !== "" },
  );
  return (
    <Sheet title={t("work.source.pickBranch")} onClose={onClose}>
      <SearchField value={search} onChange={setSearch} placeholder={t("work.source.searchBranch")} />
      {found.fetchStatus === "idle" && found.data === undefined && !found.isError ? (
        <Muted>{t("work.source.noBranch")}</Muted>
      ) : (
        <QueryPart query={found}>
          {(data) => (
            <Section>
              <Rows items={data.items} keyOf={(one) => one.name} empty={t("work.source.noBranch")}>
                {(one) => <Row title={one.name} onPress={() => onPick(one.name)} chevron={false} />}
              </Rows>
            </Section>
          )}
        </QueryPart>
      )}
    </Sheet>
  );
}

function GitSource({ target, saved }: { target: ServiceRef; saved: Source<"git"> }) {
  const { t } = useI18n();
  const maySave = useMay()("saveSource", target.project);
  const save = useSaveSource(target);
  const [typed, setTyped] = useState({ url: saved.url, ref: saved.ref, path: saved.path });
  const next = saveSourceRequest.safeParse({ type: "git", ...typed });
  return (
    <>
      <TextField
        label={t("work.source.address")}
        value={typed.url}
        onChangeText={(url) => setTyped({ ...typed, url })}
        keyboardType="url"
        mono
        editable={maySave}
      />
      <TextField
        label={t("work.source.ref")}
        hint={t("work.source.refHint")}
        value={typed.ref}
        onChangeText={(ref) => setTyped({ ...typed, ref })}
        editable={maySave}
      />
      <TextField
        label={t("work.source.path")}
        value={typed.path}
        onChangeText={(path) => setTyped({ ...typed, path })}
        mono
        editable={maySave}
      />
      {maySave ? (
        <Button
          label={t("common.save")}
          loading={save.isPending}
          disabled={
            !next.success ||
            (typed.url.trim() === saved.url &&
              typed.ref.trim() === saved.ref &&
              typed.path.trim() === saved.path)
          }
          onPress={() => next.success && save.mutate(next.data)}
        />
      ) : null}
    </>
  );
}

/** A Dockerfile or an archive: they are written and sent from a computer. */
function SentSource({ saved }: { saved: Source<"dockerfile"> | Source<"upload"> }) {
  const { t, language } = useI18n();
  return (
    <>
      <Section>
        {saved.type === "upload" ? (
          <Row
            title={saved.fileName}
            subtitle={t("work.source.sentOn", {
              when: formatRelative(saved.uploadedAt, language),
              size: formatBytes(saved.sizeBytes, language) ?? "",
            })}
          />
        ) : (
          <Row title={t("work.source.types.dockerfile")} subtitle={saved.dockerfile.trim().slice(0, 600)} />
        )}
      </Section>
      <Muted>{t("work.source.onlyWeb")}</Muted>
    </>
  );
}
