import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { eachOf } from "./long-list";

/** What it takes from an answer that arrives in pieces of so many bytes. */
async function taken(answer: string, size = answer.length): Promise<unknown[]> {
  const bytes = Buffer.from(answer);
  const pieces = Array.from({ length: Math.ceil(bytes.length / size) }, (_, index) =>
    bytes.subarray(index * size, (index + 1) * size),
  );
  const items: unknown[] = [];
  await eachOf(Readable.from(pieces, { objectMode: false }), (item) => items.push(item));
  return items;
}

describe("eachOf", () => {
  const list = [
    { Path: "/app/été.txt", Kind: 1 },
    { Path: '/app/a "quoted" {name}', Kind: 0 },
    { Path: '/app/27" wide}', Kind: 1 },
    { Path: "/app/ends with \\", Kind: 1 },
    { Kind: 2, Path: "/app/},{" },
  ];

  it("takes each object of a list, wherever the pieces of the answer are cut", async () => {
    for (const size of [1, 2, 3, 7, 64, 10_000]) {
      expect(await taken(JSON.stringify(list), size), `${size}`).toEqual(list);
    }
    expect(await taken(`${JSON.stringify(list, null, 2)}\n`, 5)).toEqual(list);
  });

  it("takes nothing from a list that has nothing", async () => {
    for (const answer of ["[]", "[]\n", "null", "null\n"]) {
      expect(await taken(answer, 1), answer).toEqual([]);
    }
  });

  it("doesn't take a list that stops for a whole one", async () => {
    const whole = JSON.stringify(list);
    for (const answer of ["", whole.slice(0, -1), whole.slice(0, -5), `${JSON.stringify(list[0])},`]) {
      await expect(taken(answer), answer).rejects.toThrow("Docker stopped before the end of its answer.");
    }
  });
});
