// @vitest-environment jsdom
import "../testing/browser-stubs";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { TFunction } from "i18next";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import { ApiError } from "../lib/api";
import { useForm } from "../lib/forms";
import { Dialog } from "./Dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./DropdownMenu";
import { Field } from "./Field";
import { FormBanner } from "./FormBanner";
import { Input } from "./Input";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function FromButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        open
      </button>
      <button type="button">other</button>
      <Dialog open={open} onOpenChange={setOpen} title="Edit" footer={<span>footer</span>}>
        <input aria-label="field" />
      </Dialog>
    </>
  );
}

function FromMenu() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger>menu</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem onSelect={() => setOpen(true)}>edit</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={open} onOpenChange={setOpen} title="Edit">
        <input aria-label="field" />
      </Dialog>
    </>
  );
}

/** A form whose button is far below its first field. */
function WithForm({ onSubmit }: { onSubmit: () => Promise<void> }) {
  const form = useForm({
    t: ((key: string) => key) as unknown as TFunction,
    initialValues: { name: "", confirm: "" },
    validate: ({ name, confirm }) => ({
      name: name === "" ? "Give it a name" : undefined,
      confirm: confirm === "" ? "Type it again" : undefined,
    }),
    onSubmit,
  });
  return (
    <Dialog open onOpenChange={() => {}} title="Edit" onSubmit={form.handleSubmit}>
      {form.banner && <FormBanner>{form.banner}</FormBanner>}
      <Field label="Name" hint="Any" error={form.errors.name}>
        <Input {...form.field("name")} />
      </Field>
      <Field label="Confirm" hint="The same" error={form.errors.confirm}>
        <Input {...form.field("confirm")} />
      </Field>
      <button type="submit">Save</button>
    </Dialog>
  );
}

describe("every dialog", () => {
  it("has a name, takes focus, and offers a close control", async () => {
    render(<FromButton />);
    const opener = screen.getByRole("button", { name: "open" });
    opener.focus();
    fireEvent.click(opener);

    const dialog = await screen.findByRole("dialog", { name: "Edit" });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    expect(within(dialog).getByRole("button", { name: "Close" })).toBeTruthy();
  });

  it("gives focus back to the button that opened it, by Escape or its close control", async () => {
    render(<FromButton />);
    const opener = screen.getByRole("button", { name: "open" });

    opener.focus();
    fireEvent.click(opener);
    fireEvent.keyDown(await screen.findByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(opener);

    opener.focus();
    fireEvent.click(opener);
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(opener);
  });

  it("gives focus back to the menu's button when a menu item opened it", async () => {
    render(<FromMenu />);
    const trigger = screen.getByRole("button", { name: "menu" });
    act(() => trigger.focus());
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    act(() => screen.getByRole("menuitem", { name: "edit" }).focus());

    fireEvent.click(screen.getByRole("menuitem", { name: "edit" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit" });
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("brings what stopped its form into view, which may be far above the button", async () => {
    const shown: string[] = [];
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
      shown.push(this.textContent);
    });
    const onSubmit = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("The server said no"))
      .mockRejectedValueOnce(
        new ApiError(400, "validation_failed", "Not valid", { confirm: "Already used" }),
      );
    render(<WithForm onSubmit={onSubmit} />);
    const save = screen.getByRole("button", { name: "Save" });

    fireEvent.click(save);
    await waitFor(() => expect(shown).toEqual(["NameGive it a name"]));

    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "app" } });
    fireEvent.change(screen.getByLabelText("Confirm"), { target: { value: "app" } });
    fireEvent.click(save);
    await waitFor(() => expect(shown).toHaveLength(2));
    expect(shown[1]).toBe(screen.getByRole("alert").textContent);

    // The banner is there too, but it's the field that says what to correct.
    fireEvent.click(save);
    await waitFor(() => expect(shown).toHaveLength(3));
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(shown[2]).toBe("ConfirmAlready used");
  });
});
