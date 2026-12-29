import { UploadValidationError } from "@antelopejs/interface-file-storage";

export type UploadBody = Uint8Array | AsyncIterable<Uint8Array>;

function sizeMismatch(): UploadValidationError {
  return new UploadValidationError("Body size mismatch", "SIZE_EXCEEDED");
}

export async function* exactSizeChunks(
  body: UploadBody,
  size: number,
): AsyncGenerator<Uint8Array> {
  let received = 0;
  for await (const chunk of body instanceof Uint8Array ? [body] : body) {
    received += chunk.byteLength;
    if (received > size) throw sizeMismatch();
    yield chunk;
  }
  if (received !== size) throw sizeMismatch();
}
