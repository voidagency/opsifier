import { UploadCloud } from "lucide-react";
import { type DragEvent, type ReactNode, useRef, useState } from "react";
import { cn } from "../lib/cn";
import { formatBytes } from "../lib/format";
import { useFieldControl } from "./Field";

export interface FileDropProps {
  /** Names the file field for assistive technology, when no Field around it does. */
  label?: string;
  /** What to do here. */
  prompt: ReactNode;
  /** What can be chosen, and how large. */
  hint?: ReactNode;
  /** The name endings the system's own dialog proposes. Any, when left out. */
  accept?: string;
  disabled?: boolean;
  onChoose: (file: File) => void;
}

/** An area to drop a file on, or to press to choose one. */
export function FileDrop({ label, prompt, hint, accept, disabled = false, onChoose }: FileDropProps) {
  const a11y = useFieldControl({});
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  const choose = (file: File | undefined) => {
    if (file !== undefined && !disabled) {
      onChoose(file);
    }
  };

  const onDrop = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    setDragging(false);
    choose(event.dataTransfer.files[0]);
  };

  return (
    <>
      <button
        type="button"
        disabled={disabled}
        onClick={() => input.current?.click()}
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={cn(
          "grid justify-items-center gap-1 rounded-sm border border-dashed border-off px-4 py-8 text-center hover:bg-wash disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent",
          dragging && !disabled && "border-accent bg-wash",
        )}
      >
        <UploadCloud aria-hidden="true" className="size-5 text-muted" />
        <span className="text-sm font-medium">{prompt}</span>
        {hint && <span className="text-xs text-muted">{hint}</span>}
      </button>
      <input
        {...a11y}
        ref={input}
        type="file"
        accept={accept}
        className="sr-only"
        tabIndex={-1}
        aria-label={label}
        onChange={(event) => {
          choose(event.currentTarget.files?.[0]);
          event.currentTarget.value = "";
        }}
      />
    </>
  );
}

/** One file on a line: its name, and its size. A long name is cut off, and never widens what is around it. */
export function FileLine({ label, name, bytes }: { label?: ReactNode; name: string; bytes: number }) {
  return (
    <p className="flex items-baseline justify-between gap-3 text-sm contain-inline-size">
      {label && <span className="text-muted">{label}</span>}
      <span className="min-w-0 truncate font-mono" title={name}>
        {name}
      </span>
      <span className="shrink-0 font-mono text-xs text-muted">{formatBytes(bytes)}</span>
    </p>
  );
}

const bringIntoView = (element: HTMLElement | null) => element?.scrollIntoView({ block: "nearest" });

/**
 * How much of a file has been sent. `label` says it in words, percentage included. It comes into view
 * when it starts, as the button that sends the file may be at the far end of a long form.
 */
export function UploadProgress({ percent, label }: { percent: number; label: string }) {
  return (
    <div ref={bringIntoView} className="scroll-mt-12 scroll-mb-4">
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="h-1.5 overflow-hidden rounded-sm bg-wash"
      >
        <div
          className="h-full bg-accent transition-[width] duration-150 ease-out"
          style={{ width: `${percent}%` }}
        />
      </div>
      <p className="mt-1 text-xs text-muted">{label}</p>
    </div>
  );
}
