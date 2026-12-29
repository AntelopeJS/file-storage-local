import { promises as fs } from "node:fs";

import { getTokenManager } from "../module-config";
import type { StoredFileMetadata } from "../storage/token-manager";

export const SeedTimestamp = 1767225600000;

export interface SeedFile {
  resourceKey: string;
  content: string | Uint8Array;
  mimetype: string;
  metadata?: Record<string, string>;
}

export async function seedStoredFile(
  seed: SeedFile,
  storage?: string,
): Promise<string> {
  const tokenManager = getTokenManager(storage);
  await tokenManager.ensureFileDirectory(seed.resourceKey);
  const filePath = tokenManager.getFilePath(seed.resourceKey);
  await fs.writeFile(filePath, seed.content);
  const metadata: StoredFileMetadata = {
    resourceKey: seed.resourceKey,
    mimetype: seed.mimetype,
    size: Buffer.byteLength(seed.content),
    lastModified: SeedTimestamp,
  };
  if (seed.metadata) {
    metadata.metadata = seed.metadata;
  }
  await tokenManager.saveFileMetadata(metadata);
  return filePath;
}
