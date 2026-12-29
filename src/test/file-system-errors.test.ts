import { join } from "node:path";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { mock } from "node:test";
import {
  CreateReadUrl,
  CreateUploadUrl,
  FileExists,
  FileNotFoundError,
  GetFileMetadata,
  WriteFile,
} from "@antelopejs/interface-file-storage";

import { getConfig, getTokenManager } from "../index";

const Content = Buffer.from("still on the disk");

async function store(): Promise<string> {
  const { resourceKey } = await WriteFile(
    { filename: "kept.txt", mimetype: "text/plain", size: Content.length },
    Content,
  );
  return resourceKey;
}

function systemError(code: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(`${code}: injected`);
  error.code = code;
  return error;
}

async function withFailing(
  operation: "access" | "readFile",
  code: string,
  run: () => Promise<void>,
): Promise<void> {
  const failing = mock.method(fs, operation, () =>
    Promise.reject(systemError(code)),
  );
  try {
    await run();
  } finally {
    failing.mock.restore();
  }
}

async function withFailingToken(
  kind: "upload" | "read",
  code: string,
  run: () => Promise<void>,
): Promise<void> {
  const readFile = fs.readFile.bind(fs);
  const failing = mock.method(
    fs,
    "readFile",
    (path: string, encoding: "utf-8") =>
      path.includes(join("tokens", kind))
        ? Promise.reject(systemError(code))
        : readFile(path, encoding),
  );
  try {
    await run();
  } finally {
    failing.mock.restore();
  }
}

async function createUpload(): Promise<() => Promise<Response>> {
  const { uploadUrl, headers } = await CreateUploadUrl({
    filename: "kept.txt",
    mimetype: "text/plain",
    size: Content.length,
  });
  return () =>
    fetch(uploadUrl, {
      method: "PUT",
      headers,
      body: Content,
      signal: AbortSignal.timeout(2000),
    });
}

const Failures = [
  { name: "the file cannot be accessed", operation: "access", code: "EACCES" },
  { name: "the disk fails on the file", operation: "access", code: "EIO" },
  { name: "the metadata cannot be read", operation: "readFile", code: "EIO" },
] as const;

describe("file system errors", () => {
  for (const { name, operation, code } of Failures) {
    it(`are raised, not reported as a missing file, when ${name}`, async () => {
      const resourceKey = await store();

      await withFailing(operation, code, async () => {
        await assert.rejects(FileExists(resourceKey), { code });
        await assert.rejects(GetFileMetadata(resourceKey), { code });
      });

      assert.equal(await FileExists(resourceKey), true);
    });

    it(`answer a download with 500 when ${name}`, async () => {
      const resourceKey = await store();
      const { url } = await CreateReadUrl(resourceKey);

      await withFailing(operation, code, async () => {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(2000),
        });
        assert.equal(response.status, 500);
      });
    });
  }

  for (const code of ["EACCES", "EIO"]) {
    it(`answer an upload with 500 when reading its token fails with ${code}`, async () => {
      const upload = await createUpload();

      await withFailingToken("upload", code, async () => {
        assert.equal((await upload()).status, 500);
      });

      assert.equal((await upload()).status, 200);
    });

    it(`answer a download with 500 when reading its token fails with ${code}`, async () => {
      const { url } = await CreateReadUrl(await store());

      await withFailingToken("read", code, async () => {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(2000),
        });
        assert.equal(response.status, 500);
      });

      assert.equal((await fetch(url)).status, 200);
    });
  }

  it("still answer a missing token as unknown", async () => {
    const upload = await createUpload();
    const { url } = await CreateReadUrl(await store());
    const tokens = join(getConfig().storagePath, "tokens");
    await fs.rm(tokens, { recursive: true });
    await getTokenManager().initialize();

    assert.equal((await upload()).status, 404);
    assert.equal((await fetch(url)).status, 403);
  });

  it("still report a key whose metadata is not a record as missing", async () => {
    const metadata = join(getConfig().storagePath, "metadata");
    await fs.writeFile(join(metadata, "broken.txt.json"), "{");
    await fs.mkdir(join(metadata, "folder.txt.json"), { recursive: true });

    for (const resourceKey of ["broken.txt", "folder.txt"]) {
      assert.equal(await FileExists(resourceKey), false);
      await assert.rejects(GetFileMetadata(resourceKey), FileNotFoundError);
      assert.equal(await getTokenManager().getFileMetadata(resourceKey), null);
    }
  });
});
