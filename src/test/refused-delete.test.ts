import { join } from "node:path";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import {
  CreateReadUrl,
  DeleteFile,
  FileExists,
  STAGING_PREFIX,
  WriteFile,
} from "@antelopejs/interface-file-storage";

import { permissionError } from "./platform";
import { getConfig, getTokenManager } from "../index";

const Content = Buffer.from("still on the disk");
const Mimetype = "text/plain";
const HourMs = 3_600_000;
const StagingMaxAgeMs = 1000;

async function store(staging = false, path = ""): Promise<string> {
  const { resourceKey } = await WriteFile(
    {
      filename: "kept.txt",
      mimetype: Mimetype,
      size: Content.length,
      staging,
      path,
    },
    Content,
  );
  return resourceKey;
}

async function withRefusedUnlink(
  refused: string,
  run: () => Promise<void>,
): Promise<void> {
  const unlink = fs.unlink;
  fs.unlink = async (path) => {
    if (path.toString().includes(refused)) throw permissionError("unlink");
    return unlink(path);
  };
  try {
    await run();
  } finally {
    fs.unlink = unlink;
  }
}

function expiredUploadToken() {
  return getTokenManager().createUploadToken({
    resourceKey: "never-uploaded.txt",
    mimetype: Mimetype,
    size: Content.length,
    expiresAt: Date.now() - HourMs,
  });
}

describe("deletes the disk refuses", () => {
  it("rejects with the cause and leaves a file that is served and can be deleted later", async () => {
    const resourceKey = await store();

    await withRefusedUnlink(resourceKey, () =>
      assert.rejects(DeleteFile(resourceKey), {
        code: "EPERM",
        message: /operation not permitted/,
      }),
    );

    assert.equal(await FileExists(resourceKey), true);
    const { url } = await CreateReadUrl(resourceKey);
    assert.equal(await (await fetch(url)).text(), Content.toString());
    await DeleteFile(resourceKey);
    assert.equal(await FileExists(resourceKey), false);
  });

  it("deletes a missing file without an error", async () => {
    const resourceKey = await store();
    await DeleteFile(resourceKey);

    await assert.doesNotReject(DeleteFile(resourceKey));
    await assert.doesNotReject(DeleteFile("never/stored.txt"));
  });

  it("rejects while the metadata that says where the file is cannot be read", async () => {
    const resourceKey = await store(false, "folder");
    const manager = getTokenManager();
    const metadataPath = join(
      getConfig().storagePath,
      "metadata",
      `${resourceKey}.json`,
    );
    const metadata = await fs.readFile(metadataPath, "utf8");
    await fs.writeFile(metadataPath, "{");

    await assert.rejects(DeleteFile(resourceKey), SyntaxError);

    assert.equal(await manager.fileExists(resourceKey, "folder"), true);
    await fs.writeFile(metadataPath, metadata);
    await DeleteFile(resourceKey);
    assert.equal(await manager.fileExists(resourceKey, "folder"), false);
  });

  it("deletes a file stored at its key whatever its metadata holds", async () => {
    const resourceKey = await store();
    await fs.writeFile(
      join(getConfig().storagePath, "metadata", `${resourceKey}.json`),
      "{",
    );

    await DeleteFile(resourceKey);

    assert.equal(await getTokenManager().fileExists(resourceKey), false);
  });

  it("answers an expired upload URL with 403 when its token cannot be deleted", async () => {
    const { token } = await expiredUploadToken();

    await withRefusedUnlink(token, async () => {
      const response = await fetch(
        `${getConfig().baseUrl}/file-storage/upload/${token}`,
        { method: "PUT", headers: { "Content-Type": Mimetype }, body: Content },
      );
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), { error: "Token expired" });
    });
    await getTokenManager().deleteUploadToken(token);
  });

  it("cleans the other expired tokens past the refused ones and retries those next time", async () => {
    const manager = getTokenManager();
    await manager.cleanupExpiredTokens();
    const tokens = [
      await expiredUploadToken(),
      await expiredUploadToken(),
      await expiredUploadToken(),
    ];
    const uploads = join(getConfig().storagePath, "tokens", "upload");
    const [first] = (await fs.readdir(uploads)).filter((name) =>
      tokens.some(({ token }) => name.startsWith(token)),
    );
    assert.ok(first);
    await manager.createReadToken("a.txt", Date.now() - HourMs);

    await withRefusedUnlink(first, async () => {
      assert.deepEqual(await manager.cleanupExpiredTokens(), {
        uploadTokens: 2,
        readTokens: 1,
      });
    });
    assert.deepEqual(await manager.cleanupExpiredTokens(), {
      uploadTokens: 1,
      readTokens: 0,
    });
  });

  it("sweeps the other staged files past a refused one, which stays readable", async () => {
    const manager = getTokenManager();
    await manager.cleanupExpiredStagingFiles(0);
    const keys = [await store(true), await store(true)];
    const past = new Date(Date.now() - HourMs);
    for (const key of keys)
      await fs.utimes(manager.getFilePath(key), past, past);
    const [first] = await fs.readdir(
      join(getConfig().storagePath, STAGING_PREFIX),
    );
    const refused = keys.find((key) => first && key.endsWith(first));
    const other = keys.find((key) => key !== refused);
    assert.ok(refused && other);

    await withRefusedUnlink(refused.slice(STAGING_PREFIX.length), async () => {
      assert.equal(
        await manager.cleanupExpiredStagingFiles(StagingMaxAgeMs),
        1,
      );
    });
    assert.equal(await FileExists(refused), true);
    assert.equal(await FileExists(other), false);
    assert.equal(await manager.cleanupExpiredStagingFiles(StagingMaxAgeMs), 1);
    assert.equal(await FileExists(refused), false);
  });
});
