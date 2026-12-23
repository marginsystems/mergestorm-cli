import { BoxApiError, type BoxApi } from "./box-api.js";
import { PackStream, estimatedPackBytes, objectsToSend, snapshotsKnownHere, type PackSource } from "./pack.js";
import { withRetry, type Clock } from "./retry.js";

const WORTH_A_LINE_BYTES = 1_000_000;

export type SyncOptions = {
  api: BoxApi;
  boxId: string;
  source: PackSource;
  clock: Clock;
  signal?: AbortSignal;
  say: (line: string) => void;
};

function megabytes(bytes: number): string {
  return bytes < 10_000_000 ? (bytes / 1_000_000).toFixed(1) : String(Math.round(bytes / 1_000_000));
}

async function sendPack(options: SyncOptions, have: string[], sent: { bytes: number }): Promise<void> {
  const { api, boxId, source, clock, signal } = options;
  const objects = await objectsToSend(source, have, signal);
  const estimate = await estimatedPackBytes(source.root, objects, signal);
  if (estimate >= WORTH_A_LINE_BYTES) options.say(`sending about ${megabytes(estimate)} MB of source`);
  await withRetry(
    async () => {
      const pack = new PackStream(source.root, objects);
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
  const { snapshots } = await withRetry(() => api.state(boxId, signal), { clock, signal });
  const have = await snapshotsKnownHere(source.root, snapshots, signal);
  const sent = { bytes: 0 };
  try {
    if (snapshots.some((snapshot) => snapshot.commit === source.commit)) {
      await withRetry(() => api.sync(boxId, { snapshot: source.commit, head: source.head }, null, signal), { clock, signal });
    } else {
      await sendPack(options, have, sent);
    }
  } catch (error) {
    if (!(error instanceof BoxApiError && error.missingObjects)) throw error;
    await sendPack(options, [], sent);
  }
  return sent.bytes;
}
