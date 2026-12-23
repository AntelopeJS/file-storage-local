import assert from "node:assert/strict";
import {
  CreateReadUrl,
  DeleteFile,
  MoveFile,
  WriteFile,
} from "@antelopejs/interface-file-storage";

import { getTokenManager } from "../index";

const Content = Buffer.from("first private image");
const OtherContent = Buffer.from("other private image");
const Mimetype = "image/png";
const ExpiredAgeMs = 5000;
const created: string[] = [];

async function store(content: Buffer): Promise<string> {
  const { resourceKey } = await WriteFile(
    {
      filename: "photo.png",
      mimetype: Mimetype,
      size: content.length,
      visibility: "private",
    },
    content,
  );
  created.push(resourceKey);
  return resourceKey;
}

async function visit(resourceKey: string): Promise<{
  url: string;
  etag: string;
}> {
  const { url } = await CreateReadUrl(resourceKey);
  const response = await fetch(url);
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  const etag = response.headers.get("etag");
  assert.ok(etag, "a private download has no ETag");
  return { url, etag };
}

function revalidate(
  url: string | URL,
  etag: string,
  method = "GET",
): Promise<Response> {
  return fetch(url, { method, headers: { "If-None-Match": etag } });
}

function withToken(url: string, token: string): URL {
  const changed = new URL(url);
  changed.searchParams.set("token", token);
  return changed;
}

async function assertSameRefusal(
  url: URL,
  etag: string,
  status: number,
): Promise<void> {
  const plain = await fetch(url);
  assert.equal(plain.status, status);
  const body = await plain.text();
  for (const condition of [etag, "*"]) {
    const conditional = await revalidate(url, condition);
    assert.equal(conditional.status, status);
    assert.equal(conditional.headers.get("etag"), null);
    assert.equal(await conditional.text(), body);
  }
}

describe("private download revalidation", () => {
  afterEach(async () => {
    await Promise.all(created.splice(0).map((key) => DeleteFile(key)));
  });

  it("answers an unchanged private file with 304 and the headers a cache keeps", async () => {
    const { url, etag } = await visit(await store(Content));

    for (const method of ["GET", "HEAD"]) {
      const response = await revalidate(url, etag, method);
      assert.equal(response.status, 304, method);
      assert.equal(await response.text(), "");
      assert.equal(response.headers.get("etag"), etag);
      assert.equal(response.headers.get("cache-control"), "private, no-cache");
      assert.equal(response.headers.get("content-type"), Mimetype);
    }
  });

  it("matches the validator weakened by a proxy or listed among others", async () => {
    const { url, etag } = await visit(await store(Content));

    assert.equal((await revalidate(url, `W/${etag}`)).status, 304);
    assert.equal((await revalidate(url, `"stale", ${etag}`)).status, 304);
    assert.equal((await revalidate(url, `"stale"`)).status, 200);
  });

  it("downloads again once another file of the same size replaces it", async () => {
    const resourceKey = await store(Content);
    const { url, etag } = await visit(resourceKey);
    await MoveFile(await store(OtherContent), resourceKey);

    const response = await revalidate(url, etag);

    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), OtherContent);
  });

  it("refuses a missing, wrong or expired token whatever If-None-Match holds", async () => {
    const manager = getTokenManager();
    const resourceKey = await store(Content);
    const { url, etag } = await visit(resourceKey);
    const other = await manager.createReadToken(
      await store(OtherContent),
      Date.now() + ExpiredAgeMs,
    );
    const expired = await manager.createReadToken(
      resourceKey,
      Date.now() - ExpiredAgeMs,
    );
    const unsigned = new URL(url);
    unsigned.searchParams.delete("token");

    await assertSameRefusal(unsigned, etag, 403);
    await assertSameRefusal(withToken(url, "unknown"), etag, 403);
    await assertSameRefusal(withToken(url, other.token), etag, 403);
    await assertSameRefusal(withToken(url, expired.token), etag, 403);
    await manager.cleanupExpiredTokens();
    await assertSameRefusal(withToken(url, expired.token), etag, 403);
    await manager.deleteReadToken(other.token);
  });

  it("reports a deleted file whatever If-None-Match holds", async () => {
    const resourceKey = await store(Content);
    const { url, etag } = await visit(resourceKey);
    await DeleteFile(resourceKey);

    await assertSameRefusal(new URL(url), etag, 404);
  });
});
