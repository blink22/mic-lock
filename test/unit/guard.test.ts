import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { evaluateGuard } from "../../src/core/guard.js";
import { buildLockEnabled, buildResourceName, worktreeHasActiveHold } from "../../src/commands/guard.js";
import { LockEngine } from "../../src/core/lock.js";
import { FakeClock } from "../../src/util/time.js";
import { DEFAULT_TUNABLES } from "../../src/core/tunables.js";
import { FakeLiveness, ident, tempStateDir } from "../helpers.js";

const block = (cmd: string) => expect(evaluateGuard("Bash", cmd).block).toBe(true);
const allow = (cmd: string) => expect(evaluateGuard("Bash", cmd).block).toBe(false);

describe("guard: blocks unwrapped device commands", () => {
  it("blocks adb mutations", () => {
    block("adb install app.apk");
    block("adb -s emulator-5554 install -r app.apk");
    block("adb shell am start -n com.x/.Main");
    block("adb push file /sdcard/");
    block("ANDROID_SERIAL=emulator-5554 adb uninstall com.x");
  });
  it("blocks emulator boot", () => {
    block("emulator -avd Pixel_6");
    block("emulator @Pixel_6 -no-window");
  });
  it("blocks simctl mutations", () => {
    block("xcrun simctl boot ABC-123");
    block("xcrun simctl install booted app.app");
  });
  it("blocks devicectl actions on a physical iPhone", () => {
    block("xcrun devicectl device install app --device 00008101-000A1B2C3D4E001E App.app");
    block("xcrun devicectl device process launch --device 00008101-000A1B2C3D4E001E com.x.app");
    block("xcrun devicectl device copy from --device ABC --domain-type appDataContainer --source x --destination y");
    block("xcrun devicectl manage pair --device ABC");
    block("devicectl device reboot --device ABC");
    block("xcodebuild test -destination 'platform=iOS,id=00008101-000A1B2C3D4E001E'");
  });
  it("blocks mobile build/run tools", () => {
    block("flutter run");
    block("npx react-native run-android");
    block("react-native run-ios");
    block("expo run:android");
    block("./gradlew connectedAndroidTest");
    block("./gradlew installDebug");
    block("xcodebuild test -destination 'id=ABC'");
    block("maestro test flow.yaml");
  });
  it("blocks when mic-lock/mlk is a bare substring, not a real invocation (#3)", () => {
    block("adb -s emulator-5554 install mlk.apk");
    block("adb install mlk.apk");
    block("adb -s emulator-5554 install /artifacts/mic-lock-build/app.apk");
    block("adb install app.apk # mlk");
    block("adb install app.apk # mic-lock");
    block("cd mlk && adb install app.apk");
  });
});

describe("guard: allows safe / coordinated commands", () => {
  it("allows anything wrapped in mic-lock", () => {
    allow("mic-lock with emulator-5554 -- adb install app.apk");
    allow("mlk with pixel7 -- flutter run");
  });
  it("allows real mic-lock/mlk invocations in various command shapes", () => {
    allow('mlk acquire emulator-5554 --owner "task" --wait');
    allow('mic-lock acquire emulator-5554 --owner "x"');
    allow("mlk release emulator-5554");
    allow("FOO=bar mlk with emulator-5554 -- adb install app.apk");
    allow("./node_modules/.bin/mic-lock with emulator-5554 -- adb install app.apk");
    allow("adb devices && mlk with emulator-5554 -- adb install app.apk");
    allow("(mlk with emulator-5554 -- adb install app.apk)");
  });
  it("allows read-only device queries", () => {
    allow("adb devices");
    allow("adb -s emulator-5554 logcat");
    allow("xcrun simctl list");
    allow("emulator -list-avds");
    allow("xcrun devicectl list devices");
    allow("xcrun devicectl list devices --json-output /tmp/d.json");
    allow("xcrun devicectl device info apps --device ABC");
    allow("xcrun devicectl --version");
  });
  it("allows devicectl only as text, not the command", () => {
    allow("cat src/devices/devicectl.ts");
    allow("grep -rn devicectl src");
  });
  it("allows non-device commands", () => {
    allow("echo hello");
    allow("npm run build");
    allow("git commit -m x");
    allow("cat adbkey.pub"); // 'adb' only as a substring, not the command
  });
  it("ignores non-Bash tools", () => {
    expect(evaluateGuard("Read", "adb install app.apk").block).toBe(false);
    expect(evaluateGuard("Bash", "").block).toBe(false);
  });
});

describe("guard: lock-aware session (deps.hasActiveHold)", () => {
  it("allows a device command when the worktree already holds a lock", () => {
    const held = { hasActiveHold: () => true };
    expect(evaluateGuard("Bash", "adb -s emulator-5554 install app.apk", held).block).toBe(false);
    expect(evaluateGuard("Bash", "./gradlew connectedAndroidTest", held).block).toBe(false);
    expect(evaluateGuard("Bash", "xcrun simctl boot ABC-123", held).block).toBe(false);
    expect(evaluateGuard("Bash", "xcrun devicectl device install app --device ABC App.app", held).block).toBe(false);
  });

  it("still blocks a device command when no lock is held", () => {
    const free = { hasActiveHold: () => false };
    expect(evaluateGuard("Bash", "adb -s emulator-5554 install app.apk", free).block).toBe(true);
    expect(evaluateGuard("Bash", "./gradlew connectedAndroidTest", free).block).toBe(true);
  });

  it("never consults the hold check for allowed commands (wrapped / read-only / non-device)", () => {
    let called = false;
    const deps = {
      hasActiveHold: () => {
        called = true;
        return true;
      },
    };
    evaluateGuard("Bash", "mic-lock with emulator-5554 -- adb install app.apk", deps);
    evaluateGuard("Bash", "adb devices", deps);
    evaluateGuard("Bash", "npm run build", deps);
    expect(called).toBe(false);
  });
});

describe("guard: Gradle build lock", () => {
  it("blocks any unwrapped Gradle build", () => {
    block("./gradlew test");
    block("./gradlew assembleStgDebug");
    block("./gradlew lintDebug :app:lintStgDebug --continue");
    block("gradle build");
    block("cd app && ./gradlew testDebugUnitTest");
    block("JAVA_HOME=/opt/jdk ./gradlew assembleDebug");
    block("./gradlew"); // bare: runs the default tasks
    block("./gradlew --stop && ./gradlew assembleDebug"); // second one builds
    block("bash -c './gradlew test'");
    block('sh -c "cd app && ./gradlew lint"');
    block("time ./gradlew assembleDebug");
    block("nohup ./gradlew assembleDebug &");
    block("timeout 600 ./gradlew test");
  });

  it("says what to do in the build message", () => {
    const r = evaluateGuard("Bash", "./gradlew test");
    expect(r.reason).toContain("mic-lock with gradle");
    expect(r.reason).toContain("Gradle daemon");
  });

  it("allows daemon-only Gradle commands", () => {
    allow("./gradlew --stop");
    allow("./gradlew --status");
    allow("./gradlew --version");
    allow("gradle -v");
    allow("bash -c './gradlew --stop'");
  });

  it("does not mistake gradle in a path or argument for a build", () => {
    allow("cat gradle/libs.versions.toml");
    allow("ls ~/.gradle/caches");
    allow("cat app/build.gradle.kts");
    allow("grep -r gradlew docs/");
    allow('mic-lock list | grep -E "gradle|resource"');
    allow("grep -E 'gradlew|lint' notes.md");
    allow('echo "gradle build is slow"');
    allow('git commit -m "gradle: bump AGP"');
  });

  it("allows a build wrapped in the build lock", () => {
    allow("mic-lock with gradle -- ./gradlew test");
    allow('mlk with gradle --owner "PR-12 tests" -- ./gradlew testDebugUnitTest');
    allow("mic-lock with --owner x gradle -- ./gradlew assembleDebug");
    allow("mic-lock with gradle --ttl=600 -- ./gradlew lint");
    allow("mlk acquire gradle --wait && ./gradlew assembleDebug");
  });

  it("does not let a device lock stand in for the build lock", () => {
    block("mic-lock with emulator-5554 -- ./gradlew test");
    expect(evaluateGuard("Bash", "./gradlew test", { hasActiveHold: (n) => n === "device" }).block).toBe(true);
  });

  it("does not let a non-locking mic-lock subcommand satisfy anything", () => {
    block("mlk status && ./gradlew test");
    block("mic-lock release gradle && ./gradlew test");
  });

  it("allows a build while the worktree holds the build lock", () => {
    expect(evaluateGuard("Bash", "./gradlew test", { hasActiveHold: (n) => n === "build" }).block).toBe(false);
  });

  it("honours a renamed build resource", () => {
    const deps = { buildResource: "android-build" };
    expect(evaluateGuard("Bash", "mic-lock with android-build -- ./gradlew test", deps).block).toBe(false);
    expect(evaluateGuard("Bash", "mic-lock with gradle -- ./gradlew test", deps).block).toBe(true);
    expect(evaluateGuard("Bash", "./gradlew test", deps).reason).toContain("mic-lock with android-build");
  });

  it("can be switched off, leaving device gating alone", () => {
    const off = { buildLock: false };
    expect(evaluateGuard("Bash", "./gradlew test", off).block).toBe(false);
    expect(evaluateGuard("Bash", "./gradlew installDebug", off).block).toBe(true);
    expect(evaluateGuard("Bash", "mic-lock with emulator-5554 -- ./gradlew installDebug", off).block).toBe(false);
  });
});

describe("build lock env settings", () => {
  it("defaults to a 'gradle' resource, gated", () => {
    expect(buildResourceName({})).toBe("gradle");
    expect(buildLockEnabled({})).toBe(true);
  });
  it("reads MIC_LOCK_BUILD_RESOURCE", () => {
    expect(buildResourceName({ MIC_LOCK_BUILD_RESOURCE: "android-build" })).toBe("android-build");
    expect(buildResourceName({ MIC_LOCK_BUILD_RESOURCE: "  " })).toBe("gradle");
  });
  it("turns off for off / 0 / false / no only", () => {
    for (const v of ["off", "0", "false", "no", "OFF"]) expect(buildLockEnabled({ MIC_LOCK_BUILD_LOCK: v })).toBe(false);
    for (const v of ["on", "1", "", "yes"]) expect(buildLockEnabled({ MIC_LOCK_BUILD_LOCK: v })).toBe(true);
  });
});

describe("guard: Gradle device tasks need both locks", () => {
  it("blocks with the two-lock message when neither is held", () => {
    const r = evaluateGuard("Bash", "./gradlew installDebug");
    expect(r.block).toBe(true);
    expect(r.reason).toContain("needs two locks");
    expect(r.reason).toContain("device FIRST");
  });

  it("blocks when only one of the two is held", () => {
    block("mic-lock with emulator-5554 -- ./gradlew connectedAndroidTest");
    block("mic-lock with gradle -- ./gradlew installDebug");
    expect(evaluateGuard("Bash", "./gradlew installDebug", { hasActiveHold: (n) => n === "device" }).reason).toContain(
      "this runs a Gradle build",
    );
    expect(evaluateGuard("Bash", "./gradlew installDebug", { hasActiveHold: (n) => n === "build" }).reason).toContain(
      "touches a shared test device",
    );
  });

  it("allows nested wrapping or a held device plus a wrapped build", () => {
    allow("mic-lock with emulator-5554 -- mic-lock with gradle -- ./gradlew connectedAndroidTest");
    expect(
      evaluateGuard("Bash", "mic-lock with gradle -- ./gradlew installDebug", {
        hasActiveHold: (n) => n === "device",
      }).block,
    ).toBe(false);
  });

  it("treats uninstall<Variant> as a device task", () => {
    expect(evaluateGuard("Bash", "mic-lock with gradle -- ./gradlew uninstallDebug").block).toBe(true);
  });
});

describe("worktreeHasActiveHold (engine integration)", () => {
  let dir: string;
  let cleanup: () => void;
  let clock: FakeClock;
  let liveness: FakeLiveness;
  let engine: LockEngine;

  beforeEach(() => {
    ({ dir, cleanup } = tempStateDir());
    clock = new FakeClock(1_000);
    liveness = new FakeLiveness();
    engine = new LockEngine({ stateDir: dir, clock, liveness });
  });
  afterEach(() => cleanup());

  async function grant(resource: string, worktree: string, ttlMs?: number) {
    const id = ident(liveness, { worktree, label: "checkout test" });
    const w = await engine.enter(resource, ttlMs !== undefined ? { identity: id, ttlMs } : { identity: id });
    const r = await engine.poll(w);
    expect(r).toBeTruthy();
    return { id, res: r! };
  }

  it("matches the holding worktree and only that worktree", async () => {
    await grant("emulator-5554", "/wt/feature-x");
    expect(worktreeHasActiveHold(engine, "/wt/feature-x")).toBe(true);
    expect(worktreeHasActiveHold(engine, "/wt/other")).toBe(false);
    expect(worktreeHasActiveHold(engine, undefined)).toBe(false);
  });

  it("tells the build lock apart from device locks via the filter", async () => {
    await grant("gradle", "/wt/feature-x");
    const isBuild = (r: string) => r === "gradle";
    expect(worktreeHasActiveHold(engine, "/wt/feature-x", isBuild)).toBe(true);
    expect(worktreeHasActiveHold(engine, "/wt/feature-x", (r) => !isBuild(r))).toBe(false);
    await grant("emulator-5554", "/wt/feature-x");
    expect(worktreeHasActiveHold(engine, "/wt/feature-x", (r) => !isBuild(r))).toBe(true);
  });

  it("is false once the lock is released", async () => {
    const { res } = await grant("emulator-5554", "/wt/feature-x");
    await engine.release("emulator-5554", { token: res.fenceToken });
    expect(worktreeHasActiveHold(engine, "/wt/feature-x")).toBe(false);
  });

  it("is false for a crashed session (expired lease + dead pid)", async () => {
    const { id } = await grant("emulator-5554", "/wt/feature-x", DEFAULT_TUNABLES.ttlMs);
    // Agent crashes: its pid dies and the lease expires past the grace window.
    liveness.kill(id.pid);
    clock.advance(DEFAULT_TUNABLES.ttlMs + DEFAULT_TUNABLES.graceMs + 1);
    expect(worktreeHasActiveHold(engine, "/wt/feature-x")).toBe(false);
  });
});
