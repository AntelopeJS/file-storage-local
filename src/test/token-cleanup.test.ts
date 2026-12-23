import { join } from "node:path";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";

import {
  type ReadToken,
  TokenManager,
  type UploadToken,
} from "../storage/token-manager";

const HourMs = 3_600_000;
const SecondMs = 1000;
const Body = Buffer.from("uploaded");

describe("expired token cleanup", () => {
  let root: string;
  let manager: TokenManager;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "token-cleanup-"));
    manager = new TokenManager(root);
    await manager.initialize();
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function readTokenPath(token: string): string {
    return join(root, "tokens", "read", `${token}.json`);
  }

  function uploadTokenPath(token: string): string {
    return join(root, "tokens", "upload", `${token}.json`);
  }

  function consumedTokenPath(token: string): string {
    return join(root, "tokens", "upload", "consumed", `${token}.json`);
  }

  function createUpload(expiresAt: number): Promise<UploadToken> {
    return manager.createUploadToken({
      resourceKey: `${randomUUID()}.txt`,
      mimetype: "text/plain",
      size: Body.length,
      expiresAt,
    });
  }

  async function publishedReadToken(expiresAt: number): Promise<ReadToken> {
    const token = { token: randomUUID(), resourceKey: "a.png", expiresAt };
    await writeFile(readTokenPath(token.token), JSON.stringify(token, null, 2));
    return token;
  }

  it("keeps an unexpired token without reading its file", async () => {
    const read = await manager.createReadToken("a.png", Date.now() + HourMs);
    const upload = await createUpload(Date.now() + HourMs);
    const expiredContent = JSON.stringify({ expiresAt: 0 });
    await writeFile(readTokenPath(read.token), expiredContent);
    await writeFile(uploadTokenPath(upload.token), expiredContent);

    assert.deepEqual(await manager.cleanupExpiredTokens(), {
      uploadTokens: 0,
      readTokens: 0,
    });
    await access(readTokenPath(read.token));
    await access(uploadTokenPath(upload.token));
  });

  it("removes expired read, upload and consumed tokens and keeps the others usable", async () => {
    const now = Date.now();
    const expiredRead = await manager.createReadToken("a.png", now - HourMs);
    const expiredUpload = await createUpload(now - HourMs);
    const liveRead = await manager.createReadToken("a.png", now + HourMs);
    const consumed = await createUpload(now + SecondMs / 2);
    await manager.saveUpload(consumed.token, Body);
    await access(consumedTokenPath(consumed.token));

    assert.deepEqual(await manager.cleanupExpiredTokens(), {
      uploadTokens: 1,
      readTokens: 1,
    });
    assert.equal(await manager.getReadToken(expiredRead.token), null);
    assert.equal(await manager.getUploadToken(expiredUpload.token), null);
    assert.deepEqual(await manager.getReadToken(liveRead.token), liveRead);

    const realNow = Date.now;
    Date.now = () => realNow() + 2 * SecondMs;
    try {
      await manager.cleanupExpiredTokens();
    } finally {
      Date.now = realNow;
    }
    await assert.rejects(access(consumedTokenPath(consumed.token)));
  });

  it("removes the expired tokens of the published version and keeps its live ones", async () => {
    const expired = await publishedReadToken(Date.now() - 1);
    const live = await publishedReadToken(Date.now() + HourMs);

    assert.equal((await manager.cleanupExpiredTokens()).readTokens, 1);
    assert.equal(await manager.getReadToken(expired.token), null);
    assert.deepEqual(await manager.getReadToken(live.token), live);
  });

  it("removes a published token record that holds no expiry", async () => {
    const path = readTokenPath(randomUUID());
    await writeFile(path, JSON.stringify({ resourceKey: "a.png" }));

    assert.equal((await manager.cleanupExpiredTokens()).readTokens, 1);
    await assert.rejects(access(path));
  });

  it("never removes a token in the second before it expires", async () => {
    const realNow = Date.now;
    const now = Math.floor(realNow() / SecondMs) * SecondMs + 500;
    const token = await manager.createReadToken("a.png", now + 400);
    Date.now = () => now;
    try {
      assert.equal((await manager.cleanupExpiredTokens()).readTokens, 0);
    } finally {
      Date.now = realNow;
    }
    assert.deepEqual(await manager.getReadToken(token.token), token);
  });
});
