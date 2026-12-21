import { describe, expect, it } from "vitest";
import { buildIosPhysicalDevices, type DevicectlDevice } from "../../src/devices/devicectl.js";

const UDID = "00008101-000A1B2C3D4E001E";

function phone(conn: { pairingState?: string; state?: string; transportType?: string }): DevicectlDevice {
  return {
    identifier: "5C1F7A2E-0000-4000-8000-000000000001",
    properties: {
      connection: conn,
      hardware: { udid: UDID, fidelity: "physical", marketingName: "iPhone 12", osPlatform: "iOS" },
      software: { osVersionNumber: { stringValue: "27.0" } },
      state: { name: "Test iPhone" },
    },
  };
}

describe("buildIosPhysicalDevices", () => {
  it("locks a phone by its hardware UDID, named with its OS version", () => {
    const [d] = buildIosPhysicalDevices([phone({ pairingState: "paired", state: "connected", transportType: "wired" })]);
    expect(d).toEqual({
      id: UDID,
      name: "Test iPhone (iOS-27-0)",
      platform: "ios",
      kind: "physical",
      state: "connected (usb)",
      running: true,
    });
  });

  it("reports a paired phone on Wi-Fi without an open tunnel as available", () => {
    const [d] = buildIosPhysicalDevices([phone({ pairingState: "paired", state: "disconnected", transportType: "localNetwork" })]);
    expect(d).toMatchObject({ state: "available (wifi)", running: true });
  });

  it("reports an unreachable phone as unavailable", () => {
    const [d] = buildIosPhysicalDevices([phone({ pairingState: "paired", state: "unavailable" })]);
    expect(d).toMatchObject({ state: "unavailable", running: false });
    const [e] = buildIosPhysicalDevices([phone({ pairingState: "paired", state: "disconnected" })]);
    expect(e).toMatchObject({ state: "unavailable", running: false });
  });

  it("reports an unpaired phone", () => {
    const [d] = buildIosPhysicalDevices([phone({ pairingState: "unpaired", state: "disconnected", transportType: "wired" })]);
    expect(d).toMatchObject({ state: "unpaired (usb)", running: false });
  });

  it("leaves simulators to simctl", () => {
    const sim: DevicectlDevice = {
      identifier: "DE6B07AD-9B44-4413-ADFC-4FD9CA5009FB",
      properties: { hardware: { udid: "DE6B07AD-9B44-4413-ADFC-4FD9CA5009FB", fidelity: "simulated" } },
    };
    expect(buildIosPhysicalDevices([sim])).toEqual([]);
  });

  it("reads the deprecated keys of older Xcodes", () => {
    const [d] = buildIosPhysicalDevices([
      {
        identifier: "5C1F7A2E-0000-4000-8000-000000000002",
        connectionProperties: { pairingState: "paired", tunnelState: "connected", transportType: "wired" },
        deviceProperties: { name: "Old iPhone", osVersionNumber: "18.6" },
        hardwareProperties: { udid: UDID, reality: "physical", platform: "iOS" },
      },
    ]);
    expect(d).toMatchObject({ id: UDID, name: "Old iPhone (iOS-18-6)", state: "connected (usb)" });
  });
});
