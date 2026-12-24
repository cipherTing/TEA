import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { RunDir } from "../src/run-dir.js";
import { SessionTreeReads, type TreeWait } from "../src/session/tree-reads.js";

function nextWait(deadlineMs: number): TreeWait {
  return { id: 1, deadlineMs, polls: 0, abort: vi.fn(), finish: vi.fn(), poll: vi.fn() };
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

it("orders pending saves by submission, including consecutive equal frames and A-B-A", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tea-pending-tree-"));
  const run = RunDir.create(dir);
  const reads = new SessionTreeReads();
  let unlock = () => {};
  const pending = new Promise<void>((resolve) => {
    unlock = resolve;
  });
  const writer = run as unknown as { enqueueWrite: (fn: () => Promise<void>) => void };
  writer.enqueueWrite(() => pending);
  try {
    const a = reads.save(run, "A", false);
    const same = reads.save(run, "A", true);
    expect(same).toEqual(a);
    unlock();
    await run.waitForWrites();
    const b = reads.save(run, "B", false);
    const last = reads.save(run, "A", true);
    expect(last.runRelPath).not.toBe(a.runRelPath);
    expect(last.runRelPath).not.toBe(b.runRelPath);
    expect(reads.save(run, "A", true)).toEqual(last);
    await run.flush();
    expect(reads.save(run, "A", true)).toEqual(last);
    expect(
      fs
        .readdirSync(run.treesPath())
        .sort()
        .map((f) => fs.readFileSync(path.join(run.treesPath(), f), "utf8")),
    ).toEqual(["A", "B", "A"]);
  } finally {
    unlock();
    await run.waitForWrites();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("preserves a pending duplicate when the original write fails before the duplicate's turn", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tea-tree-pending-failure-"));
  const run = RunDir.create(dir);
  const reads = new SessionTreeReads();
  const writer = run as unknown as { enqueueWrite: (fn: () => Promise<void>) => void };
  try {
    fs.rmdirSync(run.treesPath());
    reads.save(run, "A", false);
    writer.enqueueWrite(async () => {
      fs.mkdirSync(run.treesPath());
    });
    const same = reads.save(run, "A", true);
    await expect(run.flush()).rejects.toMatchObject({ code: "ENOENT" });
    expect(fs.readFileSync(same.absPath, "utf8")).toBe("A");
    expect(reads.save(run, "A", true)).toEqual(same);
    await run.flush();
    expect(fs.readdirSync(run.treesPath())).toHaveLength(1);
  } finally {
    await run.waitForWrites();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("never reuses a failed or removed tree before flush consumes the error", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tea-pending-error-"));
  const run = RunDir.create(dir);
  const reads = new SessionTreeReads();
  try {
    fs.rmdirSync(run.treesPath());
    const failed = reads.save(run, "A", false);
    await run.waitForWrites();
    fs.mkdirSync(run.treesPath());
    const retry = reads.save(run, "A", true);
    expect(retry.runRelPath).not.toBe(failed.runRelPath);
    await run.waitForWrites();
    fs.unlinkSync(retry.absPath);
    const next = reads.save(run, "A", true);
    expect(next.runRelPath).not.toBe(retry.runRelPath);
    await expect(run.flush()).rejects.toMatchObject({ code: "ENOENT" });
    expect(fs.readFileSync(next.absPath, "utf8")).toBe("A");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("reuses only identical last saved bytes and recovers from failed or deleted files", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tea-tree-cache-"));
  try {
    const run = RunDir.create(dir);
    const reads = new SessionTreeReads();
    const one = reads.save(run, "树\n", false);
    await run.flush();
    expect(reads.save(run, "树\n", true)).toEqual(one);
    const two = reads.save(run, "树\r\n", true);
    await run.flush();
    expect(two.runRelPath).not.toBe(one.runRelPath);
    expect(fs.readFileSync(two.absPath, "utf8")).toBe("树\r\n");
    const explicit = reads.save(run, "树\r\n", false);
    await run.flush();
    expect(explicit.runRelPath).not.toBe(two.runRelPath);
    expect(reads.save(run, "树\r\n", true)).toEqual(explicit);
    fs.unlinkSync(explicit.absPath);
    const restored = reads.save(run, "树\r\n", true);
    expect(restored.runRelPath).not.toBe(explicit.runRelPath);
    await run.flush();
    fs.rmSync(run.treesPath(), { recursive: true });
    const failed = reads.save(run, "changed", false);
    await expect(run.flush()).rejects.toMatchObject({ code: "ENOENT" });
    fs.mkdirSync(run.treesPath());
    const retry = reads.save(run, "changed", true);
    await run.flush();
    expect(retry.runRelPath).not.toBe(failed.runRelPath);
    expect(fs.readFileSync(retry.absPath, "utf8")).toBe("changed");
    const nextDir = RunDir.create(dir);
    const fresh = reads.save(nextDir, "changed", true);
    await nextDir.flush();
    expect(fresh.absPath).not.toBe(retry.absPath);
    expect(fs.readFileSync(fresh.absPath, "utf8")).toBe("changed");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
