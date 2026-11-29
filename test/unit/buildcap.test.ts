import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { autoBuildCapacity, buildCapacity, detectMachine, withBuildShape } from "../../src/core/buildcap.js";
import { LockEngine } from "../../src/core/lock.js";
import { FakeClock } from "../../src/util/time.js";
import { FakeLiveness, ident, tempStateDir } from "../helpers.js";

const GIB = 1024 ** 3;
const m = (cores: number, gib: number) => ({ cores, memBytes: gib * GIB });

describe("autoBuildCapacity", () => {
  it.each([
    [8, 8, 1], // small laptop
    [10, 16, 1],
    [12, 36, 1],
    [16, 32, 2],
    [16, 64, 2],
    [24, 128, 3],
    [32, 128, 4],
  ])("%i cores / %i GB → %i", (cores, gib, want) => {
    expect(autoBuildCapacity(m(cores, gib))).toBe(want);
  });

  it("is limited by whichever of CPU and RAM is scarcer", () => {
    expect(autoBuildCapacity(m(32, 16))).toBe(1); // lots of cores, little RAM
    expect(autoBuildCapacity(m(8, 256))).toBe(1); // lots of RAM, few cores
  });

  it("never goes below 1 or above 4", () => {
    expect(autoBuildCapacity(m(1, 1))).toBe(1);
    expect(autoBuildCapacity(m(128, 1024))).toBe(4);
  });

  it("detects a sane spec for this machine", () => {
    const spec = detectMachine();
    expect(spec.cores).toBeGreaterThanOrEqual(1);
    expect(spec.memBytes).toBeGreaterThan(0);
    const cap = autoBuildCapacity();
    expect(cap).toBeGreaterThanOrEqual(1);
    expect(cap).toBeLessThanOrEqual(4);
  });
});

describe("buildCapacity", () => {
  it("uses MIC_LOCK_BUILD_CAPACITY when it is a positive integer", () => {
    expect(buildCapacity({ MIC_LOCK_BUILD_CAPACITY: "3" }, m(8, 8))).toBe(3);
    expect(buildCapacity({ MIC_LOCK_BUILD_CAPACITY: " 6 " }, m(8, 8))).toBe(6); // beyond the auto cap is allowed
  });
  it("falls back to detection for missing or invalid values", () => {
    for (const v of [undefined, "", "0", "-1", "two", "1.5"]) {
      expect(buildCapacity(v === undefined ? {} : { MIC_LOCK_BUILD_CAPACITY: v }, m(16, 64))).toBe(2);
    }
  });
});

describe("withBuildShape", () => {
  const big = m(16, 64);
  it("sizes the build resource when no shape was given", () => {
    expect(withBuildShape("gradle", "gradle", { wait: true }, {}, big)).toEqual({ wait: true, capacity: 2 });
  });
  it("leaves other resources alone", () => {
    expect(withBuildShape("emulator-5554", "gradle", { wait: true }, {}, big)).toEqual({ wait: true });
  });
  it("keeps an explicit shape", () => {
    expect(withBuildShape("gradle", "gradle", { capacity: 1 }, {}, big)).toEqual({ capacity: 1 });
    expect(withBuildShape("gradle", "gradle", { kind: "mutex" }, {}, big)).toEqual({ kind: "mutex" });
  });
  it("follows a renamed build resource", () => {
    expect(withBuildShape("android-build", "android-build", {}, {}, big)).toEqual({ capacity: 2 });
    expect(withBuildShape("gradle", "android-build", {}, {}, big)).toEqual({});
  });
});

describe("build lock created with a machine-sized capacity (engine integration)", () => {
  let dir: string;
  let cleanup: () => void;
  let liveness: FakeLiveness;
  let engine: LockEngine;

  beforeEach(() => {
    ({ dir, cleanup } = tempStateDir());
    liveness = new FakeLiveness();
    engine = new LockEngine({ stateDir: dir, clock: new FakeClock(1_000), liveness });
  });
  afterEach(() => cleanup());

  async function tryGrant(worktree: string, capacity?: number) {
    const opts = withBuildShape("gradle", "gradle", capacity !== undefined ? { capacity } : {}, {}, m(16, 64));
    const w = await engine.enter("gradle", { identity: ident(liveness, { worktree }), ...opts });
    return engine.poll(w);
  }

  it("lets two builds run at once on a 2-slot machine, and queues the third", async () => {
    expect(await tryGrant("/wt/a")).toBeTruthy();
    expect(await tryGrant("/wt/b")).toBeTruthy();
    expect(await tryGrant("/wt/c")).toBeFalsy();
    const s = engine.getStatus("gradle")!;
    expect(s.kind).toBe("semaphore");
    expect(s.capacity).toBe(2);
  });

  it("keeps the shape of a build lock that already exists", async () => {
    // Created earlier as a 1-slot mutex (e.g. `config register gradle --kind mutex`).
    expect(await tryGrant("/wt/a", 1)).toBeTruthy();
    expect(await tryGrant("/wt/b")).toBeFalsy();
    expect(engine.getStatus("gradle")!.capacity).toBe(1);
  });
});
