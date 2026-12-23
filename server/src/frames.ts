/** Output as the Docker Engine frames it (`ContainerAttach`, "Stream format"): one byte of kind, three of zero, a 32-bit length, the bytes. The kinds from 16 are ours. */
export const FRAME_KIND = {
  stdout: 1,
  stderr: 2,
  exit: 16,
  error: 17,
} as const;
export type FrameKind = (typeof FRAME_KIND)[keyof typeof FRAME_KIND];

const KINDS = Object.values(FRAME_KIND);
const HEADER_BYTES = 8;
const LENGTH_OFFSET = 4;

export type Frame =
  | {
      readonly kind: typeof FRAME_KIND.stdout | typeof FRAME_KIND.stderr;
      readonly bytes: Buffer;
    }
  | { readonly kind: typeof FRAME_KIND.exit; readonly exitCode: number | null };

export interface RawFrame {
  readonly kind: FrameKind;
  readonly bytes: Buffer;
}

export function encodeFrame(kind: FrameKind, bytes: Buffer): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt8(kind, 0);
  header.writeUInt32BE(bytes.length, LENGTH_OFFSET);
  return Buffer.concat([header, bytes]);
}

function kindOf(byte: number): FrameKind {
  const kind = KINDS.find((known) => known === byte);
  if (kind === undefined) throw new Error(`Unknown frame kind ${byte}`);
  return kind;
}

/** Hands on a long frame in pieces, so its declared length never sizes a buffer. */
export async function* readFrames(
  source: AsyncIterable<Uint8Array>,
): AsyncGenerator<RawFrame> {
  let held: Buffer = Buffer.alloc(0);
  let kind: FrameKind = FRAME_KIND.stdout;
  let remaining = 0;
  for await (const chunk of source) {
    held = Buffer.concat([held, chunk]);
    while (held.length > 0) {
      if (remaining === 0) {
        if (held.length < HEADER_BYTES) break;
        kind = kindOf(held.readUInt8(0));
        remaining = held.readUInt32BE(LENGTH_OFFSET);
        held = held.subarray(HEADER_BYTES);
        continue;
      }
      const bytes = held.subarray(0, remaining);
      held = held.subarray(bytes.length);
      remaining -= bytes.length;
      yield { kind, bytes };
    }
  }
}
