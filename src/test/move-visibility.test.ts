import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import {
  CreateReadUrl,
  DeleteFile,
  MoveFile,
  type Visibility,
  WriteFile,
} from "@antelopejs/interface-file-storage";

import { permissionError } from "./platform";
import { getConfig, getTokenManager } from "../index";

const PublicContent = Buffer.from("public bytes");
const PrivateContent = Buffer.from("secret bytes");
const created: string[] = [];

async function store(content: Buffer, visibility: Visibility): Promise<string> {
  const { resourceKey } = await WriteFile(
    {
      filename: "file.txt",
      mimetype: "text/plain",
      size: content.length,
      visibility,
    },
    content,
  );
  created.push(resourceKey);
  return resourceKey;
}

function getUnsigned(resourceKey: string): Promise<Response> {
  return fetch(
    `${getConfig().baseUrl}/file-storage/files/${encodeURIComponent(resourceKey)}`,
  );
}

async function assertPrivate(resourceKey: string): Promise<void> {
  assert.equal((await getUnsigned(resourceKey)).status, 403);
  const { url } = await CreateReadUrl(resourceKey);
  assert.equal(await (await fetch(url)).text(), PrivateContent.toString());
}

describe("the visibility of a private file moved over a public one", () => {
  afterEach(async () => {
    await Promise.all(created.splice(0).map((key) => DeleteFile(key)));
  });

  it("follows the moved file", async () => {
    const source = await store(PrivateContent, "private");
    const destination = await store(PublicContent, "public");

    await MoveFile(source, destination);

    await assertPrivate(destination);
  });

  it("does not stay public when the move stops before its metadata", async () => {
    const source = await store(PrivateContent, "private");
    const destination = await store(PublicContent, "public");
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (String(to).endsWith(`${destination}.json`))
        throw permissionError("rename");
      return rename(from, to);
    };
    try {
      await assert.rejects(MoveFile(source, destination), { code: "EPERM" });
    } finally {
      fs.rename = rename;
    }

    assert.equal((await getUnsigned(destination)).status, 404);
    await MoveFile(source, destination);
    await assertPrivate(destination);
  });

  it("applies to a download that read the public metadata before the move", async () => {
    const source = await store(PrivateContent, "private");
    const destination = await store(PublicContent, "public");
    const downloaded = getTokenManager().getFilePath(destination);
    const open = fs.open;
    let moved = false;
    fs.open = async (path, ...rest) => {
      if (String(path) === downloaded && !moved) {
        moved = true;
        await MoveFile(source, destination);
      }
      return open(path, ...rest);
    };
    try {
      const response = await getUnsigned(destination);
      assert.equal(moved, true);
      assert.notEqual(await response.text(), PrivateContent.toString());
      assert.equal(response.status, 404);
    } finally {
      fs.open = open;
    }
    await assertPrivate(destination);
  });
});
