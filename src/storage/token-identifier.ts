import { randomUUID } from "node:crypto";

const MillisecondsPerSecond = 1000;
const HexRadix = 16;
const ExpiryDigits = 8;
const MaxExpirySeconds = 0xffffffff;
const VersionIndex = 14;
const ExpiringVersion = "8";
const ExpiringIdentifierPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * A random UUID whose first 32 bits hold `expiresAt` in whole seconds: a
 * version 8 UUID with 90 random bits. An `expiresAt` those bits cannot hold
 * gives a plain version 4 UUID.
 */
export function createTokenIdentifier(expiresAt: number): string {
  const random = randomUUID();
  const seconds = Math.floor(expiresAt / MillisecondsPerSecond);
  if (!(seconds >= 0 && seconds <= MaxExpirySeconds)) return random;
  const expiry = seconds.toString(HexRadix).padStart(ExpiryDigits, "0");
  return `${expiry}${random.slice(ExpiryDigits, VersionIndex)}${ExpiringVersion}${random.slice(VersionIndex + 1)}`;
}

/**
 * Whether an identifier alone proves its token unexpired at `now`. `false` says
 * nothing: the identifier holds no expiry, or its second has started.
 */
export function isUnexpiredIdentifier(
  identifier: string,
  now: number,
): boolean {
  if (!ExpiringIdentifierPattern.test(identifier)) return false;
  const seconds = parseInt(identifier.slice(0, ExpiryDigits), HexRadix);
  return seconds * MillisecondsPerSecond > now;
}
