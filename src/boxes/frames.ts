export const STATUS_FRAME = 0;
export const STDOUT_FRAME = 1;
export const STDERR_FRAME = 2;

const HEADER_BYTES = 5;
const LARGEST_FRAME_BYTES = 64 * 1024 * 1024;

export type Frame = { type: number; data: Buffer };

export function outputBytes(frame: Frame): number {
  return frame.type === STDOUT_FRAME || frame.type === STDERR_FRAME ? HEADER_BYTES + frame.data.length : 0;
}

export function encodeFrame(type: number, data: Uint8Array): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(data.length, 1);
  return Buffer.concat([header, data]);
}

export class FrameDecoder {
  private rest: Buffer = Buffer.alloc(0);

  push(chunk: Uint8Array): Frame[] {
    this.rest = this.rest.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.rest, chunk]);
    const frames: Frame[] = [];
    let at = 0;
    while (this.rest.length - at >= HEADER_BYTES) {
      const length = this.rest.readUInt32BE(at + 1);
      if (length > LARGEST_FRAME_BYTES) throw new Error("The box sent output in a form this CLI cannot read.");
      const end = at + HEADER_BYTES + length;
      if (this.rest.length < end) break;
      frames.push({ type: this.rest.readUInt8(at), data: this.rest.subarray(at + HEADER_BYTES, end) });
      at = end;
    }
    this.rest = this.rest.subarray(at);
    return frames;
  }
}
