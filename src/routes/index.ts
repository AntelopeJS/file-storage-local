import { promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type { PassThrough } from "node:stream";
import { Logging } from "@antelopejs/interface-core/logging";
import type { Visibility } from "@antelopejs/interface-file-storage";
import {
  Context,
  Controller,
  Get,
  HTTPResult,
  Parameter,
  Put,
  type QueryValue,
  type RequestContext,
  StreamBody,
  WriteStream,
} from "@antelopejs/interface-api";

import {
  getStorageConfig,
  getTokenManager,
  hasNamedStorage,
} from "../module-config";
import type {
  StoredFileMetadata,
  TokenManager,
} from "../storage/token-manager";
import {
  buildContentDisposition,
  isInlineContentType,
  matchesIfNoneMatch,
  NoSniffHeaderValue,
  readEntityTag,
  resolveContentType,
  resolveDownloadFilename,
  SandboxPolicy,
} from "./download-headers";

/** Matches an error by its `name`, which survives a second copy of the interface package. */
function hasErrorName(error: unknown, name: string): error is Error {
  return error instanceof Error && error.name === name;
}

type DownloadError = { error: string };

const CacheControl: Record<Visibility, string> = {
  public: "public, max-age=31536000",
  private: "private, no-cache",
};

interface DownloadRefusal {
  status: number;
  body: DownloadError;
}

const BareStorageError: DownloadError = {
  error: 'The "storage" query parameter needs a storage name.',
};

/** Answers a streamed download with a JSON error body and the given status, before any file bytes. */
function streamJson(
  context: RequestContext,
  stream: PassThrough,
  status: number,
  body: DownloadError,
): void {
  context.response.setStatus(status);
  stream.write(JSON.stringify(body));
  stream.end();
}

/** The reason a private download is refused, or `null` when the read token authorizes `resourceKey`. */
async function authorizeDownload(
  tokenManager: TokenManager,
  token: QueryValue,
  resourceKey: string,
): Promise<DownloadRefusal | null> {
  if (token === undefined || token === true)
    return {
      status: 403,
      body: { error: "Access denied. Token required for private files." },
    };
  const readToken = await tokenManager.getReadToken(token);
  if (!readToken)
    return { status: 403, body: { error: "Invalid or expired token" } };
  if (readToken.expiresAt < Date.now())
    return { status: 403, body: { error: "Token expired" } };
  if (readToken.resourceKey !== resourceKey)
    return {
      status: 403,
      body: { error: "Token does not match requested resource" },
    };
  return null;
}

/**
 * Opens the file that `metadata` describes, or gives `null` when a move or a
 * delete changed it since. The bytes behind an open handle never change, so
 * metadata read after the open authorizes exactly those bytes.
 */
async function openDescribed(
  tokenManager: TokenManager,
  resourceKey: string,
  metadata: StoredFileMetadata,
): Promise<FileHandle | null> {
  const handle = await fs.open(
    tokenManager.getFilePath(resourceKey, metadata.path),
    "r",
  );
  let unchanged = false;
  try {
    const current = await tokenManager.getFileMetadata(resourceKey);
    unchanged = isDeepStrictEqual(current, metadata);
  } finally {
    if (!unchanged) await handle.close();
  }
  return unchanged ? handle : null;
}

/**
 * File Storage HTTP Controller
 *
 * Handles file uploads and downloads via presigned-like URLs.
 *
 * WARNING: This module is NOT compatible with clustering/multi-instance deployments.
 * All data is stored on the local filesystem and is not shared between instances.
 * For production multi-instance deployments, use file-storage-s3 instead.
 */
export class FileStorageController extends Controller("file-storage") {
  /**
   * PUT /file-storage/upload/:token
   *
   * Handles file upload with token validation.
   * Validates Content-Type and Content-Length against the token's expected values.
   * Returns 403 if headers don't match (simulating S3 SigV4 behavior).
   * The body is streamed to disk, so the token size bounds what is accepted,
   * whatever the API module's default request body limit is.
   */
  @Put("/upload/:token")
  async handleUpload(
    @Parameter("token", "param") token: string,
    @Parameter("content-type", "header") contentType: string | undefined,
    @Parameter("content-length", "header") contentLength: string | undefined,
    @Parameter("storage", "query") storage: QueryValue,
    @Context() context: RequestContext,
  ): Promise<HTTPResult> {
    if (storage === true) return new HTTPResult(400, BareStorageError);
    if (storage !== undefined && !hasNamedStorage(storage))
      return new HTTPResult(404, { error: "Storage not found" });
    const tokenManager = getTokenManager(storage);

    const uploadToken = await tokenManager.getUploadToken(token);
    if (!uploadToken) {
      return new HTTPResult(404, { error: "Token not found or expired" });
    }

    if (uploadToken.expiresAt < Date.now()) {
      await tokenManager
        .deleteUploadToken(token)
        .catch((error: unknown) =>
          Logging.Error("Expired upload token not deleted:", error),
        );
      return new HTTPResult(403, { error: "Token expired" });
    }

    if (contentType !== uploadToken.mimetype) {
      return new HTTPResult(403, {
        error: "Content-Type mismatch",
        expected: uploadToken.mimetype,
        received: contentType,
      });
    }

    const expectedSize = uploadToken.size;
    const receivedSize =
      contentLength === undefined ? expectedSize : parseInt(contentLength, 10);
    if (receivedSize !== expectedSize) {
      return new HTTPResult(403, {
        error: "Content-Length mismatch",
        expected: expectedSize,
        received: receivedSize,
      });
    }

    try {
      await tokenManager.saveUpload(token, StreamBody(context));

      return new HTTPResult(200, {
        success: true,
        resourceKey: uploadToken.resourceKey,
      });
    } catch (error: unknown) {
      if (hasErrorName(error, "UploadValidationError"))
        return new HTTPResult(403, {
          error: "Body size mismatch",
          expected: expectedSize,
        });
      if (hasErrorName(error, "FileConflictError"))
        return new HTTPResult(409, { error: error.message });
      if (hasErrorName(error, "FileNotFoundError"))
        return new HTTPResult(403, { error: "Token expired" });
      if (context.rawRequest.errored)
        return new HTTPResult(400, { error: "Upload aborted" });
      Logging.Error("File upload error:", error);
      return new HTTPResult(500, { error: "Failed to save file" });
    }
  }

  /**
   * GET /file-storage/files/:resourceKey
   *
   * Handles file download.
   * - For public files: serves directly
   * - For private files: requires valid read token via ?token= query param
   *
   * Once access is granted, a request whose `If-None-Match` holds the file's
   * `ETag` gets a 304 without the content.
   *
   * Images, audio, video, PDF and plain text are served inline. Every other
   * type, SVG included, is an attachment with a sandbox policy, so a file never
   * runs as a page of this origin.
   *
   * A HEAD request gets the headers only. The file is streamed rather than
   * buffered, so peak memory stays bounded whatever the file size or the number
   * of concurrent downloads. Once streaming starts the 200 status is committed,
   * so a read or write error aborts the connection instead of writing an error
   * body, and a client disconnect releases the file handle and the stream.
   */
  @Get("/files/:resourceKey")
  async handleDownload(
    @Parameter("token", "query") token: QueryValue,
    @Parameter("resourceKey", "param") resourceKey: string,
    @Parameter("storage", "query") storage: QueryValue,
    @WriteStream() stream: PassThrough,
    @Context() context: RequestContext,
  ): Promise<void> {
    if (storage === true) {
      streamJson(context, stream, 400, BareStorageError);
      return;
    }
    if (storage !== undefined && !hasNamedStorage(storage)) {
      streamJson(context, stream, 404, { error: "Storage not found" });
      return;
    }
    const tokenManager = getTokenManager(storage);

    if (!resourceKey) {
      streamJson(context, stream, 400, { error: "Resource key required" });
      return;
    }

    let decodedResourceKey: string;
    try {
      decodedResourceKey = decodeURIComponent(resourceKey);
    } catch {
      streamJson(context, stream, 400, { error: "Malformed resource key" });
      return;
    }

    try {
      const metadata = await tokenManager.getFileMetadata(decodedResourceKey);
      if (!metadata) {
        streamJson(context, stream, 404, { error: "File metadata not found" });
        return;
      }

      const config = getStorageConfig(storage);
      const visibility = metadata.visibility ?? config.defaultVisibility;
      if (visibility === "private") {
        const refusal = await authorizeDownload(
          tokenManager,
          token,
          decodedResourceKey,
        );
        if (refusal) {
          streamJson(context, stream, refusal.status, refusal.body);
          return;
        }
      }

      const filePath = tokenManager.getFilePath(
        decodedResourceKey,
        metadata.path,
      );
      const entityTag = await readEntityTag(filePath);
      const unchanged = matchesIfNoneMatch(context.rawRequest, entityTag);
      const contentType = resolveContentType(metadata.mimetype);
      const inline = isInlineContentType(contentType);
      const isHead = context.rawRequest.method?.toLowerCase() === "head";

      let handle: FileHandle | null = null;
      if (!unchanged && !isHead) {
        handle = await openDescribed(
          tokenManager,
          decodedResourceKey,
          metadata,
        );
        if (!handle) {
          streamJson(context, stream, 404, {
            error: "File metadata not found",
          });
          return;
        }
        if (context.rawResponse.destroyed) {
          await handle.close();
          stream.destroy();
          return;
        }
      }

      context.response.getWriteStream(contentType, unchanged ? 304 : 200);
      context.response.addHeader("X-Content-Type-Options", NoSniffHeaderValue);
      context.response.addHeader(
        "Content-Disposition",
        buildContentDisposition(
          resolveDownloadFilename(metadata, decodedResourceKey),
          inline,
        ),
      );
      if (!inline)
        context.response.addHeader("Content-Security-Policy", SandboxPolicy);
      context.response.addHeader("Cache-Control", CacheControl[visibility]);
      context.response.addHeader("ETag", entityTag);
      if (!unchanged)
        context.response.addHeader("Content-Length", metadata.size.toString());

      if (!handle) {
        stream.end();
        return;
      }

      const fileStream = handle.createReadStream();
      const abortDownload = (error: Error) => {
        Logging.Error("File download error:", error);
        fileStream.destroy();
        stream.destroy();
        context.rawResponse.destroy();
      };
      fileStream.on("error", abortDownload);
      stream.on("error", abortDownload);
      context.rawResponse.once("close", () => {
        fileStream.destroy();
        stream.destroy();
      });
      fileStream.pipe(stream);
      return;
    } catch (error: unknown) {
      Logging.Error("File download error:", error);
      streamJson(context, stream, 500, { error: "Failed to read file" });
      return;
    }
  }
}
