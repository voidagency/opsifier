import {
  createDnsAccountRequest,
  type DnsAccount,
  route53Policy,
  updateDnsAccountRequest,
} from "@opsifier/contract";
import { useTranslation } from "react-i18next";
import { schemaErrors, useForm } from "../../lib/forms";
import {
  Button,
  CopyButton,
  Dialog,
  Field,
  FormBanner,
  Input,
  PasswordInput,
  Textarea,
  toast,
} from "../../ui";
import { dnsApi } from "./api";

export interface AccountDialogProps {
  /** Null to connect one. */
  account: DnsAccount | null;
  onClose: () => void;
  onSaved: () => Promise<unknown>;
}

type Values = Record<"name" | "accessKeyId" | "secretAccessKey" | "zoneIds", string>;

const idsIn = (text: string): string[] => text.split(/[\s,]+/).filter((id) => id !== "");

const bodyOf = ({ zoneIds, ...values }: Values) => ({ ...values, zoneIds: idsIn(zoneIds) });

/** An access key of AWS, with the zones the panel keeps to and the policy that lets it do no more. */
export function AccountDialog({ account, onClose, onSaved }: AccountDialogProps) {
  const { t } = useTranslation(["dns", "common"]);
  const form = useForm<Values>({
    t,
    initialValues: {
      name: account?.name ?? "",
      accessKeyId: account?.accessKeyId ?? "",
      secretAccessKey: "",
      zoneIds: account?.zoneIds.join("\n") ?? "",
    },
    validate: (values) =>
      schemaErrors(account === null ? createDnsAccountRequest : updateDnsAccountRequest, bodyOf(values), {
        name: t("errors.accountName"),
        accessKeyId: t("errors.accessKeyId"),
        secretAccessKey: t("errors.secretAccessKey"),
        zoneIds: t("errors.zoneIds"),
      }),
    onSubmit: async (values) => {
      const body = bodyOf(values);
      await (account === null ? dnsApi.createAccount(body) : dnsApi.updateAccount(account.id, body));
      await onSaved();
      toast.success(t(account === null ? "account.connected" : "account.saved"));
      onClose();
    },
  });
  // Typed so far, whether or not all of it is right: the policy is written along with it.
  const policy = JSON.stringify(
    route53Policy(idsIn(form.values.zoneIds).map((id) => id.toUpperCase().replace(/^\/?HOSTEDZONE\//, ""))),
    null,
    2,
  );

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !form.pending && onClose()}
      size="md"
      title={t(account === null ? "account.createTitle" : "account.editTitle")}
      description={t("account.description")}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={form.pending}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t(account === null ? "account.connect" : "account.save")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        <Field label={t("fields.name")} hint={t("fields.nameHint")} error={form.errors.name}>
          <Input {...form.field("name")} autoFocus autoComplete="off" placeholder="Route 53" />
        </Field>
        <Field
          label={t("fields.zoneIds")}
          hint={t("fields.zoneIdsHint")}
          error={form.errors.zoneIds}
          optional
        >
          <Textarea
            {...form.field("zoneIds")}
            mono
            rows={2}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="Z0123456789ABCDEFGHIJ"
          />
        </Field>
        <div className="grid gap-1.5">
          <div className="flex items-center justify-between gap-3">
            <p className="text-sm font-medium">{t("policy.title")}</p>
            <CopyButton value={policy} label={t("policy.copy")} />
          </div>
          <pre className="m-0 max-h-44 overflow-auto rounded-sm border bg-raised p-3 font-mono text-xs">
            {policy}
          </pre>
          <p className="text-xs text-muted">{t("policy.hint")}</p>
        </div>
        <Field
          label={t("fields.accessKeyId")}
          hint={t("fields.accessKeyIdHint")}
          error={form.errors.accessKeyId}
        >
          <Input
            {...form.field("accessKeyId")}
            mono
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
          />
        </Field>
        <Field
          label={t("fields.secretAccessKey")}
          hint={t(account === null ? "fields.secretAccessKeyHint" : "fields.keepSecret")}
          error={form.errors.secretAccessKey}
          optional={account !== null}
        >
          <PasswordInput {...form.field("secretAccessKey")} autoComplete="new-password" />
        </Field>
      </div>
    </Dialog>
  );
}
