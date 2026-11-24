import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const media = vi.hoisted(() => ({ dir: undefined as string | undefined }));

vi.mock('openclaw/plugin-sdk/media-store', async () => (await import('../../fake/openclaw.js')).mediaStore);
vi.mock('openclaw/plugin-sdk/media-runtime', async () => {
  const fake = await import('../../fake/openclaw.js');
  return { ...fake.mediaRuntime, getMediaDir: () => media.dir ?? fake.FAKE_MEDIA_DIR };
});
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return { ...real, rm: vi.fn(real.rm) };
});

import { freeInbound, openInbound, removeInbound, saveInbound } from '../../../src/inbound/media-store.js';
import { sdk } from '../../fake/openclaw.js';

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
const turn = () => new Promise<void>((done) => setImmediate(done));

function gate(): () => void {
  let open = (): void => {};
  sdk.mediaStreamGate = new Promise<void>((done) => { open = done; });
  return open;
}

function watch(promise: Promise<unknown>): { state: 'pending' | 'done' | 'failed' } {
  const seen: { state: 'pending' | 'done' | 'failed' } = { state: 'pending' };
  promise.then(() => { seen.state = 'done'; }, () => { seen.state = 'failed'; });
  return seen;
}

beforeEach(() => {
  sdk.reset();
  vi.mocked(rm).mockClear();
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
});

afterEach(async () => {
  await turn();
  await turn();
  process.off('unhandledRejection', onUnhandled);
  expect(unhandled).toEqual([]);
});

describe('saveInbound', () => {
  it('saves under inbound with the limit and the cleaned name', async () => {
    const bytes = Uint8Array.of(1, 2, 3);
    const saved = await saveInbound({ bytes, contentType: 'image/png', name: '..\\pics\\cat.png', maxBytes: 4096 });
    expect(sdk.media).toHaveLength(1);
    const call = sdk.media[0];
    expect(call).toMatchObject({ contentType: 'image/png', subdir: 'inbound', maxBytes: 4096, originalFilename: 'cat.png' });
    expect(Buffer.isBuffer(call?.buffer)).toBe(true);
    expect([...(call?.buffer ?? [])]).toEqual([1, 2, 3]);
    expect(saved).toEqual({ path: call?.path });
  });

  it('passes on the refusal of the store', async () => {
    await expect(saveInbound({ bytes: new Uint8Array(8), contentType: 'image/png', name: 'a.png', maxBytes: 4 })).rejects.toThrow();
    expect(sdk.media).toEqual([]);
  });
});

describe('openInbound', () => {
  const open = (maxBytes = 4096) => openInbound({ contentType: 'image/png', name: '..\\pics\\cat.png', maxBytes });

  it('saves the chunks as one file under inbound when it finishes, not before', async () => {
    const writer = open();
    await writer.write(Uint8Array.of(1, 2));
    await writer.write(Uint8Array.of(3));
    await writer.write(Uint8Array.of(4, 5));
    expect(sdk.media).toEqual([]);
    const saved = await writer.finish();
    expect(sdk.media).toHaveLength(1);
    const call = sdk.media[0];
    expect(call).toMatchObject({ contentType: 'image/png', subdir: 'inbound', maxBytes: 4096, originalFilename: 'cat.png' });
    expect([...(call?.buffer ?? [])]).toEqual([1, 2, 3, 4, 5]);
    expect(saved).toEqual({ path: call?.path, contentType: 'image/png' });
    expect(sdk.mediaStreams).toEqual([{ pulled: 3 }]);
  });

  it('leaves the type to the store when it has none', async () => {
    const writer = openInbound({ name: 'site.zip', maxBytes: 16 });
    await writer.write(Uint8Array.of(1));
    const saved = await writer.finish();
    expect(sdk.media[0]?.contentType).toBeUndefined();
    expect(saved).toEqual({ path: sdk.media[0]?.path });
  });

  it('saves an empty file when it finishes with nothing written', async () => {
    const saved = await open().finish();
    expect(sdk.media).toHaveLength(1);
    expect(sdk.media[0]?.buffer.byteLength).toBe(0);
    expect(saved.path).toBe(sdk.media[0]?.path);
  });

  it('does not open the store before the first chunk', () => {
    open();
    expect(sdk.mediaStreams).toEqual([]);
  });

  it('holds a write until the store takes the chunk', async () => {
    const release = gate();
    const writer = open();
    const first = writer.write(Uint8Array.of(1));
    const state = watch(first);
    await turn();
    expect(state.state).toBe('pending');
    expect(sdk.mediaStreams).toEqual([{ pulled: 0 }]);
    release();
    await first;
    await writer.finish();
    expect([...(sdk.media[0]?.buffer ?? [])]).toEqual([1]);
  });

  it('holds a write while the store still has the chunk', async () => {
    let release = gate();
    const writer = open();
    const first = watch(writer.write(Uint8Array.of(1)));
    await turn();
    const again = gate();
    release();
    release = again;
    await turn();
    expect(sdk.mediaStreams).toEqual([{ pulled: 1 }]);
    expect(first.state).toBe('pending');
    release();
    await turn();
    expect(first.state).toBe('done');
    await writer.finish();
  });

  it('takes a second write only after the first', async () => {
    const release = gate();
    const writer = open();
    const order: string[] = [];
    const first = writer.write(Uint8Array.of(1)).then(() => order.push('first'));
    const second = writer.write(Uint8Array.of(2)).then(() => order.push('second'));
    await turn();
    expect(order).toEqual([]);
    expect(sdk.mediaStreams).toEqual([{ pulled: 0 }]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['first', 'second']);
    await writer.finish();
    expect([...(sdk.media[0]?.buffer ?? [])]).toEqual([1, 2]);
  });

  it('finishes after a write that was not awaited', async () => {
    const writer = open();
    void writer.write(Uint8Array.of(1));
    await writer.finish();
    expect([...(sdk.media[0]?.buffer ?? [])]).toEqual([1]);
  });

  it('saves nothing when cancelled before any write', async () => {
    const writer = open();
    await writer.cancel();
    await expect(writer.finish()).rejects.toThrow();
    await expect(writer.write(Uint8Array.of(1))).rejects.toThrow();
    expect(sdk.media).toEqual([]);
    expect(sdk.mediaStreams).toEqual([]);
  });

  it('saves nothing when cancelled after a write', async () => {
    const writer = open();
    await writer.write(Uint8Array.of(1));
    await writer.cancel();
    await expect(writer.finish()).rejects.toThrow();
    expect(sdk.media).toEqual([]);
  });

  it('rejects a pending write when cancelled', async () => {
    const release = gate();
    const writer = open();
    const first = writer.write(Uint8Array.of(1));
    const second = writer.write(Uint8Array.of(2));
    const cancelled = writer.cancel();
    await expect(first).rejects.toThrow();
    await expect(second).rejects.toThrow();
    release();
    await cancelled;
    await expect(writer.finish()).rejects.toThrow();
    expect(sdk.media).toEqual([]);
  });

  it('resolves a cancel only when the store has let go', async () => {
    const release = gate();
    const writer = open();
    writer.write(Uint8Array.of(1)).catch(() => undefined);
    await turn();
    const cancelled = watch(writer.cancel());
    await turn();
    expect(cancelled.state).toBe('pending');
    release();
    await turn();
    expect(cancelled.state).toBe('done');
  });

  it('can be cancelled twice', async () => {
    const writer = open();
    await writer.write(Uint8Array.of(1));
    await writer.cancel();
    await writer.cancel();
    expect(sdk.media).toEqual([]);
  });

  it('keeps a finished file when cancelled afterwards', async () => {
    const writer = open();
    await writer.write(Uint8Array.of(1));
    const saved = await writer.finish();
    await writer.cancel();
    expect(sdk.media).toHaveLength(1);
    expect(rm).not.toHaveBeenCalled();
    await expect(writer.finish()).resolves.toEqual(saved);
  });

  it('removes the file when cancelled while the store saves it', async () => {
    let release = gate();
    const writer = open();
    const finished = writer.finish();
    const state = watch(finished);
    await turn();
    const again = gate();
    release();
    release = again;
    await turn();
    expect(sdk.mediaStreams).toEqual([{ pulled: 0 }]);
    const cancelled = writer.cancel();
    release();
    await cancelled;
    expect(state.state).toBe('failed');
    await expect(finished).rejects.toThrow();
    expect(sdk.media).toHaveLength(1);
    expect(rm).toHaveBeenCalledExactlyOnceWith(sdk.media[0]?.path, { force: true });
  });

  it('removes the file and rejects when the store kept fewer bytes than it took', async () => {
    sdk.mediaStreamRerun = true;
    const writer = open();
    await writer.write(Uint8Array.of(1, 2));
    await writer.write(Uint8Array.of(3));
    const failed = await writer.finish().then(() => undefined, (err: unknown) => err);
    expect(failed).toBeInstanceOf(Error);
    expect((failed as Error).message).toMatch(/0 of 3 bytes/);
    expect(sdk.mediaStreams).toEqual([{ pulled: 2 }]);
    expect(rm).toHaveBeenCalledExactlyOnceWith(sdk.media[0]?.path, { force: true });
    await expect(writer.finish()).rejects.toBe(failed);
    await writer.cancel();
    expect(rm).toHaveBeenCalledOnce();
  });

  it('removes the file and rejects the write when the store saves before the file ended', async () => {
    sdk.mediaStreamStopAfter = 1;
    const writer = open();
    const failed = await writer.write(Uint8Array.of(1, 2)).then(() => undefined, (err: unknown) => err);
    expect(failed).toBeInstanceOf(Error);
    expect((failed as Error).message).toMatch(/before the file ended/);
    await writer.cancel();
    expect(sdk.media).toHaveLength(1);
    expect(rm).toHaveBeenCalledExactlyOnceWith(sdk.media[0]?.path, { force: true });
    await expect(writer.finish()).rejects.toBe(failed);
  });

  it('rejects the pending write with the error of the store', async () => {
    const writer = open(4);
    await writer.write(new Uint8Array(3));
    const failed = await writer.write(new Uint8Array(2)).then(() => undefined, (err: unknown) => err);
    expect(failed).toBeInstanceOf(Error);
    expect((failed as Error).message).toMatch(/exceeds/);
    await expect(writer.write(Uint8Array.of(1))).rejects.toBe(failed);
    await expect(writer.finish()).rejects.toBe(failed);
    await writer.cancel();
    expect(sdk.media).toEqual([]);
  });

  it('refuses a write after it finished', async () => {
    const writer = open();
    await writer.finish();
    await expect(writer.write(Uint8Array.of(1))).rejects.toThrow();
    expect(sdk.media).toHaveLength(1);
  });
});

describe('removeInbound', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oscar-remove-'));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('removes the file and takes a missing path', async () => {
    const path = join(dir, 'site.zip');
    writeFileSync(path, 'PK');
    await removeInbound(path);
    expect(existsSync(path)).toBe(false);
    await expect(removeInbound(path)).resolves.toBeUndefined();
    expect(existsSync(dir)).toBe(true);
  });
});

describe('freeInbound', () => {
  afterEach(() => {
    if (media.dir !== undefined) rmSync(media.dir, { recursive: true, force: true });
    media.dir = undefined;
  });

  it('gives nothing for a media folder that is not there', async () => {
    await expect(freeInbound()).resolves.toBeUndefined();
  });

  it('reads the folder above when the media folder is not there yet', async () => {
    const state = mkdtempSync(join(tmpdir(), 'oscar-free-'));
    media.dir = join(state, 'media');
    const free = await freeInbound();
    rmSync(state, { recursive: true, force: true });
    expect(Number.isSafeInteger(free)).toBe(true);
    expect(free).toBeGreaterThan(0);
  });

  it('gives the free bytes of the volume the media folder is on', async () => {
    media.dir = mkdtempSync(join(tmpdir(), 'oscar-free-'));
    const free = await freeInbound();
    expect(Number.isSafeInteger(free)).toBe(true);
    expect(free).toBeGreaterThan(0);
  });
});
