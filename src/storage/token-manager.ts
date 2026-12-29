import { randomUUID } from "node:crypto";
import { type Dirent, promises as fs } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { Logging } from "@antelopejs/interface-core/logging";
import {
  FileConflictError,
  FileNotFoundError,
  isStagedKey,
  STAGING_PREFIX,
  stripStagingPrefix,
  toStagedKey,
  type Visibility,
} from "@antelopejs/interface-file-storage";

import { relocateFile, type StoredLocation } from "./move";
import { promoteFile } from "./promotion";
import {
  ensureDirectory,
  hasCode,
  pathExists,
  prepareFile,
  publishFile,
  publishJson,
  removeFile,
} from "./publication";
import {
  InvalidResourceKeyError,
  isStorableKey,
  resolveKeyPath,
} from "./resource-key";
import {
  createTokenIdentifier,
  identifierProvesUnexpired,
} from "./token-identifier";
import { exactSizeChunks, type UploadBody } from "./upload-body";

export const FilenameMetadataKey = "filename";

const FilesDirectory = "files";
const MetadataDirectory = "metadata";
const TokensDirectory = "tokens";
const UploadTokensDirectory = "upload";
const ReadTokensDirectory = "read";
const ConsumedTokensDirectory = "consumed";
const JsonFileSuffix = ".json";
const AbsentFileCodes = ["ENOENT", "ENOTDIR", "ENAMETOOLONG", "EISDIR"];
const DotCharacter = ".";
const KeySeparator = "/";
const SafeExtensionPattern = /^[\p{L}\p{N}_-]{1,16}$/u;
const TokenIdentifierPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface UploadToken {
  token: string;
  resourceKey: string;
  path?: string;
  mimetype: string;
  size: number;
  expiresAt: number;
  metadata?: Record<string, string>;
  visibility?: Visibility;
}

/** What `TokenManager.createUploadToken` stores with a new upload token; the token itself is generated. */
export interface UploadTokenRequest {
  resourceKey: string;
  mimetype: string;
  size: number;
  expiresAt: number;
  metadata?: Record<string, string> | undefined;
  path?: string | undefined;
  visibility?: Visibility | undefined;
}

export interface ReadToken {
  token: string;
  resourceKey: string;
  expiresAt: number;
}

export interface StoredFileMetadata {
  resourceKey: string;
  path?: string;
  mimetype: string;
  size: number;
  lastModified: number;
  metadata?: Record<string, string>;
  visibility?: Visibility;
  promotionSource?: string;
}

export interface TokenCleanupResult {
  uploadTokens: number;
  readTokens: number;
}

export class TokenManager {
  private readonly storagePath: string;
  private readonly filesPath: string;
  private readonly metadataPath: string;
  private readonly stagingFilesPath: string;
  private readonly uploadTokensPath: string;
  private readonly readTokensPath: string;

  constructor(storagePath: string) {
    this.storagePath = storagePath;
    this.filesPath = join(storagePath, FilesDirectory);
    this.metadataPath = join(storagePath, MetadataDirectory);
    this.stagingFilesPath = join(storagePath, STAGING_PREFIX);
    this.uploadTokensPath = join(
      storagePath,
      TokensDirectory,
      UploadTokensDirectory,
    );
    this.readTokensPath = join(
      storagePath,
      TokensDirectory,
      ReadTokensDirectory,
    );
  }

  async initialize(): Promise<void> {
    await Promise.all([
      ensureDirectory(this.filesPath),
      ensureDirectory(this.metadataPath),
      ensureDirectory(this.uploadTokensPath),
      ensureDirectory(this.readTokensPath),
    ]);
  }

  generateToken(expiresAt = Infinity): string {
    return createTokenIdentifier(expiresAt);
  }

  generateResourceKey(filename: string): string {
    return `${randomUUID()}${extractFileExtension(filename)}`;
  }

  toStagedResourceKey(baseKey: string, path?: string): string {
    const normalizedPath = normalizePath(path);
    const inner = normalizedPath
      ? `${normalizedPath}${KeySeparator}${baseKey}`
      : baseKey;
    return toStagedKey(inner);
  }

  async createUploadToken(request: UploadTokenRequest): Promise<UploadToken> {
    const { resourceKey, mimetype, size, expiresAt } = request;
    this.assertStorable(resourceKey, request.path);
    const data: UploadToken = {
      token: this.generateToken(expiresAt),
      resourceKey,
      mimetype,
      size,
      expiresAt,
    };
    if (request.metadata) {
      data.metadata = request.metadata;
    }
    if (request.path) {
      data.path = request.path;
    }
    if (request.visibility) {
      data.visibility = request.visibility;
    }
    await this.writeJsonFile(this.getUploadTokenPath(data.token), data);
    return data;
  }

  private assertStorable(resourceKey: string, path?: string): void {
    this.getFilePath(resourceKey, path);
    this.getMetadataPath(resourceKey);
  }

  async getUploadToken(token: string): Promise<UploadToken | null> {
    return this.readToken<UploadToken>(token, this.getUploadTokenPath(token));
  }

  async deleteUploadToken(token: string): Promise<void> {
    if (!TokenIdentifierPattern.test(token)) return;
    await removeFile(this.getUploadTokenPath(token));
  }

  async saveUpload(token: string, body: UploadBody): Promise<void> {
    const upload = await this.getUploadToken(token);
    if (!upload || upload.expiresAt < Date.now())
      throw new FileNotFoundError(token);
    if (await pathExists(this.consumedTokenPath(token)))
      throw new FileConflictError(upload.resourceKey);
    const destination = this.getFilePath(upload.resourceKey, upload.path);
    const temporary = await prepareFile(
      destination,
      exactSizeChunks(body, upload.size),
    );
    try {
      await this.consumeUpload(upload);
      if (await pathExists(destination))
        throw new FileConflictError(upload.resourceKey);
      await publishJson(
        this.getMetadataPath(upload.resourceKey),
        this.uploadMetadata(upload),
      );
      await publishFile(temporary, destination);
    } catch (error: unknown) {
      if (hasCode(error, "EEXIST"))
        throw new FileConflictError(upload.resourceKey);
      throw error;
    } finally {
      await removeFile(temporary);
    }
  }

  private async consumeUpload(upload: UploadToken): Promise<void> {
    if (upload.expiresAt < Date.now())
      throw new FileNotFoundError(upload.resourceKey);
    await publishJson(this.consumedTokenPath(upload.token), upload);
    if (upload.expiresAt < Date.now())
      throw new FileNotFoundError(upload.resourceKey);
  }

  private consumedTokenPath(token: string): string {
    return join(
      this.uploadTokensPath,
      ConsumedTokensDirectory,
      `${token}${JsonFileSuffix}`,
    );
  }

  private uploadMetadata(upload: UploadToken): StoredFileMetadata {
    const { token: _token, expiresAt: _expiresAt, ...metadata } = upload;
    return { ...metadata, lastModified: Date.now() };
  }

  async createReadToken(
    resourceKey: string,
    expiresAt: number,
  ): Promise<ReadToken> {
    const data: ReadToken = {
      token: this.generateToken(expiresAt),
      resourceKey,
      expiresAt,
    };
    await this.writeJsonFile(this.getReadTokenPath(data.token), data);
    return data;
  }

  async getReadToken(token: string): Promise<ReadToken | null> {
    return this.readToken<ReadToken>(token, this.getReadTokenPath(token));
  }

  async deleteReadToken(token: string): Promise<void> {
    if (!TokenIdentifierPattern.test(token)) return;
    await removeFile(this.getReadTokenPath(token));
  }

  async saveFileMetadata(metadata: StoredFileMetadata): Promise<void> {
    const metadataFilePath = this.getMetadataPath(metadata.resourceKey);
    await fs.mkdir(dirname(metadataFilePath), { recursive: true });
    await this.writeJsonFile(metadataFilePath, metadata);
  }

  async getFileMetadata(
    resourceKey: string,
  ): Promise<StoredFileMetadata | null> {
    const metadata = await this.readFileMetadata(resourceKey).catch(
      (error: unknown) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      },
    );
    if (!metadata || !(await this.fileExists(resourceKey, metadata.path)))
      return null;
    return metadata;
  }

  /**
   * The metadata record of a key, whether or not its bytes exist, or `null`
   * when there is none. Rejects when the record exists but cannot be read.
   */
  private async readFileMetadata(
    resourceKey: string,
  ): Promise<StoredFileMetadata | null> {
    if (!isStorableKey(resourceKey)) return null;
    return this.readRecord<StoredFileMetadata>(
      this.getMetadataPath(resourceKey),
    );
  }

  /**
   * Deletes a file and its metadata. Rejects when the metadata cannot be read
   * and the bytes are not at the key itself, since only the metadata says
   * where they are.
   */
  async deleteStoredFile(resourceKey: string): Promise<void> {
    await this.deleteFile(resourceKey, await this.findStoredPath(resourceKey));
    await this.deleteFileMetadata(resourceKey);
  }

  private async findStoredPath(
    resourceKey: string,
  ): Promise<string | undefined> {
    try {
      return (await this.readFileMetadata(resourceKey))?.path;
    } catch (error: unknown) {
      if (await this.fileExists(resourceKey)) return undefined;
      throw error;
    }
  }

  async deleteFileMetadata(resourceKey: string): Promise<void> {
    await removeFile(this.getMetadataPath(resourceKey));
  }

  getFilePath(resourceKey: string, path?: string): string {
    if (isStagedKey(resourceKey)) {
      return resolveKeyPath(
        this.stagingFilesPath,
        stripStagingPrefix(resourceKey),
      );
    }
    const normalizedPath = normalizePath(path);
    const relativeKey = normalizedPath
      ? `${normalizedPath}${KeySeparator}${resourceKey}`
      : resourceKey;
    return resolveKeyPath(this.filesPath, relativeKey);
  }

  async fileExists(resourceKey: string, path?: string): Promise<boolean> {
    try {
      await fs.access(this.getFilePath(resourceKey, path));
      return true;
    } catch (error: unknown) {
      if (
        error instanceof InvalidResourceKeyError ||
        AbsentFileCodes.some((code) => hasCode(error, code))
      )
        return false;
      throw error;
    }
  }

  async deleteFile(resourceKey: string, path?: string): Promise<void> {
    await removeFile(this.getFilePath(resourceKey, path));
  }

  async ensureFileDirectory(resourceKey: string, path?: string): Promise<void> {
    const filePath = this.getFilePath(resourceKey, path);
    await fs.mkdir(dirname(filePath), { recursive: true });
  }

  async promoteFile(sourceKey: string): Promise<string> {
    return promoteFile(this, this.metadataPath, sourceKey);
  }

  async moveFile(sourceKey: string, destKey: string): Promise<void> {
    const metadata = await this.readFileMetadata(sourceKey);
    if (!(await this.fileExists(sourceKey, metadata?.path))) return;
    await relocateFile(
      this.locationOf(sourceKey, metadata?.path),
      this.locationOf(destKey),
      metadata,
    );
  }

  private locationOf(resourceKey: string, path?: string): StoredLocation {
    return {
      resourceKey,
      filePath: this.getFilePath(resourceKey, path),
      metadataPath: this.getMetadataPath(resourceKey),
    };
  }

  async cleanupExpiredTokens(): Promise<TokenCleanupResult> {
    const now = Date.now();
    const uploadTokens = await this.cleanupExpiredTokenDirectory(
      this.uploadTokensPath,
      now,
    );
    const readTokens = await this.cleanupExpiredTokenDirectory(
      this.readTokensPath,
      now,
    );
    await this.cleanupExpiredTokenDirectory(
      join(this.uploadTokensPath, ConsumedTokensDirectory),
      now,
    );
    return { uploadTokens, readTokens };
  }

  async cleanupExpiredStagingFiles(maxAgeMs: number): Promise<number> {
    const cutoff = Date.now() - maxAgeMs;
    return this.removeExpiredStagedEntries(this.stagingFilesPath, cutoff);
  }

  private async removeExpiredStagedEntries(
    directory: string,
    cutoff: number,
  ): Promise<number> {
    const entries = await this.readDirEntries(directory);
    const expired: string[] = [];
    let removed = 0;
    for (const entry of entries) {
      const entryPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        removed += await this.removeExpiredStagedEntries(entryPath, cutoff);
        continue;
      }
      if (await this.isOlderThan(entryPath, cutoff)) expired.push(entryPath);
    }
    removed += await removeExpired(expired, async (path) => {
      await removeFile(path);
      await this.deleteFileMetadata(this.resourceKeyFromFilePath(path));
    });
    return removed;
  }

  private resourceKeyFromFilePath(filePath: string): string {
    return relative(this.storagePath, filePath).split(sep).join("/");
  }

  private async readDirEntries(directory: string): Promise<Dirent[]> {
    try {
      return await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return [];
    }
  }

  private async isOlderThan(path: string, cutoff: number): Promise<boolean> {
    try {
      const stats = await fs.stat(path);
      return stats.mtimeMs < cutoff;
    } catch {
      return false;
    }
  }

  private getUploadTokenPath(token: string): string {
    return join(this.uploadTokensPath, `${token}${JsonFileSuffix}`);
  }

  private getReadTokenPath(token: string): string {
    return join(this.readTokensPath, `${token}${JsonFileSuffix}`);
  }

  private getMetadataPath(resourceKey: string): string {
    return `${resolveKeyPath(this.metadataPath, resourceKey)}${JsonFileSuffix}`;
  }

  private async readToken<T extends ReadToken>(
    token: string,
    path: string,
  ): Promise<T | null> {
    if (!TokenIdentifierPattern.test(token)) return null;
    const data = await this.readRecord<T>(path).catch((error: unknown) => {
      if (error instanceof SyntaxError) return null;
      throw error;
    });
    if (
      data?.token !== token ||
      !isString(data.resourceKey) ||
      !Number.isFinite(data.expiresAt)
    )
      return null;
    return data;
  }

  private async cleanupExpiredTokenDirectory(
    path: string,
    now: number,
  ): Promise<number> {
    const expired: string[] = [];
    const tokenFiles = await this.readDirectory(path);
    for (const file of tokenFiles) {
      if (
        !file.endsWith(JsonFileSuffix) ||
        identifierProvesUnexpired(file.slice(0, -JsonFileSuffix.length), now)
      ) {
        continue;
      }
      const tokenPath = join(path, file);
      const tokenData = await this.readRecord<{ expiresAt: number }>(
        tokenPath,
      ).catch(() => null);
      if (!tokenData || tokenData.expiresAt >= now) {
        continue;
      }
      expired.push(tokenPath);
    }
    return removeExpired(expired, removeFile);
  }

  private async readDirectory(path: string): Promise<string[]> {
    try {
      return await fs.readdir(path);
    } catch {
      return [];
    }
  }

  /** The JSON record at `path`, or `null` when no file is there. */
  private async readRecord<T>(path: string): Promise<T | null> {
    try {
      const content = await fs.readFile(path, "utf-8");
      // SAFETY: only writeJsonFile and publishJson write these files, each from the UploadToken, ReadToken or StoredFileMetadata of the same path, and each caller asks for the type of the path it reads (the cleanup only for the expiresAt every token kind holds).
      return JSON.parse(content) as T;
    } catch (error: unknown) {
      if (AbsentFileCodes.some((code) => hasCode(error, code))) return null;
      throw error;
    }
  }

  private async writeJsonFile(
    path: string,
    data: UploadToken | ReadToken | StoredFileMetadata,
  ): Promise<void> {
    await fs.writeFile(path, JSON.stringify(data, null, 2));
  }
}

async function removeExpired(
  paths: string[],
  remove: (path: string) => Promise<void>,
): Promise<number> {
  const refusals: unknown[] = [];
  for (const path of paths) {
    try {
      await remove(path);
    } catch (error: unknown) {
      refusals.push(error);
    }
  }
  if (refusals.length > 0)
    Logging.Error(
      `[file-storage-local] ${refusals.length} expired file(s) could not be deleted, the first because:`,
      refusals[0],
    );
  return paths.length - refusals.length;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function extractFileExtension(filename: string): string {
  if (!filename.includes(DotCharacter)) {
    return "";
  }
  const extension = filename.split(DotCharacter).pop();
  if (!extension || !SafeExtensionPattern.test(extension)) {
    return "";
  }
  return `${DotCharacter}${extension}`;
}

function normalizePath(path?: string): string {
  if (!path) {
    return "";
  }
  return path.split(KeySeparator).filter(Boolean).join(KeySeparator);
}
