import { promises as fs } from "node:fs";
import { Logging } from "@antelopejs/interface-core/logging";
import { ImplementInterface } from "@antelopejs/interface-core";
import { GetRuntimeInfo } from "@antelopejs/interface-core/runtime";

import { rootsOverlap } from "./storage/storage-roots";
import { TokenManager } from "./storage/token-manager";
import {
  clearModuleState,
  type Config,
  getConfig,
  getTokenManager,
  registerStorageManager,
  setModuleState,
  type StorageConfig,
} from "./module-config";
import "./routes";

export { type Config, getConfig, getTokenManager };

type StorageInput = Partial<StorageConfig> &
  Pick<StorageConfig, "storagePath" | "baseUrl">;
type ConstructConfig = StorageInput & {
  storages?: Record<string, StorageInput>;
};

const DefaultVisibility: StorageConfig["defaultVisibility"] = "private";
const DefaultUploadTokenExpiration = 3600;
const DefaultReadTokenExpiration = 60;
const DefaultCleanupInterval = 300;
const MillisecondsPerSecond = 1000;
/**
 * The largest delay `setInterval` accepts. A larger value overflows its 32-bit
 * signed delay and wraps to 1 ms, which turns a long `cleanupInterval` into a
 * busy loop. Cleanup is idempotent, so running it at most this often (about
 * 24.8 days) rather than the configured period is harmless.
 */
const MaxTimerDelay = 2_147_483_647;
const CleanupErrorPrefix = "[file-storage-local] Cleanup error:";
/**
 * Logged outside dev mode. Files on a disk that disappears with the instance
 * (a container's temporary directory, a pod that sleeps or restarts) are lost,
 * and a second instance never sees them, so an upload can land on one instance
 * and its confirmation on another. The module cannot tell such a disk from a
 * persistent one, so it warns instead of refusing.
 */
const ProductionStorageWarning =
  "[file-storage-local] Files are stored on this instance's local disk: run exactly one instance, " +
  "with storagePath on a persistent disk (not a container's temporary directory). " +
  "Use @antelopejs/file-storage-s3 for several instances.";

const cleanupIntervals: NodeJS.Timeout[] = [];

function applyDefaults(config: StorageInput): StorageConfig {
  const resolved: StorageConfig = {
    ...config,
    storagePath: config.storagePath,
    baseUrl: config.baseUrl,
    defaultVisibility: config.defaultVisibility ?? DefaultVisibility,
    uploadTokenExpiration:
      config.uploadTokenExpiration ?? DefaultUploadTokenExpiration,
    readTokenExpiration:
      config.readTokenExpiration ?? DefaultReadTokenExpiration,
    cleanupInterval: config.cleanupInterval ?? DefaultCleanupInterval,
  };
  if (config.stagingExpiration !== undefined) {
    resolved.stagingExpiration = config.stagingExpiration;
  }
  return resolved;
}

function resolveConfig(config: ConstructConfig): Config {
  const resolved: Config = applyDefaults(config);
  if (config.storages) {
    resolved.storages = new Map(
      Object.entries(config.storages).map(([storage, value]) => [
        storage,
        applyDefaults(value),
      ]),
    );
  }
  return resolved;
}

async function runCleanup(
  config: StorageConfig,
  manager: TokenManager,
): Promise<void> {
  await manager.cleanupExpiredTokens();
  const stagingExpiration = config.stagingExpiration;
  if (stagingExpiration !== undefined && stagingExpiration > 0) {
    await manager.cleanupExpiredStagingFiles(
      stagingExpiration * MillisecondsPerSecond,
    );
  }
}

interface StorageEntry {
  storage?: string;
  config: StorageConfig;
}

function storageEntries(config: Config): StorageEntry[] {
  const named = [...(config.storages ?? [])].map(([storage, value]) => ({
    storage,
    config: value,
  }));
  return [{ config }, ...named];
}

async function initializeStorage(entry: StorageEntry): Promise<void> {
  const manager = new TokenManager(entry.config.storagePath);
  await manager.initialize();
  registerStorageManager(entry.storage, manager);
}

async function assertDistinctRoots(entries: StorageEntry[]): Promise<void> {
  const roots = entries.map((entry) => entry.config.storagePath);
  const canonical = await Promise.all(roots.map((root) => fs.realpath(root)));
  canonical.forEach((root, index) => {
    canonical.slice(index + 1).forEach((candidate) => {
      if (rootsOverlap(root, candidate))
        throw new Error("Configured storage roots must not overlap");
    });
  });
}

async function runLoggedCleanup(
  config: StorageConfig,
  manager: TokenManager,
): Promise<void> {
  try {
    await runCleanup(config, manager);
  } catch (error: unknown) {
    Logging.Error(CleanupErrorPrefix, error);
  }
}

function startCleanupInterval(entry: StorageEntry): void {
  const { config } = entry;
  if (config.cleanupInterval <= 0) return;
  const manager = getTokenManager(entry.storage);
  cleanupIntervals.push(
    setInterval(
      () => {
        void runLoggedCleanup(config, manager);
      },
      Math.min(config.cleanupInterval * MillisecondsPerSecond, MaxTimerDelay),
    ),
  );
}

export async function construct(config: ConstructConfig): Promise<void> {
  const resolved = resolveConfig(config);
  if (resolved.storages?.has("default"))
    throw new Error("Named storage 'default' is reserved");
  const manager = new TokenManager(resolved.storagePath);
  setModuleState(resolved, manager);
  const entries = storageEntries(resolved);
  await Promise.all(entries.map(initializeStorage));
  await assertDistinctRoots(entries);
  const [fileStorageInterface, fileStorageImplementation] = await Promise.all([
    import("@antelopejs/interface-file-storage"),
    import("./implementations/file-storage"),
  ]);
  void ImplementInterface(fileStorageInterface, fileStorageImplementation);
  if (!(await GetRuntimeInfo()).dev) Logging.Warn(ProductionStorageWarning);
}

export function start(): void {
  storageEntries(getConfig()).forEach(startCleanupInterval);
}

export function stop(): void {
  cleanupIntervals.splice(0).forEach(clearInterval);
}

export function destroy(): void {
  stop();
  clearModuleState();
}
