/**
 * How many Gradle builds this machine can run at once without them slowing
 * each other down, used to size the shared build lock when it is first created.
 *
 * Rule of thumb for an Android build: it keeps about 8 cores busy, and its
 * Gradle daemon, Kotlin daemon and test/lint workers take 8–12 GB between them,
 * with room left for the OS, an IDE and an emulator. So one build slot per
 * 8 cores AND per 12 GB of RAM, whichever is scarcer, between 1 and 4.
 *
 *   8 cores /  16 GB → 1      16 cores /  64 GB → 2
 *  12 cores /  36 GB → 1      24 cores / 128 GB → 3
 *  32 cores / 128 GB → 4      (never more than 4)
 */
import { availableParallelism, cpus, totalmem } from "node:os";

export const CORES_PER_BUILD = 8;
export const GIB_PER_BUILD = 12;
export const MAX_AUTO_BUILDS = 4;

const GIB = 1024 ** 3;

export interface MachineSpec {
  cores: number;
  memBytes: number;
}

export function detectMachine(): MachineSpec {
  const cores = typeof availableParallelism === "function" ? availableParallelism() : cpus().length;
  return { cores: Math.max(1, cores), memBytes: totalmem() };
}

/** Build slots for a machine (see the table above). Always 1–4. */
export function autoBuildCapacity(spec: MachineSpec = detectMachine()): number {
  const byCpu = Math.floor(spec.cores / CORES_PER_BUILD);
  const byMem = Math.floor(spec.memBytes / GIB / GIB_PER_BUILD);
  return Math.min(MAX_AUTO_BUILDS, Math.max(1, Math.min(byCpu, byMem)));
}

/**
 * Build slots to create the build lock with: `$MIC_LOCK_BUILD_CAPACITY` if it
 * is a positive integer, otherwise detected from the machine.
 */
export function buildCapacity(env: NodeJS.ProcessEnv = process.env, spec?: MachineSpec): number {
  const raw = env.MIC_LOCK_BUILD_CAPACITY?.trim();
  if (raw && /^\d+$/.test(raw) && Number(raw) >= 1) return Number(raw);
  return autoBuildCapacity(spec);
}

/**
 * When `resource` is the shared build lock and the caller gave no shape of its
 * own, size it for this machine. The engine only applies a shape when it first
 * creates the resource, so an existing or `config register`ed one is kept.
 */
export function withBuildShape<T extends { kind?: unknown; capacity?: number; deviceIds?: string[] }>(
  resource: string,
  buildResource: string,
  opts: T,
  env: NodeJS.ProcessEnv = process.env,
  spec?: MachineSpec,
): T {
  if (resource !== buildResource) return opts;
  if (opts.kind !== undefined || opts.capacity !== undefined || opts.deviceIds !== undefined) return opts;
  return { ...opts, capacity: buildCapacity(env, spec) };
}
