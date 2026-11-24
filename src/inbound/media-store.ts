import { rm, statfs } from 'node:fs/promises';
import { dirname } from 'node:path';
import { getMediaDir } from 'openclaw/plugin-sdk/media-runtime';
import { saveMediaBuffer, saveMediaStream } from 'openclaw/plugin-sdk/media-store';
import { baseName } from './sniff.js';

export type SavedInbound = { path: string; contentType?: string };

export type InboundWriter = {
  // Resolves when the store has taken the chunk. Rejects when the store failed or the writer was cancelled.
  write(chunk: Uint8Array): Promise<void>;
  finish(): Promise<SavedInbound>;
  // Makes the stream throw, so the store drops its temp file. Safe to call twice and after finish.
  cancel(): Promise<void>;
};

type Held = { chunk: Uint8Array; taken: () => void; refused: (err: Error) => void };

const quiet = (): void => {};

export async function saveInbound(p: { bytes: Uint8Array; contentType: string; name: string; maxBytes: number }): Promise<{ path: string }> {
  const saved = await saveMediaBuffer(Buffer.from(p.bytes), p.contentType, 'inbound', p.maxBytes, baseName(p.name));
  return { path: saved.path };
}

export function openInbound(p: { contentType?: string; name: string; maxBytes: number }): InboundWriter {
  let held: Held | undefined;
  let wake = quiet;
  let ended = false;
  let given = 0;
  let failure: Error | undefined;
  let save: ReturnType<typeof saveMediaStream> | undefined;
  let early: Promise<void> | undefined;
  let result: Promise<SavedInbound> | undefined;
  let queue: Promise<void> = Promise.resolve();

  const fail = (err: unknown): void => {
    failure ??= err instanceof Error ? err : new Error(String(err));
    held?.refused(failure);
    held = undefined;
    wake();
  };

  async function* feed(): AsyncGenerator<Uint8Array> {
    for (;;) {
      while (!held && !ended && !failure) await new Promise<void>((next) => { wake = next; });
      if (failure) throw failure;
      if (!held) return;
      const giving = held;
      yield giving.chunk;
      // The store asks again only after it wrote the chunk.
      if (held !== giving) throw failure;
      held = undefined;
      given += giving.chunk.byteLength;
      giving.taken();
    }
  }

  const start = (): ReturnType<typeof saveMediaStream> => {
    if (!save) {
      save = saveMediaStream(feed(), p.contentType, 'inbound', p.maxBytes, baseName(p.name));
      early = save.then(async (saved) => {
        if (ended) return;
        // The store saved a file it had not read to the end.
        fail(new Error('The store saved the file before the file ended'));
        await removeInbound(saved.path).catch(quiet);
      }, fail);
    }
    return save;
  };

  const put = (chunk: Uint8Array): Promise<void> => {
    if (failure) return Promise.reject(failure);
    if (ended) return Promise.reject(new Error('The file is already finished'));
    const taken = new Promise<void>((resolve, reject) => { held = { chunk, taken: resolve, refused: reject }; });
    wake();
    void start();
    return taken;
  };

  const close = async (): Promise<SavedInbound> => {
    if (failure) throw failure;
    ended = true;
    wake();
    const saved = await start();
    if (!failure && saved.size !== given) failure = new Error(`The store kept ${saved.size} of ${given} bytes`);
    // Cancelled too late for the store to drop the file, or the file is short.
    if (failure) {
      await removeInbound(saved.path);
      throw failure;
    }
    return { path: saved.path, ...(saved.contentType ? { contentType: saved.contentType } : {}) };
  };

  return {
    write(chunk) {
      const turn = queue.then(() => put(chunk));
      queue = turn.then(quiet, quiet);
      return turn;
    },
    finish() {
      result ??= queue.then(close);
      return result;
    },
    async cancel() {
      fail(new Error('The file was cancelled'));
      await early;
      await result?.then(quiet, quiet);
    },
  };
}

export async function removeInbound(path: string): Promise<void> {
  await rm(path, { force: true });
}

// The free bytes of the volume the media folder is on. Undefined when they cannot be read.
export async function freeInbound(): Promise<number | undefined> {
  const media = getMediaDir();
  // The host makes the media folder on its first save, so the folder above stands in until then.
  for (const dir of [media, dirname(media)]) {
    try {
      const stats = await statfs(dir);
      return stats.bavail * stats.bsize;
    } catch {
      // try the next one
    }
  }
  return undefined;
}
