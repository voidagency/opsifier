import {
  type BoxRepository,
  type BoxRepositoryAccess,
  type BoxRepositoryLink,
  gitHostOf,
  saveBoxRepositoryRequest,
  saveBoxRepositoryTokenRequest,
  tokenUsernameFor,
} from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../../../../lib/format";
import { errorMessage, schemaErrors, useForm } from "../../../../lib/forms";
import {
  Button,
  ConfirmDialog,
  CopyButton,
  Field,
  FormBanner,
  Input,
  MonoValue,
  PasswordInput,
  toast,
} from "../../../../ui";
import { pastedAddress } from "./address";
import { boxRepositoryApi, boxRepositoryKey } from "./api";

interface SettingsProps {
  project: string;
  service: string;
  /** Why this person can't change what the box is linked to. */
  lockedReason: string | undefined;
  /** Takes the settings as they are after a change. */
  onSaved: (settings: BoxRepository) => Promise<void>;
}

function AddressForm({
  link,
  project,
  service,
  onSaved,
  onCancel,
}: SettingsProps & { link: BoxRepositoryLink | null; onCancel?: () => void }) {
  const { t } = useTranslation("service-box-repository");
  const form = useForm({
    t,
    initialValues: { url: link?.url ?? "", folder: link?.folder ?? "." },
    validate: ({ url, folder }) =>
      schemaErrors<"url" | "folder">(
        saveBoxRepositoryRequest,
        { url: pastedAddress(url), folder: folder.trim() === "" ? "." : folder },
        {
          url: t(url.trim() === "" ? "link.urlRequired" : "link.urlInvalid"),
          folder: t("link.folderInvalid"),
        },
      ),
    onSubmit: async ({ url, folder }) => {
      const settings = await boxRepositoryApi.link(project, service, {
        url: pastedAddress(url),
        folder: folder.trim() === "" ? "." : folder.trim(),
      });
      await onSaved(settings);
      toast.success(t("link.saved"));
      onCancel?.();
    },
  });

  return (
    <form onSubmit={form.handleSubmit} noValidate className="grid max-w-[650px] gap-4">
      {form.banner && <FormBanner>{form.banner}</FormBanner>}
      <Field label={t("link.url")} hint={t("link.urlHint")} error={form.errors.url}>
        <Input
          {...form.field("url")}
          mono
          placeholder="git@git.example.com:team/site.git"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
        />
      </Field>
      <Field label={t("link.folder")} hint={t("link.folderHint")} error={form.errors.folder}>
        <Input
          {...form.field("folder")}
          mono
          placeholder="."
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
        />
      </Field>
      {link !== null && <p className="text-sm text-muted">{t("link.changeRevokes")}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" pending={form.pending}>
          {t(link === null ? "link.submit" : "link.save")}
        </Button>
        {onCancel !== undefined && (
          <Button variant="ghost" disabled={form.pending} onClick={onCancel}>
            {t("common:actions.cancel")}
          </Button>
        )}
      </div>
    </form>
  );
}

interface CredentialProps extends SettingsProps {
  link: BoxRepositoryLink;
  /** Asks the repository what it allows, with what is saved here. */
  onTest: () => Promise<void>;
}

function SshKey({ link, project, service, lockedReason, onSaved, onTest }: CredentialProps) {
  const { t, i18n } = useTranslation("service-box-repository");
  const [dialog, setDialog] = useState<"replace" | "delete" | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const key = link.sshKey;
  const locked = lockedReason !== undefined;
  const missing = locked ? "key.locked" : "key.description";
  const description = key === null ? missing : (`key.where.${gitHostOf(link.url)}` as const);

  const make = async () => {
    await onSaved(await boxRepositoryApi.makeKey(project, service));
    toast.success(t("key.made"), t("key.madeHint"));
  };
  const makeFirst = async () => {
    setFailure(null);
    try {
      await make();
    } catch (cause) {
      setFailure(errorMessage(cause, t));
    }
  };
  const remove = async () => {
    await onSaved(await boxRepositoryApi.deleteKey(project, service));
    toast.success(t("key.deleted"), t("key.deletedHint"));
  };

  return (
    <div className="grid gap-3">
      <div>
        <h4 className="text-sm font-medium">{t("key.title")}</h4>
        <p className="mt-0.5 max-w-[80ch] text-sm text-muted">{t(description)}</p>
      </div>
      {failure !== null && <FormBanner>{failure}</FormBanner>}
      {key === null ? (
        !locked && (
          <div>
            <Button variant="primary" onClick={makeFirst}>
              {t("key.make")}
            </Button>
          </div>
        )
      ) : (
        <>
          <div className="flex items-start gap-2 rounded-sm border bg-raised p-2.5">
            <code className="min-w-0 flex-1 font-mono text-xs break-all">{key.publicKey}</code>
            <CopyButton value={key.publicKey} label={t("key.copy")} />
          </div>
          <p className="flex flex-wrap gap-x-2 text-sm">
            <span className="text-muted">{t("key.fingerprint")}</span>
            <MonoValue value={key.fingerprint} className="text-xs [overflow-wrap:anywhere]" />
            <span className="text-muted">
              {t("key.createdAt", { when: formatDateTime(key.createdAt, i18n.language) })}
            </span>
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={onTest}>
              {t("test.submit")}
            </Button>
            <Button size="sm" disabledReason={lockedReason} onClick={() => setDialog("replace")}>
              {t("key.replace")}
            </Button>
            <Button size="sm" disabledReason={lockedReason} onClick={() => setDialog("delete")}>
              {t("key.delete")}
            </Button>
          </div>
        </>
      )}
      <ConfirmDialog
        open={dialog === "replace"}
        onOpenChange={(open) => !open && setDialog(null)}
        title={t("key.replaceTitle")}
        description={t("key.replaceDescription")}
        confirmLabel={t("key.replaceConfirm")}
        onConfirm={make}
      />
      <ConfirmDialog
        open={dialog === "delete"}
        onOpenChange={(open) => !open && setDialog(null)}
        title={t("key.deleteTitle")}
        description={t("key.deleteDescription")}
        confirmLabel={t("key.deleteConfirm")}
        onConfirm={remove}
      />
    </div>
  );
}

function TokenForm({
  link,
  project,
  service,
  onSaved,
  onTest,
  onCancel,
}: CredentialProps & { onCancel?: () => void }) {
  const { t } = useTranslation("service-box-repository");
  const form = useForm({
    t,
    initialValues: { username: link.token?.username ?? tokenUsernameFor(link.url), token: "" },
    validate: ({ username, token }) =>
      schemaErrors<"username" | "token">(
        saveBoxRepositoryTokenRequest,
        { username, token },
        {
          username: t(username.trim() === "" ? "token.usernameRequired" : "token.usernameInvalid"),
          token: t(token.trim() === "" ? "token.tokenRequired" : "token.tokenInvalid"),
        },
      ),
    onSubmit: async ({ username, token }) => {
      await onSaved(await boxRepositoryApi.saveToken(project, service, { username, token }));
      toast.success(t("token.saved"));
      onCancel?.();
    },
  });

  return (
    <form onSubmit={form.handleSubmit} noValidate className="grid max-w-[650px] gap-4">
      {form.banner && <FormBanner>{form.banner}</FormBanner>}
      <div className="grid items-start gap-4 sm:grid-cols-2">
        <Field label={t("token.username")} hint={t("token.usernameHint")} error={form.errors.username}>
          <Input
            {...form.field("username")}
            mono
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
          />
        </Field>
        <Field label={t("token.token")} hint={t("token.tokenHint")} error={form.errors.token}>
          <PasswordInput {...form.field("token")} autoComplete="new-password" />
        </Field>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" pending={form.pending}>
          {t("token.save")}
        </Button>
        {onCancel === undefined ? (
          // A public repository can be read as it is, so it can be tried before there is a token.
          <Button variant="ghost" disabled={form.pending} onClick={onTest}>
            {t("test.unsigned")}
          </Button>
        ) : (
          <Button variant="ghost" disabled={form.pending} onClick={onCancel}>
            {t("common:actions.cancel")}
          </Button>
        )}
      </div>
    </form>
  );
}

function Token(props: CredentialProps) {
  const { t, i18n } = useTranslation("service-box-repository");
  const { link, project, service, lockedReason, onSaved, onTest } = props;
  const [replacing, setReplacing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const { token } = link;

  const remove = async () => {
    await onSaved(await boxRepositoryApi.deleteToken(project, service));
    toast.success(t("token.deleted"), t("token.deletedHint"));
  };

  // Nobody is asked for a token they couldn't save.
  if (token === null && lockedReason !== undefined) {
    return (
      <div className="grid gap-3">
        <div>
          <h4 className="text-sm font-medium">{t("token.title")}</h4>
          <p className="mt-0.5 max-w-[80ch] text-sm text-muted">{t("token.locked")}</p>
        </div>
        <div>
          <Button size="sm" onClick={onTest}>
            {t("test.unsigned")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="grid gap-3">
      <div>
        <h4 className="text-sm font-medium">{t("token.title")}</h4>
        {(token === null || replacing) && (
          <p className="mt-0.5 max-w-[80ch] text-sm text-muted">{t(`token.where.${gitHostOf(link.url)}`)}</p>
        )}
      </div>
      {token === null || replacing ? (
        <TokenForm {...props} onCancel={replacing ? () => setReplacing(false) : undefined} />
      ) : (
        <>
          <p className="flex flex-wrap items-baseline gap-x-2 text-sm">
            <MonoValue value={token.username} className="text-xs [overflow-wrap:anywhere]" />
            <span className="text-muted">
              {t("token.savedAt", { when: formatDateTime(token.savedAt, i18n.language) })}
            </span>
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={onTest}>
              {t("test.submit")}
            </Button>
            <Button size="sm" disabledReason={lockedReason} onClick={() => setReplacing(true)}>
              {t("token.replace")}
            </Button>
            <Button size="sm" disabledReason={lockedReason} onClick={() => setDeleting(true)}>
              {t("token.delete")}
            </Button>
          </div>
        </>
      )}
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={t("token.deleteTitle")}
        description={t("token.deleteDescription")}
        confirmLabel={t("token.deleteConfirm")}
        onConfirm={remove}
      />
    </div>
  );
}

/** What the repository allows with what the box was given. Nothing is written to find out. */
function TestResult({ link, access }: { link: BoxRepositoryLink; access: BoxRepositoryAccess }) {
  const { t } = useTranslation("service-box-repository");
  const { read, write, detail } = access;
  const said = detail !== "" && (
    <span className="block text-xs whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">{detail}</span>
  );
  if (!read) {
    return (
      <FormBanner title={t("test.refused")}>
        {t("test.refusedBody")}
        {said}
      </FormBanner>
    );
  }
  if (write !== true) {
    const unsigned = link.transport === "https" && link.token === null;
    return (
      <FormBanner tone="warning" title={t("test.readOnly")}>
        {t(unsigned ? "test.readOnlyUnsigned" : "test.readOnlyBody")}
        {!unsigned && said}
      </FormBanner>
    );
  }
  return <FormBanner tone="success">{t("test.ok")}</FormBanner>;
}

export interface LinkSectionProps {
  project: string;
  service: string;
  link: BoxRepositoryLink | null;
  lockedReason: string | undefined;
  access: BoxRepositoryAccess | null;
  onAccess: (access: BoxRepositoryAccess | null) => void;
}

/** The repository a box works on, and what the panel holds to reach it. The box itself never sees that. */
export function LinkSection({ project, service, link, lockedReason, access, onAccess }: LinkSectionProps) {
  const { t } = useTranslation("service-box-repository");
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [unlinking, setUnlinking] = useState(false);
  const [testFailure, setTestFailure] = useState<string | null>(null);
  const titleId = useId();

  const forgetTest = () => {
    onAccess(null);
    setTestFailure(null);
  };
  const onTest = async () => {
    forgetTest();
    try {
      onAccess(await boxRepositoryApi.test(project, service));
    } catch (cause) {
      setTestFailure(errorMessage(cause, t));
    }
  };
  const onSaved = async (settings: BoxRepository) => {
    const key = boxRepositoryKey(project, service);
    // What a test found was found with what has just been changed.
    forgetTest();
    queryClient.setQueryData(key, settings);
    await queryClient.invalidateQueries({ queryKey: [...key, "status"] });
  };
  const shared: SettingsProps = { project, service, lockedReason, onSaved };
  // The credential of one repository is never sent to another, so it goes with the address.
  const identity = link === null ? "" : `${link.url}|${link.folder}`;

  const unlink = async () => {
    await onSaved(await boxRepositoryApi.unlink(project, service));
    toast.success(t("link.unlinked"), t("link.unlinkedHint"));
  };

  return (
    <section aria-labelledby={titleId} className="grid gap-6">
      <div className="grid gap-1 border-b pb-3">
        <h3 id={titleId} className="font-medium">
          {t("link.title")}
        </h3>
        <p className="max-w-[80ch] text-sm text-muted">{t("link.description")}</p>
      </div>
      {link === null && lockedReason !== undefined && (
        <p className="max-w-[80ch] text-sm">{t("link.locked")}</p>
      )}
      {(link === null && lockedReason === undefined) || editing ? (
        <AddressForm
          key={identity}
          {...shared}
          link={link}
          onCancel={editing ? () => setEditing(false) : undefined}
        />
      ) : null}
      {link !== null && !editing && (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
              <dt className="text-muted">{t("link.url")}</dt>
              <dd className="font-mono text-xs leading-5 [overflow-wrap:anywhere]">{link.url}</dd>
              <dt className="text-muted">{t("link.folder")}</dt>
              <dd className={link.folder === "." ? undefined : "font-mono text-xs leading-5"}>
                {link.folder === "." ? t("root") : link.folder}
              </dd>
            </dl>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" disabledReason={lockedReason} onClick={() => setEditing(true)}>
                {t("link.edit")}
              </Button>
              <Button size="sm" disabledReason={lockedReason} onClick={() => setUnlinking(true)}>
                {t("link.unlink")}
              </Button>
            </div>
          </div>
          <div className="grid gap-3">
            {link.transport === "ssh" ? (
              <SshKey key={identity} {...shared} link={link} onTest={onTest} />
            ) : (
              <Token key={identity} {...shared} link={link} onTest={onTest} />
            )}
            <div aria-live="polite" className="max-w-[650px] empty:hidden">
              {testFailure !== null ? (
                <FormBanner>{testFailure}</FormBanner>
              ) : (
                access !== null && <TestResult link={link} access={access} />
              )}
            </div>
          </div>
        </>
      )}
      <ConfirmDialog
        open={unlinking}
        onOpenChange={setUnlinking}
        title={t("link.unlinkTitle")}
        description={t("link.unlinkDescription")}
        confirmLabel={t("link.unlinkConfirm")}
        onConfirm={unlink}
      />
    </section>
  );
}
