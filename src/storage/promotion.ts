import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import {
  FileConflictError,
  FileNotFoundError,
  isStagedKey,
  stripStagingPrefix,
} from "@antelopejs/interface-file-storage";

import type { StoredFileMetadata, TokenManager } from "./token-manager";
import {
  ensureDirectory,
  hasCode,
  pathExists,
  publishFile,
  publishJson,
  removeFile,
  syncDirectory,
} from "./publication";
import { isStorableKey } from "./resource-key";

const MetadataSuffix = ".json";
const FlushableOpenMode = "r+";

function destinationKey(sourceKey: string): string {
  const destination = stripStagingPrefix(sourceKey);
  if (
    !destination ||
    isStagedKey(destination) ||
    !isStorableKey(destination) ||
    destination.split("/").some((part) => !part)
  ) {
    throw new FileConflictError(sourceKey);
  }
  return destination;
}

type CheckedMetadata = Pick<
  StoredFileMetadata,
  "resourceKey" | "size" | "mimetype" | "lastModified"
>;

function isMetadataOf(
  value: unknown,
  resourceKey: string,
): value is CheckedMetadata {
  return (
    typeof value === "object" &&
    value !== null &&
    "resourceKey" in value &&
    value.resourceKey === resourceKey &&
    "size" in value &&
    typeof value.size === "number" &&
    Number.isSafeInteger(value.size) &&
    value.size >= 0 &&
    "mimetype" in value &&
    typeof value.mimetype === "string" &&
    "lastModified" in value &&
    typeof value.lastModified === "number" &&
    Number.isFinite(value.lastModified)
  );
}

async function readMetadata(
  path: string,
  resourceKey: string,
): Promise<StoredFileMetadata | null> {
  try {
    const metadata: unknown = JSON.parse(await fs.readFile(path, "utf8"));
    if (!isMetadataOf(metadata, resourceKey))
      throw new FileConflictError(resourceKey);
    return metadata;
  } catch (error: unknown) {
    if (hasCode(error, "ENOENT")) return null;
    if (error instanceof SyntaxError) throw new FileConflictError(resourceKey);
    throw error;
  }
}

/**
 * How far the promotion of `sourceKey` got. `interrupted` means that its
 * metadata is published and its bytes are not. A destination that belongs to
 * anything else is a conflict.
 */
async function readProgress(
  manager: TokenManager,
  metadataPath: string,
  sourceKey: string,
  destination: string,
): Promise<"none" | "interrupted" | "complete"> {
  const destinationPath = manager.getFilePath(destination);
  const dataExists = await pathExists(destinationPath);
  const metadata = await readMetadata(metadataPath, destination);
  if (!metadata) {
    if (dataExists) throw new FileConflictError(destination);
    return "none";
  }
  if (metadata.promotionSource !== sourceKey)
    throw new FileConflictError(destination);
  if (!dataExists) return "interrupted";
  const stat = await fs.stat(destinationPath);
  if (!stat.isFile() || stat.size !== metadata.size)
    throw new FileConflictError(destination);
  await syncDirectory(dirname(metadataPath));
  await syncDirectory(dirname(destinationPath));
  return "complete";
}

async function publishData(
  manager: TokenManager,
  sourceKey: string,
  destination: string,
  source: StoredFileMetadata,
): Promise<void> {
  const sourcePath = manager.getFilePath(sourceKey, source.path);
  const destinationPath = manager.getFilePath(destination);
  await ensureDirectory(dirname(destinationPath));
  const handle = await fs.open(sourcePath, FlushableOpenMode);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== source.size)
      throw new FileConflictError(sourceKey);
    await handle.sync();
    await publishFile(sourcePath, destinationPath);
  } finally {
    await handle.close();
  }
  await removeFile(sourcePath);
  await syncDirectory(dirname(sourcePath));
  await manager.deleteFileMetadata(sourceKey);
}

export async function promoteFile(
  manager: TokenManager,
  metadataRoot: string,
  sourceKey: string,
): Promise<string> {
  if (!isStagedKey(sourceKey)) return sourceKey;
  const destination = destinationKey(sourceKey);
  const metadataPath = join(metadataRoot, `${destination}${MetadataSuffix}`);
  const progress = () =>
    readProgress(manager, metadataPath, sourceKey, destination);
  if ((await progress()) === "complete") return destination;
  const source = await readMetadata(
    join(metadataRoot, `${sourceKey}${MetadataSuffix}`),
    sourceKey,
  );
  if (
    !source ||
    !(await pathExists(manager.getFilePath(sourceKey, source.path)))
  ) {
    const current = await progress();
    if (current === "complete") return destination;
    throw current === "none"
      ? new FileNotFoundError(sourceKey)
      : new FileConflictError(destination);
  }
  const metadata = {
    ...source,
    resourceKey: destination,
    promotionSource: sourceKey,
  };
  delete metadata.path;
  try {
    await publishJson(metadataPath, metadata);
  } catch (error: unknown) {
    if (!hasCode(error, "EEXIST")) throw error;
  }
  const claimed = await progress();
  if (claimed === "complete") return destination;
  if (claimed === "none") throw new FileConflictError(destination);
  try {
    await publishData(manager, sourceKey, destination, source);
  } catch (error: unknown) {
    if (!hasCode(error, "EEXIST") && !hasCode(error, "ENOENT")) throw error;
    if ((await progress()) !== "complete")
      throw new FileConflictError(destination);
  }
  return destination;
}
