import { promises as fs } from "node:fs";
import type { IncomingMessage } from "node:http";

import {
  FilenameMetadataKey,
  type StoredFileMetadata,
} from "../storage/token-manager";

const FallbackContentType = "application/octet-stream";
/**
 * The types a browser shows without running them as a document of this origin.
 * A subtype with a `+` does not match, which leaves out SVG and the other XML
 * types. The whole value is matched, because a browser can read another type
 * after a comma.
 */
const InlineContentType =
  /^(?:(?:image|audio|video)\/[\w.-]+|application\/pdf|text\/(?:plain|csv|markdown))(?:; *charset=[\w-]+)?$/i;
const ResourceKeySeparator = "/";
const QuotedStringSpecials = new Set(['"', "\\"]);
const FirstPrintableCode = 0x20;
const DeleteCode = 0x7f;
const NonAsciiCharacters = /[^ -~]/gu;
const CombiningMarks = /\p{Mn}/gu;
const LoneSurrogates =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const NonAttrCharacters = /['()*]/g;
const AsciiReplacement = "_";
const UnicodeReplacement = String.fromCodePoint(0xfffd);
const HexRadix = 16;
const WeakValidatorPrefix = /^W\//;
const AnyEntityTag = "*";

export const NoSniffHeaderValue = "nosniff";
export const SandboxPolicy = "sandbox";

export async function readEntityTag(filePath: string): Promise<string> {
  const { size, ctimeNs } = await fs.stat(filePath, { bigint: true });
  return `"${size.toString(HexRadix)}-${ctimeNs.toString(HexRadix)}"`;
}

export function matchesIfNoneMatch(
  request: Pick<IncomingMessage, "headers">,
  entityTag: string,
): boolean {
  const ifNoneMatch = request.headers["if-none-match"] ?? "";
  return ifNoneMatch
    .split(",")
    .map((candidate) => candidate.trim().replace(WeakValidatorPrefix, ""))
    .some((candidate) => candidate === entityTag || candidate === AnyEntityTag);
}

export function resolveContentType(mimetype: string | undefined): string {
  return mimetype?.trim() || FallbackContentType;
}

export function isInlineContentType(contentType: string): boolean {
  return InlineContentType.test(contentType);
}

export function resolveDownloadFilename(
  metadata: StoredFileMetadata,
  resourceKey: string,
): string {
  const storedFilename = metadata.metadata?.[FilenameMetadataKey];
  if (storedFilename) {
    return storedFilename;
  }
  return resourceKey.split(ResourceKeySeparator).pop() || resourceKey;
}

function isQuotableCharacter(character: string): boolean {
  const code = character.charCodeAt(0);
  return (
    code >= FirstPrintableCode &&
    code !== DeleteCode &&
    !QuotedStringSpecials.has(character)
  );
}

function toAsciiFilename(filename: string): string {
  return Array.from(filename.normalize("NFKD").replace(CombiningMarks, ""))
    .filter(isQuotableCharacter)
    .join("")
    .replace(NonAsciiCharacters, AsciiReplacement);
}

function percentEncode(character: string): string {
  return `%${character.charCodeAt(0).toString(HexRadix).toUpperCase()}`;
}

function toExtendedFilename(filename: string): string {
  return encodeURIComponent(
    filename.replace(LoneSurrogates, UnicodeReplacement),
  ).replace(NonAttrCharacters, percentEncode);
}

export function buildContentDisposition(
  filename: string,
  inline: boolean,
): string {
  return `${inline ? "inline" : "attachment"}; filename="${toAsciiFilename(filename)}"; filename*=UTF-8''${toExtendedFilename(filename)}`;
}
