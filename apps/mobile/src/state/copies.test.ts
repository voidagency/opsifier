import { beforeEach, describe, expect, it, vi } from "vitest";

const phone = vi.hoisted(() => ({ files: new Set<string>(), locked: false, cache: "" }));

vi.mock("expo-file-system", () => {
  class Entry {
    readonly uri: string;
    constructor(...parts: (string | { uri: string })[]) {
      this.uri = parts.map((part) => (typeof part === "string" ? part : part.uri)).join("/");
    }
    get name(): string {
      return this.uri.split("/").at(-1) ?? "";
    }
    private held(): string[] {
      return [...phone.files].filter((file) => file === this.uri || file.startsWith(`${this.uri}/`));
    }
    get exists(): boolean {
      return this.held().length > 0;
    }
    delete(): void {
      if (phone.locked) {
        throw new Error("The file is in use.");
      }
      for (const file of this.held()) {
        phone.files.delete(file);
      }
    }
  }
  class File extends Entry {}
  class Directory extends Entry {
    list(): Entry[] {
      const inside = [...phone.files]
        .filter((file) => file.startsWith(`${this.uri}/`))
        .map((file) => file.slice(this.uri.length + 1).split("/"));
      if (inside.length === 0) {
        throw new Error("There is no such folder.");
      }
      const names = new Map(inside.map(([name = "", ...rest]) => [name, rest.length > 0]));
      return [...names].map(([name, folder]) =>
        folder ? new Directory(this.uri, name) : new File(this.uri, name),
      );
    }
  }
  return {
    File,
    Directory,
    Paths: {
      get cache() {
        return { uri: phone.cache };
      },
    },
  };
});

const HOME = "file:///var/mobile/Containers/Data/Application/A1";
const IOS = `${HOME}/Library/Caches`;
const ANDROID = "file:///data/user/0/com.example.app/cache";

const { forgetAllCopies, forgetCopies, forgetReceivedFiles } = await import("./copies");

describe("the copies of what was joined to a message", () => {
  beforeEach(() => {
    phone.files.clear();
    phone.locked = false;
    phone.cache = IOS;
  });

  it("go once read, on both systems, and leave the others", () => {
    const [picture, sheet, other] = [
      `${IOS}/ImagePicker/1.jpg`,
      `${ANDROID}/DocumentPicker/2.pdf`,
      `${IOS}/ImagePicker/3.jpg`,
    ];
    for (const file of [picture, sheet, other]) {
      phone.files.add(file);
    }
    forgetCopies([picture, sheet]);
    expect([...phone.files]).toEqual([other]);
  });

  it("are never the person's own files", () => {
    const own = "file:///storage/emulated/0/Documents/contract.pdf";
    phone.files.add(own);
    forgetCopies([own]);
    expect([...phone.files]).toEqual([own]);
  });

  it("say nothing when they are already gone, or cannot be removed", () => {
    const held = `${IOS}/ImagePicker/1.jpg`;
    phone.files.add(held);
    phone.locked = true;
    expect(() => forgetCopies([`${IOS}/ImagePicker/gone.jpg`, held])).not.toThrow();
    expect(() => forgetAllCopies()).not.toThrow();
  });

  it("that a closed app left behind go when it starts, and nothing else of its cache", () => {
    const kept = `${IOS}/com.example.app/fonts.db`;
    for (const file of [
      kept,
      `${IOS}/ImagePicker/1.jpg`,
      `${IOS}/DocumentPicker/2/plan.pdf`,
      `${IOS}/ImageManipulator/3.jpg`,
    ]) {
      phone.files.add(file);
    }
    forgetAllCopies();
    expect([...phone.files]).toEqual([kept]);
  });

  it("that iOS makes on the way go with them, and nothing else of its temporary folder", () => {
    const [chosen, form, other] = [
      `${IOS}/DocumentPicker/2/plan.pdf`,
      `${HOME}/tmp/WKFileUploadPanel-0jtC/photo.jpeg`,
      `${HOME}/tmp/com.apple.WebKit.GPU/1`,
    ];
    for (const file of [chosen, form, other, `${HOME}/tmp/com.example.app-Inbox/plan.pdf`]) {
      phone.files.add(file);
    }
    // A file has just been chosen: the page that is open may still send its own.
    forgetReceivedFiles();
    expect([...phone.files]).toEqual([chosen, form, other]);
    forgetAllCopies();
    expect([...phone.files]).toEqual([other]);
  });

  it("are looked for in no other folder on Android, which makes none", () => {
    phone.cache = ANDROID;
    const file = "file:///data/user/0/com.example.app/tmp/com.example.app-Inbox/plan.pdf";
    phone.files.add(file);
    forgetReceivedFiles();
    forgetAllCopies();
    expect([...phone.files]).toEqual([file]);
  });
});
