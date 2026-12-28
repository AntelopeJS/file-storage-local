import type { StoredFileMetadata } from "./token-manager";
import {
  isSamePath,
  prepareFile,
  removeFile,
  replaceFile,
  replaceWithLink,
} from "./publication";

export interface StoredLocation {
  resourceKey: string;
  filePath: string;
  metadataPath: string;
}

function relocatedMetadata(
  source: StoredFileMetadata,
  resourceKey: string,
): StoredFileMetadata {
  const {
    path: _path,
    promotionSource: _promotionSource,
    ...metadata
  } = source;
  return { ...metadata, resourceKey };
}

/**
 * Moves a stored file over whatever is at `destination`. The source stays
 * complete until the destination is, so a failed or interrupted move can be
 * repeated. Two spellings of the same key are already one file.
 *
 * The destination has no metadata while its bytes change, so the moved bytes
 * are never served with the visibility of the file they replace.
 */
export async function relocateFile(
  source: StoredLocation,
  destination: StoredLocation,
  metadata: StoredFileMetadata | null,
): Promise<void> {
  if (isSamePath(source.metadataPath, destination.metadataPath)) return;
  const keepsBytes = isSamePath(source.filePath, destination.filePath);
  const prepared =
    metadata &&
    (await prepareFile(
      destination.metadataPath,
      JSON.stringify(relocatedMetadata(metadata, destination.resourceKey)),
    ));
  try {
    await removeFile(destination.metadataPath);
    if (!keepsBytes)
      await replaceWithLink(source.filePath, destination.filePath);
    if (prepared) await replaceFile(prepared, destination.metadataPath);
  } finally {
    if (prepared) await removeFile(prepared);
  }
  if (!keepsBytes) await removeFile(source.filePath);
  await removeFile(source.metadataPath);
}
