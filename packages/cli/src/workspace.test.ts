import { describe, expect, it } from "vitest";
import { workspaceFolderFrom, workspacePath } from "./workspace";

describe("a folder in the workspace", () => {
  it.each([
    [".", "."],
    ["./", "."],
    ["/workspace", "."],
    ["/workspace/", "."],
    ["web", "web"],
    ["web/", "web"],
    ["./web", "web"],
    [" web ", "web"],
    ["/workspace/web/themes/", "web/themes"],
  ])("is understood as the box writes it, as the shell does, and as it is: %s", (typed, folder) => {
    expect(workspaceFolderFrom(typed)).toBe(folder);
  });

  it.each(["", "/", "/var/www", "../web", "/workspaces/web"])(
    "is left for the panel to refuse when it is not in there: %s",
    (typed) => {
      expect(workspaceFolderFrom(typed)).toBe(typed);
    },
  );

  it("is shown with its whole path", () => {
    expect(workspacePath(".")).toBe("/workspace");
    expect(workspacePath("web")).toBe("/workspace/web");
  });
});
