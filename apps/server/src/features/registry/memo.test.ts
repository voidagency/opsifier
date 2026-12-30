import { expect, it, vi } from "vitest";
import { Memo } from "./memo";

it("asks once for as long as an answer is worth something, whoever wants it meanwhile", async () => {
  let now = 0;
  const memo = new Memo<number>(100, () => now);
  const ask = vi.fn(async () => now);

  expect(await Promise.all([memo.get("a", ask), memo.get("a", ask)])).toEqual([0, 0]);
  now = 99;
  expect(await memo.get("a", ask)).toBe(0);
  now = 100;
  expect(await memo.get("a", ask)).toBe(100);
  memo.forget("a");
  now = 101;
  expect(await memo.get("a", ask)).toBe(101);
  expect(await memo.get("b", ask)).toBe(101);
  now = 111;
  expect(await memo.get("a", ask, 11)).toBe(101);
  expect(await memo.get("a", ask, 10)).toBe(111);
  expect(await memo.get("a", ask)).toBe(111);
  expect(ask).toHaveBeenCalledTimes(5);
});

it("keeps no failure", async () => {
  const memo = new Memo<string>(100, () => 0);
  await expect(memo.get("a", () => Promise.reject(new Error("silent")))).rejects.toThrow("silent");
  expect(await memo.get("a", async () => "there")).toBe("there");
});
