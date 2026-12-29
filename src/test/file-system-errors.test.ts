import { join } from "node:path";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { mock } from "node:test";
import {
  CreateReadUrl,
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
