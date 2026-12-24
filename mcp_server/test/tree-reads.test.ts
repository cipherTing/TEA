import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { RunDir } from "../src/run-dir.js";
import { SessionTreeReads, type TreeWait } from "../src/session/tree-reads.js";

function nextWait(deadlineMs: number): TreeWait {
  return { method: "waitFor", id: 1, deadlineMs, polls: 0, abort: vi.fn(), finish: vi.fn(), poll: vi.fn() };
}

afterEach(() => {
  vi.useRealTimers();
});

it("paces actual starts for six polls, enforces the deadline and consumes one fast window", async () => {
  vi.useFakeTimers({ now: 1000 });
  const reads = new SessionTreeReads();
  const wait = nextWait(2_000);
  const starts: number[] = [];
  for (let i = 0; i < 6; i++) {
    const reading = reads.beforeRead(500, undefined, wait);
    await vi.advanceTimersByTimeAsync(i === 0 ? 0 : 100);
    expect(await reading).toBe(i === 0 ? 0 : 100);
    starts.push(Date.now());
    await reads.attempt(async () => undefined, wait);
  }
  expect(starts).toEqual([1000, 1100, 1200, 1300, 1400, 1500]);
  expect(await reads.beforeRead(500, undefined, wait)).toBeNull();
  expect(await reads.beforeRead(500, undefined, nextWait(2_000))).toBeNull();
  expect(wait.polls).toBe(6);
  expect(Date.now()).toBe(1500);
  expect(vi.getTimerCount()).toBe(0);
  const regular = reads.beforeRead(500, undefined, nextWait(2_001));
  await vi.advanceTimersByTimeAsync(500);
  expect(await regular).toBe(500);
  await reads.attempt(async () => undefined, nextWait(2_001));
  reads.actionSucceeded();
  reads.actionSucceeded();
  const fast = reads.beforeRead(500, undefined, nextWait(2_101));
  await vi.advanceTimersByTimeAsync(100);
  expect(await fast).toBe(100);
  await reads.attempt(async () => undefined, nextWait(2_101));
  expect(await reads.beforeRead(500, undefined, nextWait(2_600))).toBeNull();
});

it("does not catch up after slow reads or start a fast read at 600 ms", async () => {
  vi.useFakeTimers({ now: 1000 });
  const reads = new SessionTreeReads();
  const wait = nextWait(2_100);
  expect(await reads.beforeRead(500, undefined, wait)).toBe(0);
  await reads.attempt(async () => vi.advanceTimersByTimeAsync(501), wait);
  expect(await reads.beforeRead(500, undefined, wait)).toBe(0);
  await reads.attempt(async () => undefined, wait);
  const regular = reads.beforeRead(500, undefined, wait);
  await vi.advanceTimersByTimeAsync(500);
  expect(await regular).toBe(500);
  await reads.attempt(async () => undefined, wait);
  expect(wait.polls).toBe(3);
});

it("records the finish of a failed or late actual attempt, but no fictitious skipped read", async () => {
  vi.useFakeTimers({ now: 1000 });
  const reads = new SessionTreeReads();
  const wait = nextWait(1100);
  expect(await reads.beforeRead(500, undefined, wait)).toBe(0);
  await expect(
    reads.attempt(async () => {
      await vi.advanceTimersByTimeAsync(150);
      throw Error("late");
    }, wait),
  ).rejects.toThrow("late");
  expect(wait.polls).toBe(1);
  expect(reads.lastFinishedAtMs).toBe(1150);
  const skipped = nextWait(1650);
  expect(await reads.beforeRead(500, undefined, skipped)).toBeNull();
  expect(skipped.polls).toBe(0);
  expect(reads.lastFinishedAtMs).toBe(1150);
  const regular = reads.beforeRead(500);
  await vi.advanceTimersByTimeAsync(500);
  expect(await regular).toBe(500);
});

it("assigns a new sequential file to every save, including identical pending and flushed trees", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tea-tree-order-"));
  const run = RunDir.create(dir);
  try {
    const trees = ["树\n", "树\n", "树\r\n", "树\n"];
    const files = trees.map((tree) => run.saveTree(tree));
    await run.flush();
    files.push(run.saveTree("树\n"));
    await run.flush();
    expect(files.map((file) => file.runRelPath)).toEqual([
      "trees/0001-uitree.txt",
      "trees/0002-uitree.txt",
      "trees/0003-uitree.txt",
      "trees/0004-uitree.txt",
      "trees/0005-uitree.txt",
    ]);
    expect(files.map((file) => fs.readFileSync(file.absPath, "utf8"))).toEqual([...trees, "树\n"]);
  } finally {
    await run.waitForWrites();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("reports earlier write failures while saving subsequent identical trees independently", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tea-tree-error-"));
  const run = RunDir.create(dir);
  try {
    fs.rmdirSync(run.treesPath());
    const failed = run.saveTree("A");
    await run.waitForWrites();
    fs.mkdirSync(run.treesPath());
    const retry = run.saveTree("A");
    await expect(run.flush()).rejects.toMatchObject({ code: "ENOENT" });
    expect(retry.runRelPath).not.toBe(failed.runRelPath);
    expect(fs.readFileSync(retry.absPath, "utf8")).toBe("A");
    fs.unlinkSync(retry.absPath);
    const next = run.saveTree("A");
    await run.flush();
    expect(next.runRelPath).not.toBe(retry.runRelPath);
    expect(fs.readFileSync(next.absPath, "utf8")).toBe("A");
  } finally {
    await run.waitForWrites();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
