/**
 * Physical iOS device discovery via `xcrun devicectl` (Xcode 15+).
 *
 * devicectl also lists simulators; those are left to simctl.ts, so each
 * simulator appears once. The lock id is the hardware UDID (e.g.
 * 00008101-000A1B2C3D4E001E): it is what `xcodebuild -destination
 * 'platform=iOS,id=<UDID>'` and `devicectl --device <UDID>` take, and it never
 * changes, whereas devicectl's own `identifier` is a CoreDevice UUID.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DiscoveredDevice } from "./types.js";

/** The slice of devicectl's JSON device record we read (new and deprecated keys). */
export interface DevicectlDevice {
  identifier?: string;
  properties?: {
    connection?: { pairingState?: string; state?: string; transportType?: string };
    hardware?: { udid?: string; fidelity?: string; reality?: string; marketingName?: string; osPlatform?: string };
    software?: { osVersionNumber?: { stringValue?: string } };
    state?: { name?: string };
  };
  connectionProperties?: { pairingState?: string; tunnelState?: string; transportType?: string };
  deviceProperties?: { name?: string; osVersionNumber?: string };
  hardwareProperties?: { udid?: string; reality?: string; marketingName?: string; platform?: string };
}

const TRANSPORT: Record<string, string> = { wired: "usb", localNetwork: "wifi", network: "wifi" };

/**
 * Pure: turn devicectl's device records into discovered physical devices.
 *
 * State: "connected" (a tunnel is open), "available" (paired and reachable;
 * Xcode opens the tunnel on demand), "unpaired" or "unavailable" (asleep,
 * unplugged, off the network). The transport is appended: "connected (usb)",
 * "available (wifi)".
 */
export function buildIosPhysicalDevices(records: DevicectlDevice[]): DiscoveredDevice[] {
  const out: DiscoveredDevice[] = [];
  for (const r of records) {
    const hw = r.properties?.hardware;
    const reality = hw?.fidelity ?? hw?.reality ?? r.hardwareProperties?.reality;
    if (reality !== "physical") continue;
    const udid = hw?.udid ?? r.hardwareProperties?.udid ?? r.identifier;
    if (!udid) continue;

    const conn = r.properties?.connection;
    const pairing = conn?.pairingState ?? r.connectionProperties?.pairingState;
    const tunnel = conn?.state ?? r.connectionProperties?.tunnelState;
    const transport = conn?.transportType ?? r.connectionProperties?.transportType;

    let state: string;
    if (tunnel === "unavailable" || (!transport && tunnel !== "connected")) state = "unavailable";
    else if (pairing && pairing !== "paired") state = "unpaired";
    else if (tunnel === "connected") state = "connected";
    else state = "available";
    const via = transport ? TRANSPORT[transport] ?? transport : undefined;
    if (via && state !== "unavailable") state = `${state} (${via})`;

    const name =
      r.properties?.state?.name ?? r.deviceProperties?.name ?? hw?.marketingName ?? r.hardwareProperties?.marketingName ?? udid;
    const os = hw?.osPlatform ?? r.hardwareProperties?.platform ?? "iOS";
    const version = r.properties?.software?.osVersionNumber?.stringValue ?? r.deviceProperties?.osVersionNumber;

    out.push({
      id: udid,
      name: version ? `${name} (${os}-${version.replace(/\./g, "-")})` : name,
      platform: "ios",
      kind: "physical",
      state,
      running: state.startsWith("connected") || state.startsWith("available"),
    });
  }
  return out;
}

export function discoverIosPhysical(warnings: string[]): { found: boolean; devices: DiscoveredDevice[] } {
  const dir = mkdtempSync(join(tmpdir(), "mic-lock-devicectl-"));
  const file = join(dir, "devices.json");
  try {
    execFileSync("xcrun", ["devicectl", "list", "devices", "--quiet", "--json-output", file], {
      stdio: "ignore",
      timeout: 15000,
    });
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { result?: { devices?: DevicectlDevice[] } };
    return { found: true, devices: buildIosPhysicalDevices(parsed.result?.devices ?? []) };
  } catch (err) {
    warnings.push(
      `xcrun devicectl not available (${(err as Error).message.split("\n")[0]}). Physical iOS discovery skipped.`,
    );
    return { found: false, devices: [] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
