import { describe, expect, it } from "vitest";
import type { AppDeps } from "../../core/context";
import type { TaskInfo } from "../../core/docker";
import { answeredSince } from "./standing";

const TARGET = { projectName: "shop", serviceName: "mail" };
const at = (minute: number) => new Date(Date.UTC(2026, 11, 31, 8, minute)).toISOString();

const task = (id: string, state: TaskInfo["state"], minute: number): TaskInfo =>
  ({ id, state, serviceName: "shop_mail", createdAt: at(0), updatedAt: at(minute) }) as TaskInfo;

/** What is written down once a mailbox that answered to `smtp.example.com` since 08:05 was replaced. */
const after = (tasks: TaskInfo[], Order = "start-first") => {
  const docker = {
    listTasks: async () => tasks,
    inspectService: async () => ({ spec: { UpdateConfig: { Order } } }),
  } as unknown as AppDeps["docker"];
  const outgoing = {
    names: new Map([["smtp.example.com", Date.parse(at(5))]]),
    running: new Set(["first"]),
    past: new Set(["old"]),
  };
  return answeredSince({ docker }, TARGET, outgoing, ["smtp.example.com", "relay.example.com"]);
};

describe("a mailbox that takes the place of another", () => {
  it("answers since the one before did, and to a new name since it runs", async () => {
    const since = { "smtp.example.com": at(5), "relay.example.com": at(20) };
    const ended = [task("old", "failed", 2), task("first", "shutdown", 21)];
    expect(await after([...ended, task("second", "running", 20)])).toEqual({ task: "second", since });
    // Docker forgets the tasks that ended after a while.
    expect(await after([task("second", "running", 20)])).toEqual({ task: "second", since });
  });

  it("begins again when none ran for a moment: the names led to the real servers", async () => {
    const since = { "smtp.example.com": at(20), "relay.example.com": at(20) };
    const second = task("second", "running", 20);
    expect(await after([second], "stop-first")).toEqual({ task: "second", since });
    expect(await after([task("first", "failed", 19), second])).toEqual({ task: "second", since });
    expect(await after([task("first", "shutdown", 21), task("tried", "failed", 18), second])).toEqual({
      task: "second",
      since,
    });
  });

  it("says nothing of one that does not run", async () => {
    expect(await after([task("first", "running", 5), task("second", "preparing", 20)])).toBeUndefined();
  });
});
