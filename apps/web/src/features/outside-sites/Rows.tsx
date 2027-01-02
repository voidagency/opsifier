import { Plus, X } from "lucide-react";
import { type ComponentProps, type ReactNode, useId } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn";
import { Button, Input, Textarea } from "../../ui";
import type { DraftProblems } from "./form";

/** What a control of a row carries: its name, which says which row it is in, and what is wrong with it. */
interface Control {
  "aria-label": string;
  "aria-invalid"?: true;
  "aria-describedby"?: string;
}

interface CellProps {
  label: string;
  row: string;
  /** Where the rows line up, only the first one has the names of its cells over them. */
  named: boolean;
  problem: string | undefined;
}

/** One control of a row, under its name. */
export function Cell({
  label,
  row,
  named,
  problem,
  className,
  children,
}: CellProps & { className?: string; children: (control: Control) => ReactNode }) {
  const id = useId();
  const isWrong = problem !== undefined;
  return (
    <div
      className={cn("grid min-w-0 scroll-my-4 grid-cols-[minmax(0,1fr)] content-start gap-1", className)}
      data-invalid={isWrong || undefined}
    >
      <span aria-hidden="true" className={cn("text-xs text-muted", !named && "@4xl:hidden")}>
        {label}
      </span>
      {children({
        "aria-label": `${label}, ${row}`,
        ...(isWrong && { "aria-invalid": true, "aria-describedby": id }),
      })}
      {isWrong && (
        <p id={id} className="text-xs text-bad">
          {problem}
        </p>
      )}
    </div>
  );
}

/** Keeps the place of a cell that a row goes without. The first row names it for those under it that have one. */
export function NoCell({ label, named, isUsed }: Pick<CellProps, "label" | "named"> & { isUsed: boolean }) {
  return (
    <span aria-hidden="true" className="text-xs text-muted @max-4xl:order-last">
      {named && isUsed && <span className="@max-4xl:hidden">{label}</span>}
    </span>
  );
}

/** For what a machine reads: nothing corrects it while it is typed. */
const asTyped = { mono: true, autoComplete: "off", autoCapitalize: "none", spellCheck: false } as const;

export function MachineInput({
  onType,
  ...props
}: Omit<ComponentProps<typeof Input>, "onChange"> & { onType: (value: string) => void }) {
  return <Input {...asTyped} {...props} onChange={(event) => onType(event.currentTarget.value)} />;
}

/** One thing on each line, as tall as what is in it. */
export function Lines({
  value,
  onType,
  least = 1,
  ...props
}: Omit<ComponentProps<typeof Textarea>, "onChange" | "rows" | "value"> & {
  value: string;
  onType: (value: string) => void;
  /** How many lines it has when there is little in it. */
  least?: number;
}) {
  const rows = Math.min(12, Math.max(least, value.split("\n").length));
  return (
    <Textarea
      {...asTyped}
      {...props}
      value={value}
      rows={rows}
      className="min-h-9"
      onChange={(event) => onType(event.currentTarget.value)}
    />
  );
}

export interface RowTools<R> {
  row: R;
  change: (changes: Partial<R>) => void;
  /** What a cell needs to know of its row, by the field of it that it holds. */
  cell: (field: keyof R & string) => CellProps;
  /** Takes the row away. */
  remove: ReactNode;
}

/** A block of things that are expected one by one: a row for each, and a button for another. */
export function Rows<R extends { key: string }>({
  ns = "outside-sites",
  block,
  rows,
  problems,
  lined = true,
  make,
  onChange,
  render,
  children,
}: {
  /** Whose words name the block, its rows and their cells. */
  ns?: "outside-sites" | "outside-handovers";
  block: string;
  rows: readonly R[];
  problems: DraftProblems;
  /** Whether a row takes a single line on a wide screen. */
  lined?: boolean;
  make: () => R;
  onChange: (rows: R[]) => void;
  render: (tools: RowTools<R>) => ReactNode;
  /** Other ways to add rows. */
  children?: ReactNode;
}) {
  const { t } = useTranslation([ns, "outside-sites"]);
  const titleId = useId();
  return (
    <section className="grid grid-cols-1 gap-3" aria-labelledby={titleId}>
      <div>
        <h3 id={titleId} className="text-sm font-medium">
          {t(`blocks.${block}.title`)}
        </h3>
        <p className="mt-0.5 max-w-[75ch] text-xs text-muted">{t(`blocks.${block}.hint`)}</p>
      </div>
      {rows.length > 0 && (
        <ol className="@container border-y">
          {rows.map((row, index) => {
            const number = index + 1;
            const named = !lined || index === 0;
            return (
              <li key={row.key} className={cn("border-b py-3 last:border-b-0", lined && "@4xl:py-2")}>
                {render({
                  row,
                  change: (changes) =>
                    onChange(rows.map((one) => (one.key === row.key ? { ...one, ...changes } : one))),
                  cell: (field) => ({
                    label: t(`blocks.${block}.${field as string}`),
                    row: t(`blocks.${block}.row`, { number }),
                    named,
                    problem: problems[`${block}.${row.key}.${field}`],
                  }),
                  remove: (
                    <Button
                      size="icon"
                      variant="ghost"
                      // Level with the controls, which have their names over them.
                      className={cn("mt-5.5", !named && "@4xl:mt-0.5")}
                      aria-label={t(`blocks.${block}.remove`, { number })}
                      tooltip={t("outside-sites:form.removeRow")}
                      onClick={() => onChange(rows.filter(({ key }) => key !== row.key))}
                    >
                      <X aria-hidden="true" className="size-4" />
                    </Button>
                  ),
                })}
              </li>
            );
          })}
        </ol>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          icon={<Plus aria-hidden="true" className="size-3.5" />}
          onClick={() => onChange([...rows, make()])}
        >
          {t(`blocks.${block}.add`)}
        </Button>
        {children}
      </div>
    </section>
  );
}
