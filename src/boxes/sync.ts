import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { mergestormHome } from "../config.js";
import { rejectOnAbort } from "../limited-fetch.js";
import { BoxApiError, MAX_TRANSFER_BYTES, type BoxApi } from "./box-api.js";
import { PackStream, estimatedPackBytes, objectsToSend, snapshotsKnownHere, type PackSource } from "./pack.js";
import { withRetry, type Clock } from "./retry.js";

const WORTH_A_LINE_BYTES = 1_000_000;
const MAX_HINT_BLOBS = 2048;
const MAX_HINT_BYTES = (MAX_HINT_BLOBS + 2) * 65;

export type SyncOptions = {
  api: BoxApi;
  boxId: string;
  source: PackSource;
  clock: Clock;
  signal?: AbortSignal;
  say: (line: string) => void;
  maxBytes?: number;
};

function megabytes(bytes: number): string {
  return bytes < 10_000_000 ? (bytes / 1_000_000).toFixed(1) : String(Math.round(bytes / 1_000_000));
}

function hintLocation({ boxId, source }: SyncOptions) {
  const key = createHash("sha256").update(source.root).update("\0").update(boxId).digest("hex");
  const slot = Number.parseInt(key.slice(0, 2), 16) % 64;
  return { key, file: path.join(mergestormHome(), "upload-hints", String(slot)) };
}

async function knownUploads(options: SyncOptions, commits: Set<string>): Promise<Set<string> | undefined> {
  if (!commits.size || !options.source.changedBlobs.length) return;
  const { key, file } = hintLocation(options);
  const info = await stat(file);
  if (!info.isFile() || info.size > MAX_HINT_BYTES) return;
  const [savedKey, snapshot, ...blobs] = (await readFile(file, "utf8")).split("\n");
  if (key !== savedKey || !snapshot || !commits.has(snapshot)) return;
  const uploaded = new Set(blobs);
  return new Set(options.source.changedBlobs.filter((id) => uploaded.has(id)));
}

async function rememberUpload(options: SyncOptions): Promise<void> {
  const { changedBlobs, commit } = options.source;
  if (!changedBlobs.length) return;
  const { key, file } = hintLocation(options);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const draft = `${file}.${randomUUID()}`;
  try {
    await writeFile(draft, [key, commit, ...changedBlobs.slice(0, MAX_HINT_BLOBS)].join("\n"), { flag: "wx", mode: 0o600 });
    await rename(draft, file);
  } finally {
    await rm(draft, { force: true });
  }
}

async function checkPackSize(pack: PackStream, signal?: AbortSignal): Promise<void> {
  const read = async () => {
    for await (const _ of pack);
  };
  try {
    await (signal ? rejectOnAbort(signal, read()) : read());
  } finally {
    pack.close();
  }
}

async function sendPack(options: SyncOptions, have: string[], sent: { bytes: number }, knownBlobs?: Set<string>): Promise<void> {
  const { api, boxId, source, clock, signal, maxBytes = MAX_TRANSFER_BYTES } = options;
  const objects = await objectsToSend(source, have, signal, knownBlobs);
  const estimate = await estimatedPackBytes(source, objects, signal);
  if (estimate > maxBytes) {
    options.say(`checking whether about ${megabytes(estimate)} MB of source fits into one upload`);
    await checkPackSize(new PackStream(source, objects, maxBytes), signal);
  }
  if (estimate >= WORTH_A_LINE_BYTES) options.say(`sending about ${megabytes(estimate)} MB of source`);
  await withRetry(
    async () => {
      const pack = new PackStream(source, objects, maxBytes);
      try {
        await api.sync(boxId, { snapshot: source.commit, head: source.head }, pack, signal);
      } catch (error) {
        throw pack.failure ?? error;
      } finally {
        pack.close();
        sent.bytes += pack.bytes;
      }
    },
    { clock, signal },
  );
}

export async function syncSource(options: SyncOptions): Promise<number> {
  const { api, boxId, source, clock, signal } = options;
  const { snapshots, card } = await withRetry(() => api.state(boxId, signal), { clock, signal });
  if (card) options.say(`GPU: ${card}`);
  const commits = new Set(snapshots.map(({ commit }) => commit));
  const sent = { bytes: 0 };
  try {
    if (commits.has(source.commit)) {
      await withRetry(() => api.sync(boxId, { snapshot: source.commit, head: source.head }, null, signal), { clock, signal });
    } else {
      const have = await snapshotsKnownHere(source, snapshots, signal);
      const bases = have.length === 0 && snapshots.length > 0 ? [source.head] : have;
      const knownBlobs = await knownUploads(options, commits).catch(() => undefined);
      await sendPack(options, bases, sent, knownBlobs);
    }
  } catch (error) {
    if (!(error instanceof BoxApiError && error.missingObjects)) throw error;
    await sendPack(options, [], sent);
  }
  await rememberUpload(options).catch(() => {});
  return sent.bytes;
}
