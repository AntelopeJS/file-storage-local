import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { STAGING_PREFIX } from "@antelopejs/interface-file-storage";

import { pathExists } from "../storage/publication";
import { TokenManager } from "../storage/token-manager";
import {
  asPlatform,
  permissionError,
  PosixPlatform,
  WindowsPlatform,
} from "./platform";

const Moved = "moved-body";
const Replaced = "replaced-body";
const Mime = "text/plain";
const Lifetime = 60_000;
const ReadOnlyOpenMode = "r";
const FinalKey = "moved.txt";
const StageKey = `${STAGING_PREFIX}${FinalKey}`;
let root: string;
let manager: TokenManager;

async function seedDestination(): Promise<string> {
  const token = await manager.createUploadToken({
    resourceKey: StageKey,
    mimetype: Mime,
    size: Moved.length,
    expiresAt: Date.now() + Lifetime,
  });
  await manager.saveUpload(token.token, Buffer.from(Moved));
  const destination = manager.getFilePath(FinalKey);
  await fs.writeFile(destination, Replaced);
  return destination;
}

async function withRenameBlockedByDestination(
  run: () => Promise<void>,
): Promise<void> {
  const originalRename = fs.rename;
  const blockOccupiedDestination = async (
    ...args: Parameters<typeof fs.rename>
  ): Promise<void> => {
    if (await pathExists(String(args[1]))) throw permissionError("rename");
    return originalRename(...args);
  };
  fs.rename = blockOccupiedDestination;
  try {
    await run();
  } finally {
    fs.rename = originalRename;
  }
}

async function withFailingMetadata(
  call: "writeFile" | "rename",
  run: () => Promise<void>,
): Promise<void> {
  const { writeFile, rename } = fs;
  let armed = true;
  const failOnce = () => {
    if (!armed) return;
    armed = false;
    throw permissionError(call);
  };
  fs.writeFile = async (...args) => {
    if (call === "writeFile") failOnce();
    return writeFile(...args);
  };
  fs.rename = async (from, to) => {
    if (call === "rename" && String(to).endsWith(".json")) failOnce();
    return rename(from, to);
  };
  try {
    await run();
  } finally {
    fs.writeFile = writeFile;
    fs.rename = rename;
  }
}

describe("moving files over an existing destination", () => {
  beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), "local-move-"));
    manager = new TokenManager(root);
    await manager.initialize();
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("replaces a destination that a download still holds open", async () => {
    const destination = await seedDestination();
    const download = await fs.open(destination, ReadOnlyOpenMode);
    try {
      await manager.moveFile(StageKey, FinalKey);
    } finally {
      await download.close();
    }
    assert.equal(await fs.readFile(destination, "utf8"), Moved);
    assert.equal(await manager.fileExists(StageKey), false);
  });

  it("replaces a destination Windows refuses to rename over", async () => {
    const destination = await seedDestination();
    await asPlatform(WindowsPlatform, () =>
      withRenameBlockedByDestination(() =>
        manager.moveFile(StageKey, FinalKey),
      ),
    );
    assert.equal(await fs.readFile(destination, "utf8"), Moved);
  });

  it("keeps a file moved to another spelling of its own key", async () => {
    await seedDestination();
    await manager.moveFile(StageKey, "folder/kept.txt");

    await manager.moveFile("folder/kept.txt", "folder//kept.txt");

    for (const key of ["folder/kept.txt", "folder//kept.txt"])
      assert.equal((await manager.getFileMetadata(key))?.size, Moved.length);
    assert.equal(
      await fs.readFile(manager.getFilePath("folder/kept.txt"), "utf8"),
      Moved,
    );
  });

  it("keeps the bytes of a file moved to the place they are already stored", async () => {
    const token = await manager.createUploadToken({
      resourceKey: "kept.txt",
      path: "folder",
      mimetype: Mime,
      size: Moved.length,
      expiresAt: Date.now() + Lifetime,
    });
    await manager.saveUpload(token.token, Buffer.from(Moved));

    await manager.moveFile("kept.txt", "folder/kept.txt");

    assert.equal(await manager.getFileMetadata("kept.txt"), null);
    assert.equal(
      (await manager.getFileMetadata("folder/kept.txt"))?.size,
      Moved.length,
    );
  });

  for (const call of ["writeFile", "rename"] as const) {
    it(`keeps the source when the metadata ${call} fails, and completes a retry`, async () => {
      await seedDestination();
      await assert.rejects(
        withFailingMetadata(call, () => manager.moveFile(StageKey, "new.txt")),
        { code: "EPERM" },
      );
      assert.equal(
        (await manager.getFileMetadata(StageKey))?.size,
        Moved.length,
      );

      await manager.moveFile(StageKey, "new.txt");

      assert.equal(
        (await manager.getFileMetadata("new.txt"))?.size,
        Moved.length,
      );
      assert.equal(
        await fs.readFile(manager.getFilePath("new.txt"), "utf8"),
        Moved,
      );
      assert.equal(await manager.fileExists(StageKey), false);
    });
  }

  it("keeps rename failures fatal on posix platforms", async () => {
    const destination = await seedDestination();
    await asPlatform(PosixPlatform, () =>
      withRenameBlockedByDestination(() =>
        assert.rejects(manager.moveFile(StageKey, FinalKey), {
          code: "EPERM",
        }),
      ),
    );
    assert.equal(await fs.readFile(destination, "utf8"), Replaced);
  });
});
