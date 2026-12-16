import { describe, expect, it } from "vitest";
import { asksForPatches, skippedPatches } from "./composer-patches";

const extra = (content: unknown) => JSON.stringify({ name: "acme/site", extra: content });

describe("whether a project has patches of its own", () => {
  it.each([
    [{ patches: { "acme/kit": { "Let it loop": "patches/loop.patch" } } }, true],
    [{ "patches-file": "composer.patches.json" }, true],
    [{ "patches-ignore": { "acme/kit": { "acme/other": { Loud: "loud.patch" } } } }, true],
    [{ "enable-patching": true }, true],
    [{ "enable-patching": false }, false],
    // PHP writes an empty map as an empty list.
    [{ patches: [] }, false],
    [{ patches: {} }, false],
    [{ "installer-paths": {} }, false],
  ])("is read from what it asks of the plugin: %j", (content, expected) => {
    expect(asksForPatches(extra(content))).toBe(expected);
  });

  it("is a no for a file that says nothing of it, or nothing at all", () => {
    expect(asksForPatches('{"name":"acme/site"}')).toBe(false);
    expect(asksForPatches("{ not json")).toBe(false);
  });
});

// What cweagans/composer-patches 1.7.3 printed with Composer 2.11.
describe("the patches Composer went on without", () => {
  const linesOf = (text: string) => text.split("\n");

  it("are told from those it applied to the same package", () => {
    const skipped = skippedPatches(
      linesOf(`Package operations: 1 install, 0 updates, 0 removals
Gathering patches for root package.
Gathering patches for dependencies. This might take a minute.
  - Installing acme/kit (1.0.0): Extracting archive
  - Applying patches for acme/kit
    patches/loop.patch (Let it loop)
    patches/gone.patch (Issue (3422323): name it)
   Could not apply patch! Skipping. The error was: Cannot apply patch patches/gone.patch

Generating autoload files`),
    );
    expect([...skipped]).toEqual([["patches/gone.patch", null]]);
  });

  it("say why they were not even tried, and by which address", () => {
    const skipped = skippedPatches(
      linesOf(`  - Applying patches for acme/kit
    http://127.0.0.1:9/loop.patch (Let it loop)
Warning: Accessing 127.0.0.1 over http which is an insecure protocol.
   Could not apply patch! Skipping. The error was: The "http://127.0.0.1:9/loop.patch" file could not be downloaded: Failed to open stream: Connection refused
    https://example.com/12.diff (Issue #12)
   Could not apply patch! Skipping. The error was: The "https://example.com/12.diff" file could not be downloaded (HTTP/1.1 404 Not Found)
`),
    );
    expect([...skipped]).toEqual([
      [
        "http://127.0.0.1:9/loop.patch",
        'The "http://127.0.0.1:9/loop.patch" file could not be downloaded: Failed to open stream: Connection refused',
      ],
      [
        "https://example.com/12.diff",
        'The "https://example.com/12.diff" file could not be downloaded (HTTP/1.1 404 Not Found)',
      ],
    ]);
  });

  it("are none when all were applied", () => {
    expect(
      skippedPatches(linesOf("  - Applying patches for acme/kit\n    patches/loop.patch (Let it loop)\n")),
    ).toEqual(new Map());
  });
});
