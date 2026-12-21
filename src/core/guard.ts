/**
 * Decision logic for the PreToolUse guard (see `mic-lock guard`).
 *
 * Enforcement is deterministic and model-independent: any Bash command that
 * touches a shared test device, or runs a Gradle build, must go through
 * mic-lock, or it is blocked with instructions. Kept as a pure function so it
 * is unit-testable without stdin.
 *
 * Two kinds of lock are enforced:
 *  - **device**: commands that drive an emulator / simulator / phone.
 *  - **build**: any Gradle build. Each concurrent build gets its own daemon
 *    and saturates the CPU, so parallel agents take turns on one well-known
 *    resource (default `gradle`, see `MIC_LOCK_BUILD_RESOURCE`).
 * A command that needs both (`gradlew installDebug`, `connectedCheck`) must
 * hold both. Holding one never satisfies the other.
 *
 * Philosophy: block the clear device-mutating / build commands; allow read-only
 * discovery and anything already wrapped in the right mic-lock. A false block
 * is a one-line fix for the agent (wrap in `mic-lock with`), never a hard
 * failure.
 */

export interface GuardDecision {
  block: boolean;
  reason?: string;
}

/** What a command needs a lock on. */
export type LockNeed = "device" | "build";

/** Default name of the shared Gradle build lock. */
export const DEFAULT_BUILD_RESOURCE = "gradle";

/**
 * A real mic-lock/mlk invocation (command position, not a mere substring),
 * including one nested after another's `--`.
 */
const WRAPPED = /(?:^|[\n;&|(]|&&|\|\||\s--)\s*(?:sudo\s+)?(?:\w+=\S+\s+)*(?:\S*\/)?(?:mic-lock|mlk)(?:\s|$)/g;

/** `adb` invoked as a command (line start / after a separator, optional env/sudo/path). */
const ADB = /(?:^|[\n;&|]|&&|\|\|)\s*(?:sudo\s+)?(?:\w+=\S+\s+)*(?:\S*\/)?adb(?:\s|$)/;
/** `emulator` invoked as a command. */
const EMULATOR = /(?:^|[\n;&|]|&&|\|\|)\s*(?:sudo\s+)?(?:\w+=\S+\s+)*(?:\S*\/)?emulator(?:\s|$)/;
const SIMCTL = /\bxcrun\s+simctl\b|\bsimctl\b/;

/** `xcrun devicectl` (physical iPhones/iPads), or `devicectl` invoked as a command. */
const DEVICECTL = /\bxcrun\s+devicectl\b|(?:^|[\n;&|]|&&|\|\|)\s*(?:\S*\/)?devicectl(?:\s|$)/;

/** Read-only adb subcommands that don't need exclusive access. */
const ADB_READONLY =
  /\badb(?:\s+-\S+|\s+-s\s+\S+)*\s+(devices|version|--version|help|get-state|get-serialno|wait-for-device|start-server|kill-server|logcat|bugreport)\b/;
/** Read-only simctl subcommands. */
const SIMCTL_READONLY = /\bsimctl\s+(list|help|getenv|get_app_container)\b/;
/** Read-only devicectl subcommands: listing devices and `device info …` (apps, processes, details). */
const DEVICECTL_READONLY = /\bdevicectl\s+(?:list|help|--help|-h|--version|version)\b|\bdevicectl\s+device\s+info\b/;
/** Read-only emulator flags. */
const EMULATOR_READONLY = /\bemulator\s+(-list-avds|-version|-help|-accel-check|-webcam-list)\b/;

/** Higher-level commands that drive a real device/emulator/simulator. */
const MOBILE_RUN: RegExp[] = [
  /\bflutter\s+(run|drive|install|attach)\b/,
  /\breact-native\s+run-(android|ios)\b/,
  /\bexpo\s+run:(android|ios)\b/,
  /\bmaestro\s+(test|record|start-device)\b/,
  // gradle Android device tasks: connected*, install<Variant>, uninstall<Variant>
  /\bgradlew?\b[\s\S]*?\b(connected[A-Za-z]*|install[A-Z][A-Za-z]*|uninstall[A-Z][A-Za-z]*)\b/,
  // xcodebuild running on a destination (simulator/device)
  /\bxcodebuild\b[\s\S]*?\b(test|test-without-building|-destination)\b/,
];

/**
 * `gradle` / `gradlew` invoked as a command, capturing its arguments up to the
 * next shell separator so each invocation in a chain is judged on its own.
 * Command position also covers the command after `--` (`mic-lock with x --`),
 * inside `bash -c '…'`, and behind wrappers such as `time`/`nohup`/`timeout N`.
 * A quote counts as command position only right after `-c`: elsewhere it
 * opens an argument (`grep "gradle|lint"`), not a command.
 */
const GRADLE =
  /(?:^|[\n;&|(]|&&|\|\||\s--|-c\s+['"])\s*(?:sudo\s+)?(?:(?:time|nohup|nice|caffeinate|env|exec|command)\s+(?:-\S+\s+)*|timeout\s+\S+\s+|\w+=\S+\s+)*(?:\S*\/)?gradlew?(?:\.bat)?(?=\s|$|[;&|)'"])([^\n;&|)'"]*)/g;
/** Gradle flags that never run a build (they only talk to / about the daemon). */
const GRADLE_READONLY_ARGS = new Set(["--stop", "--status", "--version", "-v", "--help", "-h", "-?"]);

/** True if `cmd` runs at least one Gradle invocation that actually builds. */
export function runsGradleBuild(cmd: string): boolean {
  for (const m of cmd.matchAll(GRADLE)) {
    const args = (m[1] ?? "").trim().split(/\s+/).filter(Boolean);
    // A bare `gradlew` runs the default tasks, so it builds. Only an invocation
    // made entirely of daemon/help flags is read-only.
    if (args.length === 0 || !args.every((a) => GRADLE_READONLY_ARGS.has(a))) return true;
  }
  return false;
}

/** `with`/`acquire` options that consume the following token as their value. */
const VALUE_FLAGS = new Set(["-t", "--timeout", "--ttl", "--owner", "--capacity", "--devices", "--state-dir"]);

/** Minimal shell tokenizer: whitespace-split, honouring '…' and "…" quotes. */
function tokenize(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let quoted = false;
  for (const ch of s) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      quoted = true;
    } else if (/\s/.test(ch)) {
      if (quoted || cur) out.push(cur);
      cur = "";
      quoted = false;
    } else {
      cur += ch;
    }
  }
  if (quoted || cur) out.push(cur);
  return out;
}

/**
 * Resources this command takes a lock on via `mic-lock with <res>` or
 * `mic-lock acquire <res>`. Other mic-lock subcommands (status, release, …)
 * take no lock, so they satisfy nothing.
 */
export function wrappedResources(cmd: string): string[] {
  const found: string[] = [];
  for (const m of cmd.matchAll(WRAPPED)) {
    const toks = tokenize(cmd.slice((m.index ?? 0) + m[0].length));
    if (toks[0] !== "with" && toks[0] !== "acquire") continue;
    for (let i = 1; i < toks.length; i++) {
      const t = toks[i]!;
      if (t === "--" || /^[;&|]/.test(t)) break;
      if (t.startsWith("-")) {
        if (!t.includes("=") && VALUE_FLAGS.has(t)) i++;
        continue;
      }
      found.push(t);
      break;
    }
  }
  return found;
}

const DEVICE_MESSAGE =
  'BLOCKED by mic-lock: this touches a shared test device, and parallel agents\n' +
  'on this machine share a limited number of them. Hold the device lock first.\n\n' +
  'Doing several commands on the device (install, launch, test…)? Take the lock\n' +
  'once and keep it for the whole task — your commands are then allowed until you\n' +
  'release it:\n\n' +
  '  mic-lock acquire <device> --owner "<short task>" --wait\n' +
  '  ...your adb / xcodebuild / simctl commands...\n' +
  '  mic-lock release <device>\n\n' +
  'Just one command? Wrap it (auto-releases when it exits, even on crash):\n\n' +
  '  mic-lock with <device> --owner "<short task>" -- <your command>\n\n' +
  'Find <device> with `mic-lock discover` and use the adb serial / simulator UDID\n' +
  '(e.g. emulator-5554) so every agent converges on the same lock. Read-only checks\n' +
  '(adb devices, simctl list, emulator -list-avds) are allowed as-is.\n';

function buildMessage(res: string): string {
  return (
    'BLOCKED by mic-lock: this runs a Gradle build. Every concurrent build spins up\n' +
    'its own Gradle daemon and saturates the CPU, so parallel agents on this machine\n' +
    `take turns on the shared "${res}" lock.\n\n` +
    'Wrap the build (waits in line, releases when it exits, even on crash):\n\n' +
    `  mic-lock with ${res} --owner "<short task>" -- ./gradlew <tasks>\n\n` +
    'Several builds back to back? Hold it for the batch, then give it back promptly:\n\n' +
    `  mic-lock acquire ${res} --owner "<short task>" --wait\n` +
    '  ./gradlew ...\n' +
    `  mic-lock release ${res}\n\n` +
    'Daemon-only commands (gradlew --stop / --status / --version) are allowed as-is.\n'
  );
}

function bothMessage(res: string): string {
  return (
    'BLOCKED by mic-lock: this Gradle task drives a shared device AND runs a build,\n' +
    `so it needs two locks: the device, and the shared "${res}" build lock.\n\n` +
    'Always take the device FIRST, then the build lock (one order for everyone means\n' +
    'no deadlocks):\n\n' +
    '  mic-lock acquire <device> --owner "<short task>" --wait\n' +
    `  mic-lock with ${res} --owner "<short task>" -- ./gradlew installDebug\n` +
    '  ...more device commands...\n' +
    '  mic-lock release <device>\n\n' +
    'Or as one command:\n\n' +
    `  mic-lock with <device> -- mic-lock with ${res} -- ./gradlew connectedCheck\n\n` +
    'Find <device> with `mic-lock discover` (adb serial / simulator UDID).\n'
  );
}

/** Extra context that lets the guard allow commands during an active lock session. */
export interface GuardDeps {
  /**
   * True if the caller's worktree already holds an active lock of this kind:
   * `"build"` = the build resource, `"device"` = any other resource.
   */
  hasActiveHold?: (need: LockNeed) => boolean;
  /** Name of the shared build lock (default `gradle`). */
  buildResource?: string;
  /** Set false to stop gating Gradle builds (device gating is unaffected). */
  buildLock?: boolean;
}

/**
 * Decide whether a tool call should be blocked. Only Bash is inspected.
 *
 * Works out which locks the command needs (device, build, or both) and blocks
 * unless each one is satisfied — by a `mic-lock with|acquire <res>` in the same
 * command, or because the caller's worktree already holds that kind of lock
 * (`deps.hasActiveHold`), so an agent that took a lock once can run many
 * commands under it without re-wrapping each one.
 */
export function evaluateGuard(
  toolName: string | undefined,
  command: string,
  deps?: GuardDeps,
): GuardDecision {
  if (toolName !== "Bash") return { block: false };
  const cmd = command ?? "";
  if (cmd.trim() === "") return { block: false };

  const buildRes = deps?.buildResource || DEFAULT_BUILD_RESOURCE;

  const needsDevice =
    // Device-driving build/run tools.
    MOBILE_RUN.some((re) => re.test(cmd)) ||
    // Raw simctl / adb / emulator, unless a read-only subcommand or flag.
    (SIMCTL.test(cmd) && !SIMCTL_READONLY.test(cmd)) ||
    (DEVICECTL.test(cmd) && !DEVICECTL_READONLY.test(cmd)) ||
    (ADB.test(cmd) && !ADB_READONLY.test(cmd)) ||
    (EMULATOR.test(cmd) && !EMULATOR_READONLY.test(cmd));
  const needsBuild = deps?.buildLock !== false && runsGradleBuild(cmd);

  if (!needsDevice && !needsBuild) return { block: false };

  const wrapped = wrappedResources(cmd);
  const missing = (need: LockNeed): boolean => {
    const inline = wrapped.some((r) => (need === "build" ? r === buildRes : r !== buildRes));
    // Only consult the (filesystem) hold check when the command itself didn't
    // take the lock.
    return !inline && !deps?.hasActiveHold?.(need);
  };

  const missingDevice = needsDevice && missing("device");
  const missingBuild = needsBuild && missing("build");

  if (missingDevice && missingBuild) return { block: true, reason: bothMessage(buildRes) };
  if (missingDevice) return { block: true, reason: DEVICE_MESSAGE };
  if (missingBuild) return { block: true, reason: buildMessage(buildRes) };
  return { block: false };
}
