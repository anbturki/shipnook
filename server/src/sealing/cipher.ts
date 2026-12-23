import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const CIPHER = "aes-256-gcm";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const LENGTH_BYTES = 4;

/** Each part carries its length, so no two lists of parts give the same bytes. */
function boundBytes(parts: readonly string[]): Buffer {
  const chunks = parts.flatMap((part) => {
    const bytes = Buffer.from(part, "utf8");
    const length = Buffer.alloc(LENGTH_BYTES);
    length.writeUInt32BE(bytes.length);
    return [length, bytes];
  });
  return Buffer.concat(chunks);
}

/** `nonce || ciphertext || tag`, which opens only with the same `boundTo`. */
export function seal(
  key: Uint8Array,
  plain: Uint8Array,
  boundTo: readonly string[],
): Buffer {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(CIPHER, key, nonce, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(boundBytes(boundTo));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([nonce, body, cipher.getAuthTag()]);
}

/** Throws when the bytes were changed, moved or sealed with another key. */
export function open(
  key: Uint8Array,
  sealed: Uint8Array,
  boundTo: readonly string[],
): Buffer {
  if (sealed.length < NONCE_BYTES + TAG_BYTES) {
    throw new Error("a sealed value is too short");
  }
  const tagStart = sealed.length - TAG_BYTES;
  const decipher = createDecipheriv(
    CIPHER,
    key,
    sealed.subarray(0, NONCE_BYTES),
    { authTagLength: TAG_BYTES },
  );
  decipher.setAAD(boundBytes(boundTo));
  decipher.setAuthTag(sealed.subarray(tagStart));
  const body = sealed.subarray(NONCE_BYTES, tagStart);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}
