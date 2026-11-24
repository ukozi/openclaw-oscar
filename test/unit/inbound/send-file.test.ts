import { describe, expect, it } from 'vitest';
import { FILES_LIMITS, Slots, deadlineMs } from '../../../src/inbound/media-gate.js';
import type { MediaEvent, Refusal } from '../../../src/inbound/media-gate.js';
import type { InboundWriter } from '../../../src/inbound/media-store.js';
import { createSendFileIntake } from '../../../src/inbound/send-file.js';
import type { FileOfferEvent, FileSink, OscarEvents, TransferEvent } from '../../../src/oscar/index.js';
import { flush, manualTimers } from '../rooms-fixtures.js';

const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4);
const PDF = text('%PDF-1.7\n1 0 obj\n');
const NOTES = text('# Notes\n\nBring the cake.\n');
const BINARY = Uint8Array.of(0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00);
const TOOL = Uint8Array.of(0x4d, 0x5a, 0x90, 0x00);
const SCRIPT = text('#!/bin/sh\necho hello\n');
const LONG = text('The cake is in the kitchen, on the top shelf, behind the tea.\n');
const MB = 1024 * 1024;
const GB = 1024 * MB;

type Handler = (payload: unknown) => void;
type Sent = { name: string; bytes: Uint8Array };
type Opened = { contentType?: string; name: string; maxBytes: number; chunks: Uint8Array[]; cancels: number; path?: string };

const joined = (o: Opened | undefined): Uint8Array => new Uint8Array(Buffer.concat(o?.chunks ?? []));

function setup(sec: Record<string, unknown> = {}) {
  const handlers = new Map<string, Set<Handler>>();
  const calls: string[] = [];
  const sinks = new Map<string, FileSink>();
  const fail: { accept?: unknown; cancel?: unknown } = {};
  const session = {
    on(event: string, fn: Handler) {
      const set = handlers.get(event) ?? new Set<Handler>();
      set.add(fn);
      handlers.set(event, set);
      return () => {
        set.delete(fn);
      };
    },
    async acceptFileOffer(id: string, sink: FileSink) {
      calls.push(`accept ${id}`);
      if (fail.accept !== undefined) throw fail.accept;
      sinks.set(id, sink);
    },
    async declineFileOffer(id: string) {
      calls.push(`decline ${id}`);
    },
    async cancelTransfer(id: string) {
      calls.push(`cancel ${id}`);
      if (fail.cancel !== undefined) throw fail.cancel;
    },
  };
  const emit = <E extends keyof OscarEvents>(event: E, payload: OscarEvents[E]): void => {
    for (const fn of [...(handlers.get(event) ?? [])]) fn(payload);
  };
  const clock = manualTimers();
  const slots = new Slots();
  const delivered: MediaEvent[] = [];
  const refused: { to: string; why: Refusal; maxBytes?: number }[] = [];
  const strangers: { name: string; display: string }[] = [];
  const opened: Opened[] = [];
  const removed: string[] = [];
  const armed: number[] = [];
  const warnings: string[] = [];
  const infos: string[] = [];
  const warned: { msg: string; data?: Record<string, unknown> }[] = [];
  let paths = 0;
  // Like the store: a file has a path only after finish, and none once it is cancelled.
  const open = (p: { contentType?: string; name: string; maxBytes: number }): InboundWriter => {
    const file: Opened = { ...p, chunks: [], cancels: 0 };
    opened.push(file);
    let over: Error | undefined;
    return {
      write: async (chunk) => {
        if (over) throw over;
        if (state.writeError !== undefined) throw state.writeError;
        await state.writeGate;
        file.chunks.push(chunk.slice());
      },
      finish: async () => {
        if (over) throw over;
        if (state.saveError !== undefined) throw state.saveError;
        await state.finishGate;
        paths += 1;
        file.path = `/media/inbound/${paths}`;
        return { path: file.path, ...(state.detected !== undefined ? { contentType: state.detected } : {}) };
      },
      cancel: async () => {
        file.cancels += 1;
        if (file.path === undefined) over ??= new Error('The file was cancelled');
      },
    };
  };
  const saved = (): { contentType?: string; name: string; maxBytes: number; size: number }[] =>
    opened.filter((o) => o.path !== undefined).map((o) => ({ contentType: o.contentType, name: o.name, maxBytes: o.maxBytes, size: joined(o).byteLength }));
  const state = {
    cfg: { channels: { oscar: { owners: ['alice'], allowFrom: ['bob'], files: { sendFile: true }, chain: { roster: [{ screenName: 'botone' }, { screenName: 'bottwo' }] }, ...sec } } } as unknown,
    admit: true,
    saveError: undefined as unknown,
    writeError: undefined as unknown,
    removeError: undefined as unknown,
    finishGate: undefined as Promise<void> | undefined,
    writeGate: undefined as Promise<void> | undefined,
    admitGate: undefined as Promise<void> | undefined,
    free: 1024 * GB as number | undefined,
    freeGate: undefined as Promise<void> | undefined,
    detected: undefined as string | undefined,
  };
  const timers = {
    setTimeout: ((fn: () => void, ms?: number) => {
      armed.push(ms ?? 0);
      return clock.timers.setTimeout(fn, ms);
    }) as unknown as typeof setTimeout,
    clearTimeout: clock.timers.clearTimeout,
  };
  const intake = createSendFileIntake(session as never, {
    self: () => 'BotOne',
    getCfg: () => state.cfg,
    now: clock.now,
    timers,
    log: {
      debug() {},
      info: (msg: string) => void infos.push(msg),
      warn: (msg: string, data?: Record<string, unknown>) => {
        warnings.push(msg);
        warned.push({ msg, ...(data ? { data } : {}) });
      },
      error() {},
    },
    slots,
    admit: async () => {
      await state.admitGate;
      return state.admit;
    },
    open,
    remove: async (path) => {
      if (state.removeError !== undefined) throw state.removeError;
      removed.push(path);
    },
    free: async () => {
      await state.freeGate;
      return state.free;
    },
    deliver: (ev) => void delivered.push(ev),
    refuse: (to, why, maxBytes) => void refused.push({ to, why, ...(maxBytes !== undefined ? { maxBytes } : {}) }),
    stranger: (name, display) => void strangers.push({ name, display }),
  });
  const offer = async (from: string, over: Partial<FileOfferEvent> = {}): Promise<string> => {
    const name = from.toLowerCase().replace(/ /g, '');
    const id = over.id ?? `${name}-1`;
    emit('fileOffer', { id, from: name, fromDisplay: from, count: 1, totalBytes: 100, name: 'notes.md', folder: false, ...over });
    await intake.idle();
    return id;
  };
  const sinkOf = (id: string): FileSink => {
    const sink = sinks.get(id);
    if (!sink) throw new Error(`no sink for ${id}`);
    return sink;
  };
  // Runs the sink as the session does: a rejection stops the transfer.
  const feed = async (id: string, files: Sent[], declared?: number): Promise<'ok' | Error> => {
    let index = 0;
    for (const file of files) {
      try {
        const writer = await sinkOf(id).begin({ name: file.name, bytes: declared ?? file.bytes.byteLength, modifiedAt: 0, index, count: files.length });
        try {
          for (let at = 0; at < file.bytes.byteLength; at += 7) await writer.write(file.bytes.subarray(at, at + 7));
          await writer.finish();
        } catch (err) {
          await writer.abort();
          throw err;
        }
      } catch (err) {
        return err as Error;
      }
      index += 1;
    }
    return 'ok';
  };
  const transfer = async (id: string, peer: string, over: Partial<TransferEvent> = {}): Promise<void> => {
    emit('transfer', { id, peer, direction: 'in', state: 'done', index: 0, bytesDone: 0, ...over });
    await intake.idle();
  };
  // The whole way: the offer, the files, the end and the wait after it.
  const receive = async (from: string, files: Sent[], over: Partial<FileOfferEvent> = {}): Promise<string> => {
    const total = files.reduce((sum, f) => sum + f.bytes.byteLength, 0);
    const id = await offer(from, { count: files.length, totalBytes: total, name: files[0]?.name ?? '', ...over });
    await feed(id, files);
    await transfer(id, from.toLowerCase());
    await quiet();
    return id;
  };
  const pass = async (ms: number): Promise<void> => {
    clock.advance(ms);
    await flush();
    await intake.idle();
  };
  const quiet = (): Promise<void> => pass(FILES_LIMITS.quietMs);
  return { session, emit, calls, sinks, fail, clock, slots, delivered, refused, strangers, opened, removed, armed, saved, warnings, infos, warned, state, intake, offer, feed, transfer, receive, sinkOf, pass, quiet };
}

describe('Send File intake', () => {
  it("accepts an owner's text file and delivers it as a document", async () => {
    const s = setup();
    const id = await s.offer('Alice', { name: 'list.txt', totalBytes: NOTES.byteLength });
    expect(s.calls).toEqual([`accept ${id}`]);
    expect(s.slots.active()).toBe(1);
    await s.transfer(id, 'alice', { state: 'transferring' });
    expect(await s.feed(id, [{ name: 'list.txt', bytes: NOTES }])).toBe('ok');
    expect(s.delivered).toEqual([]);
    await s.transfer(id, 'alice', { state: 'done', bytesDone: NOTES.byteLength });
    expect(s.delivered).toEqual([]);
    await s.quiet();
    expect(s.saved()).toEqual([{ contentType: 'text/plain', name: 'list.txt', maxBytes: NOTES.byteLength, size: NOTES.byteLength }]);
    expect(joined(s.opened[0])).toEqual(NOTES);
    expect(s.removed).toEqual([]);
    expect(s.delivered).toEqual([
      {
        from: 'alice',
        fromDisplay: 'Alice',
        text: '',
        media: [{ path: '/media/inbound/1', contentType: 'text/plain', kind: 'document', name: 'list.txt', bytes: NOTES.byteLength, via: 'send-file', attach: true }],
        held: true,
      },
    ]);
    expect(s.refused).toEqual([]);
    expect(s.strangers).toEqual([]);
    expect(s.slots.active()).toBe(0);
    expect(s.clock.pending()).toBe(0);
  });

  it('accepts a Markdown file with the extension .md and one with no extension', async () => {
    const s = setup();
    await s.receive('Bob', [
      { name: 'notes.md', bytes: NOTES },
      { name: 'README', bytes: NOTES },
      { name: 'plan.markdown', bytes: NOTES },
    ]);
    expect(s.refused).toEqual([]);
    expect(s.delivered).toHaveLength(1);
    expect(s.delivered[0]?.from).toBe('bob');
    expect(s.delivered[0]?.media.map((m) => [m.name, m.contentType, m.kind])).toEqual([
      ['notes.md', 'text/markdown', 'document'],
      ['README', 'text/plain', 'document'],
      ['plan.markdown', 'text/markdown', 'document'],
    ]);
  });

  it('accepts text whatever its extension says', async () => {
    const s = setup();
    await s.receive('Alice', [
      { name: 'build.log', bytes: NOTES },
      { name: 'data.csv', bytes: text('a,b\n1,2\n') },
      { name: 'odd.xyz', bytes: NOTES },
    ]);
    expect(s.refused).toEqual([]);
    expect(s.delivered[0]?.media.map((m) => [m.name, m.contentType])).toEqual([
      ['build.log', 'text/plain'],
      ['data.csv', 'text/csv'],
      ['odd.xyz', 'text/plain'],
    ]);
  });

  it('accepts an image and a PDF', async () => {
    const s = setup();
    await s.receive('Alice', [
      { name: 'C:\\pics\\cat.png', bytes: PNG },
      { name: 'paper.pdf', bytes: PDF },
    ]);
    expect(s.refused).toEqual([]);
    expect(s.delivered[0]?.media.map((m) => [m.name, m.contentType, m.kind])).toEqual([
      ['cat.png', 'image/png', 'image'],
      ['paper.pdf', 'application/pdf', 'document'],
    ]);
  });

  it('sends a stranger nothing and reports the attempt', async () => {
    const s = setup();
    await s.offer('Mallory');
    expect(s.calls).toEqual([]);
    expect(s.strangers).toEqual([{ name: 'mallory', display: 'Mallory' }]);
    expect(s.refused).toEqual([]);
    expect(s.slots.active()).toBe(0);
    expect(s.clock.pending()).toBe(0);
    expect(s.sinks.size).toBe(0);
  });

  it('sends a stranger nothing under dmPolicy open, and nothing for a folder from a stranger', async () => {
    const s = setup({ dmPolicy: 'open', dangerouslyAllowOpenDm: true });
    await s.offer('Mallory', { folder: true, count: 9 });
    expect(s.calls).toEqual([]);
    expect(s.strangers).toHaveLength(1);
    expect(s.refused).toEqual([]);
  });

  it('sends nothing to a teammate bot or a person the host does not admit, with no notice', async () => {
    const s = setup();
    await s.offer('BotTwo');
    s.state.admit = false;
    await s.offer('Bob');
    expect(s.calls).toEqual([]);
    expect(s.strangers).toEqual([]);
    expect(s.refused).toEqual([]);
  });

  it('while the setting is off, declines an allowed sender and sends a stranger nothing', async () => {
    const s = setup({ files: { sendFile: false, directIm: true } });
    const a = await s.offer('Alice');
    await s.offer('Mallory');
    expect(s.calls).toEqual([`decline ${a}`]);
    expect(s.strangers).toEqual([]);
    expect(s.refused).toEqual([]);
  });

  it('answers no offer of a sender who is not allowed, however many wait', async () => {
    const s = setup();
    for (let i = 0; i < 40; i++) await s.offer('Mallory', { id: `m-${i}` });
    s.state.admit = false;
    for (let i = 0; i < 40; i++) await s.offer('Bob', { id: `b-${i}` });
    expect(s.calls).toEqual([]);
    expect(s.strangers).toHaveLength(40);
    expect(s.slots.active()).toBe(0);
  });

  it('declines a folder with the too-many refusal', async () => {
    const s = setup();
    const id = await s.offer('Alice', { folder: true, count: 2, name: 'docs' });
    expect(s.calls).toEqual([`decline ${id}`]);
    expect(s.refused).toEqual([{ to: 'alice', why: 'too-many' }]);
    expect(s.slots.active()).toBe(0);
  });

  it('declines four files with the too-many refusal', async () => {
    const s = setup();
    const id = await s.offer('Alice', { count: 4, totalBytes: 400 });
    expect(s.calls).toEqual([`decline ${id}`]);
    expect(s.refused).toEqual([{ to: 'alice', why: 'too-many' }]);
    const next = await s.offer('Alice', { id: 'alice-2', count: FILES_LIMITS.perOffer, totalBytes: 300 });
    expect(s.calls.at(-1)).toBe(`accept ${next}`);
  });

  it('declines an offer over the limit before accepting', async () => {
    const s = setup({ files: { sendFile: true, maxMb: 2 } });
    const one = await s.offer('Alice', { totalBytes: 2 * MB + 1 });
    expect(s.calls).toEqual([`decline ${one}`]);
    expect(s.refused).toEqual([{ to: 'alice', why: 'too-large', maxBytes: 2 * MB }]);
    const three = await s.offer('Alice', { id: 'alice-2', count: 3, totalBytes: 6 * MB + 1 });
    expect(s.calls.at(-1)).toBe(`decline ${three}`);
    expect(s.slots.active()).toBe(0);
    const fits = await s.offer('Alice', { id: 'alice-3', count: 3, totalBytes: 6 * MB });
    expect(s.calls.at(-1)).toBe(`accept ${fits}`);
  });

  it("declines an approved person's offer over 25 MB when files.maxMb is larger", async () => {
    const s = setup({ files: { sendFile: true, maxMb: 1536 } });
    const id = await s.offer('Bob', { totalBytes: 25 * MB + 1 });
    expect(s.calls).toEqual([`decline ${id}`]);
    expect(s.refused).toEqual([{ to: 'bob', why: 'too-large', maxBytes: 25 * MB }]);
    const fits = await s.offer('Bob', { id: 'bob-2', totalBytes: 25 * MB });
    expect(s.calls.at(-1)).toBe(`accept ${fits}`);
  });

  it("accepts an owner's offer over 25 MB when files.maxMb is larger, and declines an approved person's", async () => {
    const s = setup({ files: { sendFile: true, maxMb: 40 } });
    const id = await s.offer('Alice', { name: 'big.txt', totalBytes: 30 * MB });
    expect(s.calls).toEqual([`accept ${id}`]);
    expect(await s.feed(id, [{ name: 'big.txt', bytes: LONG }], 30 * MB)).toBe('ok');
    expect(s.opened.map((o) => o.maxBytes)).toEqual([30 * MB]);
    const no = await s.offer('Bob', { name: 'big.txt', totalBytes: 30 * MB });
    expect(s.calls.at(-1)).toBe(`decline ${no}`);
    expect(s.refused).toEqual([{ to: 'bob', why: 'too-large', maxBytes: 25 * MB }]);
    const over = await s.offer('Alice', { id: 'alice-2', totalBytes: 40 * MB + 1 });
    expect(s.calls.at(-1)).toBe(`decline ${over}`);
    expect(s.refused.at(-1)).toEqual({ to: 'alice', why: 'too-large', maxBytes: 40 * MB });
  });

  it('attaches a text file of exactly 25 MB and not one of a byte more', async () => {
    const s = setup({ files: { sendFile: true, maxMb: 40 } });
    const edge = await s.offer('Alice', { id: 'alice-1', name: 'edge.txt', totalBytes: 25 * MB });
    expect(await s.feed(edge, [{ name: 'edge.txt', bytes: LONG }], 25 * MB)).toBe('ok');
    await s.transfer(edge, 'alice');
    const over = await s.offer('Alice', { id: 'alice-2', name: 'over.txt', totalBytes: 25 * MB + 1 });
    expect(await s.feed(over, [{ name: 'over.txt', bytes: LONG }], 25 * MB + 1)).toBe('ok');
    await s.transfer(over, 'alice');
    await s.quiet();
    expect(s.delivered.map((d) => d.media.map((m) => [m.name, m.attach]))).toEqual([[['edge.txt', true], ['over.txt', false]]]);
  });

  it("hands over an owner's picture over 25 MB as saved and not attached", async () => {
    const s = setup({ files: { sendFile: true, maxMb: 40 } });
    const id = await s.offer('Alice', { name: 'scan.png', totalBytes: 30 * MB });
    expect(await s.feed(id, [{ name: 'scan.png', bytes: PNG }], 30 * MB)).toBe('ok');
    await s.transfer(id, 'alice');
    await s.quiet();
    expect(s.delivered[0]?.media.map((m) => [m.contentType, m.kind, m.bytes, m.attach])).toEqual([['image/png', 'image', 30 * MB, false]]);
  });

  it("hands over an owner's text file over 25 MB as saved and not attached", async () => {
    const s = setup({ files: { sendFile: true, maxMb: 40 } });
    const id = await s.offer('Alice', { name: 'big.txt', totalBytes: 26 * MB });
    expect(await s.feed(id, [{ name: 'big.txt', bytes: LONG }], 26 * MB)).toBe('ok');
    await s.transfer(id, 'alice');
    await s.quiet();
    expect(s.delivered[0]?.media).toEqual([
      { path: '/media/inbound/1', contentType: 'text/plain', kind: 'document', name: 'big.txt', bytes: 26 * MB, via: 'send-file', attach: false },
    ]);
    expect(s.refused).toEqual([]);
    expect(s.removed).toEqual([]);
  });

  it("stops an approved person's file over 25 MB inside an offer that fits when files.maxMb is larger", async () => {
    const s = setup({ files: { sendFile: true, maxMb: 1536 } });
    const id = await s.offer('Bob', { count: 2, totalBytes: 26 * MB });
    expect(await s.feed(id, [{ name: 'big.txt', bytes: NOTES }], 25 * MB + 1)).toBeInstanceOf(Error);
    await s.transfer(id, 'bob', { state: 'failed', failure: 'folder-problem' });
    expect(s.refused).toEqual([{ to: 'bob', why: 'too-large', maxBytes: 25 * MB }]);
    expect(s.opened).toEqual([]);
  });

  it('stops a transfer whose file is larger than the offer said', async () => {
    const s = setup({ files: { sendFile: true, maxMb: 1 } });
    const id = await s.offer('Alice', { count: 2, totalBytes: 2 * MB });
    expect(await s.feed(id, [{ name: 'a.txt', bytes: NOTES }])).toBe('ok');
    expect(await s.feed(id, [{ name: 'big.txt', bytes: NOTES }], MB + 1)).toBeInstanceOf(Error);
    await s.transfer(id, 'alice', { state: 'failed', failure: 'folder-problem', index: 1 });
    await s.quiet();
    expect(s.refused).toEqual([{ to: 'alice', why: 'too-large', maxBytes: MB }]);
    expect(s.delivered[0]?.media.map((m) => m.name)).toEqual(['a.txt']);
    expect(s.slots.active()).toBe(0);
  });

  it('stops a file that brings more bytes than its header said', async () => {
    const s = setup();
    const id = await s.offer('Alice');
    expect(await s.feed(id, [{ name: 'a.txt', bytes: NOTES }], 10)).toBeInstanceOf(Error);
    expect(await s.feed(id, [{ name: 'b.txt', bytes: LONG }], 40)).toBeInstanceOf(Error);
    await s.transfer(id, 'alice', { state: 'failed', failure: 'folder-problem' });
    expect(s.refused).toEqual([{ to: 'alice', why: 'damaged' }]);
    expect(s.delivered).toEqual([]);
    expect(s.saved()).toEqual([]);
    expect(s.opened.map((o) => o.cancels > 0)).toEqual([true]);
  });

  it('stops a transfer at a fourth file and at a name inside a folder', async () => {
    const s = setup();
    const id = await s.offer('Alice', { count: 3, totalBytes: 300 });
    const files = ['a', 'b', 'c'].map((n) => ({ name: `${n}.txt`, bytes: NOTES }));
    expect(await s.feed(id, files)).toBe('ok');
    expect(await s.feed(id, [{ name: 'd.txt', bytes: NOTES }])).toBeInstanceOf(Error);
    await s.transfer(id, 'alice', { state: 'failed', failure: 'folder-problem', index: 3 });
    await s.quiet();
    expect(s.refused).toEqual([{ to: 'alice', why: 'too-many' }]);
    expect(s.delivered[0]?.media).toHaveLength(3);

    const t = setup();
    const next = await t.offer('Alice');
    expect(await t.feed(next, [{ name: 'docs\u0001a.txt', bytes: NOTES }])).toBeInstanceOf(Error);
    await t.transfer(next, 'alice', { state: 'failed', failure: 'folder-problem' });
    expect(t.refused).toEqual([{ to: 'alice', why: 'too-many' }]);
    expect(t.delivered).toEqual([]);
  });

  it('drops a file of another type and tells the sender', async () => {
    const s = setup();
    await s.receive('Alice', [{ name: 'notes.txt', bytes: BINARY }]);
    expect(s.refused).toEqual([{ to: 'alice', why: 'wrong-type' }]);
    expect(s.delivered).toEqual([]);
    expect(s.opened).toEqual([]);
    expect(s.slots.active()).toBe(0);
  });

  it('drops an empty file as another type, whoever sends it', async () => {
    for (const files of [{ sendFile: true }, { sendFile: true, anyType: true }]) {
      const s = setup({ files });
      await s.receive('Alice', [{ name: 'empty.txt', bytes: new Uint8Array(0) }]);
      expect(s.refused).toEqual([{ to: 'alice', why: 'wrong-type' }]);
      expect(s.delivered).toEqual([]);
      expect(s.opened).toEqual([]);
    }
  });

  it("keeps an owner's file of another kind when files.anyType is on", async () => {
    const s = setup({ files: { sendFile: true, anyType: true } });
    s.state.detected = 'application/x-msdownload';
    await s.receive('Alice', [{ name: 'tool.exe', bytes: TOOL }]);
    expect(s.opened).toHaveLength(1);
    expect(s.opened[0]).toMatchObject({ name: 'tool.exe', maxBytes: TOOL.byteLength, cancels: 0 });
    expect(s.opened[0]).not.toHaveProperty('contentType');
    expect(joined(s.opened[0])).toEqual(TOOL);
    expect(s.delivered).toEqual([
      {
        from: 'alice',
        fromDisplay: 'Alice',
        text: '',
        media: [{ path: '/media/inbound/1', contentType: 'application/x-msdownload', kind: 'document', name: 'tool.exe', bytes: TOOL.byteLength, via: 'send-file', attach: false }],
        held: true,
      },
    ]);
    expect(s.refused).toEqual([]);
    expect(s.removed).toEqual([]);
  });

  it('calls a file of another kind application/octet-stream when the store names no type', async () => {
    const s = setup({ files: { sendFile: true, anyType: true } });
    await s.receive('Alice', [{ name: 'tool.exe', bytes: TOOL }]);
    expect(s.delivered[0]?.media.map((m) => [m.contentType, m.attach])).toEqual([['application/octet-stream', false]]);
  });

  it("refuses an owner's file of another kind while files.anyType is off", async () => {
    const s = setup();
    await s.receive('Alice', [{ name: 'tool.exe', bytes: TOOL }]);
    expect(s.refused).toEqual([{ to: 'alice', why: 'wrong-type' }]);
    expect(s.delivered).toEqual([]);
    expect(s.saved()).toEqual([]);
  });

  it("refuses an approved person's file of another kind when files.anyType is on", async () => {
    const s = setup({ files: { sendFile: true, anyType: true } });
    await s.receive('Bob', [
      { name: 'tool.exe', bytes: TOOL },
      { name: 'site.zip', bytes: new Uint8Array(64).fill(0x01) },
    ]);
    expect(s.refused).toEqual([{ to: 'bob', why: 'wrong-type' }]);
    expect(s.delivered).toEqual([]);
    expect(s.saved()).toEqual([]);
    expect(s.opened).toEqual([]);
  });

  it("saves an approved person's text as text and lets the store name an owner's when files.anyType is on", async () => {
    const s = setup({ files: { sendFile: true, anyType: true } });
    s.state.detected = 'application/x-sh';
    await s.receive('Bob', [{ name: 'run.sh', bytes: SCRIPT }]);
    await s.receive('Alice', [{ name: 'run.sh', bytes: SCRIPT }]);
    expect(s.opened[0]).toMatchObject({ contentType: 'text/plain', name: 'run.sh' });
    expect(s.opened[1]).not.toHaveProperty('contentType');
    expect(s.delivered.map((d) => d.media.map((m) => [m.contentType, m.kind, m.attach]))).toEqual([
      [['text/plain', 'document', true]],
      [['text/plain', 'document', true]],
    ]);
    const off = setup();
    await off.receive('Alice', [{ name: 'run.sh', bytes: SCRIPT }]);
    expect(off.opened[0]).toMatchObject({ contentType: 'text/plain' });
  });

  it('opens the store once the first bytes show the kind', async () => {
    const s = setup({ files: { sendFile: true, anyType: true } });
    const png = new Uint8Array(40).fill(7);
    png.set(PNG);
    const id = await s.offer('Alice', { name: 'cat.png', totalBytes: png.byteLength });
    const writer = await s.sinkOf(id).begin({ name: 'cat.png', bytes: png.byteLength, modifiedAt: 0, index: 0, count: 1 });
    await writer.write(png.subarray(0, 3));
    expect(s.opened).toEqual([]);
    await writer.write(png.subarray(3));
    expect(s.opened).toHaveLength(1);
    expect(s.opened[0]).toMatchObject({ contentType: 'image/png', name: 'cat.png', maxBytes: png.byteLength });
    expect(joined(s.opened[0])).toEqual(png);
    await writer.finish();
    await s.transfer(id, 'alice');
    await s.quiet();
    expect(s.delivered[0]?.media.map((m) => [m.contentType, m.kind, m.attach])).toEqual([['image/png', 'image', true]]);
  });

  it('drops a text file at the first byte that text may not hold, and the transfer goes on', async () => {
    const s = setup();
    const id = await s.offer('Alice', { count: 2, totalBytes: 200 });
    const writer = await s.sinkOf(id).begin({ name: 'a.txt', bytes: LONG.byteLength + 12, modifiedAt: 0, index: 0, count: 2 });
    await writer.write(LONG);
    expect(s.opened).toHaveLength(1);
    expect(s.opened[0]?.cancels).toBe(0);
    await writer.write(Uint8Array.of(0x61, 0x00, 0x62, 0x63));
    expect(s.opened[0]?.cancels).toBe(1);
    await writer.write(text('and more'));
    await writer.finish();
    expect(await s.feed(id, [{ name: 'b.txt', bytes: NOTES }])).toBe('ok');
    await s.transfer(id, 'alice', { index: 1 });
    await s.quiet();
    expect(s.opened).toHaveLength(2);
    expect(joined(s.opened[0])).toEqual(LONG);
    expect(s.refused).toEqual([{ to: 'alice', why: 'wrong-type' }]);
    expect(s.delivered[0]?.media.map((m) => m.name)).toEqual(['b.txt']);
    expect(s.saved().map((f) => f.name)).toEqual(['b.txt']);
  });

  it('delivers the good files of an offer and refuses the others once per kind', async () => {
    const s = setup();
    await s.receive('Alice', [
      { name: 'tool.exe', bytes: BINARY },
      { name: 'notes.md', bytes: NOTES },
      { name: 'other.bin', bytes: BINARY },
    ]);
    expect(s.refused).toEqual([{ to: 'alice', why: 'wrong-type' }]);
    expect(s.delivered).toHaveLength(1);
    expect(s.delivered[0]?.media.map((m) => m.name)).toEqual(['notes.md']);
    expect(s.saved()).toHaveLength(1);
  });

  it("accepts an owner's second, third and fourth offer while the first runs", async () => {
    const s = setup();
    const ids: string[] = [];
    for (let n = 1; n <= 4; n += 1) ids.push(await s.offer('Alice', { id: `alice-${n}` }));
    expect(s.calls).toEqual(ids.map((id) => `accept ${id}`));
    expect(s.refused).toEqual([]);
    expect(s.slots.active()).toBe(4);
    expect(s.clock.pending()).toBe(8);
  });

  it("accepts an owner's offers until every transfer the bot runs is theirs", async () => {
    const s = setup();
    for (let n = 1; n <= FILES_LIMITS.active; n += 1) await s.offer('Alice', { id: `alice-${n}` });
    expect(s.calls).toHaveLength(FILES_LIMITS.active);
    expect(s.calls.every((call) => call.startsWith('accept '))).toBe(true);
    const over = await s.offer('Alice', { id: 'alice-17' });
    expect(s.calls.at(-1)).toBe(`decline ${over}`);
    expect(s.refused).toEqual([{ to: 'alice', why: 'busy' }]);
    expect(s.slots.active()).toBe(16);
  });

  it("declines an approved person's fifth offer with the busy refusal, and not the fourth", async () => {
    const s = setup();
    const ids: string[] = [];
    for (let n = 1; n <= FILES_LIMITS.perPerson; n += 1) ids.push(await s.offer('Bob', { id: `bob-${n}` }));
    expect(s.calls).toEqual(ids.map((id) => `accept ${id}`));
    expect(s.refused).toEqual([]);
    const fifth = await s.offer('Bob', { id: 'bob-5' });
    expect(s.calls.at(-1)).toBe(`decline ${fifth}`);
    expect(s.refused).toEqual([{ to: 'bob', why: 'busy' }]);
    expect(s.slots.active()).toBe(4);
    expect(s.sinks.has(fifth)).toBe(false);
    await s.transfer(fifth, 'bob', { state: 'declined', by: 'self' });
    expect(s.slots.active()).toBe(4);
    await s.transfer('bob-2', 'bob');
    expect(s.slots.active()).toBe(3);
    const sixth = await s.offer('Bob', { id: 'bob-6' });
    expect(s.calls.at(-1)).toBe(`accept ${sixth}`);
    const seventh = await s.offer('Bob', { id: 'bob-7' });
    expect(s.calls.at(-1)).toBe(`decline ${seventh}`);
    expect(s.slots.active()).toBe(4);
  });

  it('gives back one slot for each transfer that ends, however it ends', async () => {
    const s = setup();
    for (let n = 1; n <= 4; n += 1) await s.offer('Bob', { id: `bob-${n}` });
    await s.transfer('bob-1', 'bob');
    expect(s.slots.active()).toBe(3);
    await s.transfer('bob-1', 'bob');
    await s.transfer('bob-1', 'bob', { state: 'cancelled', by: 'self' });
    expect(s.slots.active()).toBe(3);
    await s.transfer('bob-2', 'bob', { state: 'cancelled', by: 'peer' });
    expect(s.slots.active()).toBe(2);
    await s.transfer('bob-3', 'bob', { state: 'failed', failure: 'peer-closed' });
    expect(s.slots.active()).toBe(1);
    s.clock.advance(FILES_LIMITS.stallMs);
    await flush();
    expect(s.calls.at(-1)).toBe('cancel bob-4');
    expect(s.slots.active()).toBe(0);
    await s.transfer('bob-4', 'bob', { state: 'cancelled', by: 'self' });
    expect(s.slots.active()).toBe(0);
    expect(s.clock.pending()).toBe(0);
    for (let n = 5; n <= 8; n += 1) {
      const id = await s.offer('Bob', { id: `bob-${n}` });
      expect(s.calls.at(-1)).toBe(`accept ${id}`);
    }
    const over = await s.offer('Bob', { id: 'bob-9' });
    expect(s.calls.at(-1)).toBe(`decline ${over}`);
    expect(s.slots.active()).toBe(4);
  });

  it('gives back the slots a person holds on stop', async () => {
    const s = setup();
    for (let n = 1; n <= 3; n += 1) await s.offer('Bob', { id: `bob-${n}` });
    await s.offer('Alice');
    expect(s.slots.active()).toBe(4);
    s.intake.stop();
    expect(s.slots.active()).toBe(0);
    expect(s.clock.pending()).toBe(0);
  });

  it('declines a seventeenth transfer with the busy-others refusal', async () => {
    const s = setup({ allowFrom: ['bob', 'carol', 'dave', 'erin', 'frank'] });
    for (const name of ['Bob', 'Carol', 'Dave', 'Erin']) {
      for (let n = 1; n <= FILES_LIMITS.perPerson; n += 1) await s.offer(name, { id: `${name}-${n}` });
    }
    expect(s.slots.active()).toBe(16);
    expect(s.refused).toEqual([]);
    const id = await s.offer('Frank');
    expect(s.calls.at(-1)).toBe(`decline ${id}`);
    const owner = await s.offer('Alice');
    expect(s.calls.at(-1)).toBe(`decline ${owner}`);
    expect(s.refused).toEqual([{ to: 'frank', why: 'busy-others' }, { to: 'alice', why: 'busy-others' }]);
    expect(s.slots.active()).toBe(16);
    await s.transfer('Carol-3', 'carol');
    const next = await s.offer('Alice', { id: 'alice-2' });
    expect(s.calls.at(-1)).toBe(`accept ${next}`);
  });

  it('counts every running transfer of one person against the room on the disk', async () => {
    const s = setup({ files: { sendFile: true, maxMb: 2047 } });
    s.state.free = 4 * GB;
    await s.offer('Alice', { id: 'alice-1', totalBytes: GB });
    await s.offer('Alice', { id: 'alice-2', totalBytes: GB });
    const third = await s.offer('Alice', { id: 'alice-3', totalBytes: GB + 1 });
    expect(s.calls.at(-1)).toBe(`decline ${third}`);
    expect(s.refused).toEqual([{ to: 'alice', why: 'no-space' }]);
    expect(s.warned.at(-1)?.data).toMatchObject({ offered: GB + 1, running: 2 * GB });
    expect(s.slots.active()).toBe(2);
    const fits = await s.offer('Alice', { id: 'alice-4', totalBytes: GB });
    expect(s.calls.at(-1)).toBe(`accept ${fits}`);
  });

  it('declines an offer when the disk has no room for it beside the transfers that run', async () => {
    const s = setup({ owners: ['alice', 'carol'], files: { sendFile: true, maxMb: 2047 } });
    s.state.free = 3 * GB;
    const first = await s.offer('Alice', { totalBytes: GB });
    expect(s.calls).toEqual([`accept ${first}`]);
    const second = await s.offer('Carol', { totalBytes: 1.5 * GB });
    expect(s.calls.at(-1)).toBe(`decline ${second}`);
    expect(s.refused).toEqual([{ to: 'carol', why: 'no-space' }]);
    expect(s.slots.active()).toBe(1);
    expect(s.sinks.has(second)).toBe(false);
    expect(s.warned.at(-1)?.data).toMatchObject({ from: 'carol', free: 3 * GB, offered: 1.5 * GB, running: GB, spare: FILES_LIMITS.spareBytes });
    await s.transfer(first, 'alice', { state: 'cancelled', by: 'peer' });
    expect(s.clock.pending()).toBe(0);
    const third = await s.offer('Carol', { id: 'carol-2', totalBytes: 1.5 * GB });
    expect(s.calls.at(-1)).toBe(`accept ${third}`);
  });

  it('keeps a gigabyte of the disk free', async () => {
    expect(FILES_LIMITS.spareBytes).toBe(GB);
    const s = setup();
    s.state.free = GB + 99;
    const no = await s.offer('Alice', { totalBytes: 100 });
    expect(s.calls).toEqual([`decline ${no}`]);
    expect(s.refused).toEqual([{ to: 'alice', why: 'no-space' }]);
    s.state.free = GB + 100;
    const fits = await s.offer('Alice', { id: 'alice-2', totalBytes: 100 });
    expect(s.calls.at(-1)).toBe(`accept ${fits}`);
  });

  it('declines an offer of one byte when the disk is full, and takes no slot', async () => {
    const s = setup();
    s.state.free = 0;
    const id = await s.offer('Bob', { totalBytes: 1 });
    expect(s.calls).toEqual([`decline ${id}`]);
    expect(s.refused).toEqual([{ to: 'bob', why: 'no-space' }]);
    expect(s.slots.active()).toBe(0);
    expect(s.clock.pending()).toBe(0);
    expect(s.armed).toEqual([]);
  });

  it('accepts an offer when the free space cannot be read, and says so in the log', async () => {
    const s = setup();
    s.state.free = undefined;
    const id = await s.offer('Alice');
    expect(s.calls).toEqual([`accept ${id}`]);
    expect(s.refused).toEqual([]);
    expect(s.infos).toHaveLength(1);
    expect(s.slots.active()).toBe(1);
  });

  it('logs nothing about the disk when there is room', async () => {
    const s = setup();
    await s.offer('Alice');
    expect(s.infos).toEqual([]);
    expect(s.warnings).toEqual([]);
  });

  it('does not ask about the disk for an offer it declines anyway', async () => {
    const s = setup({ files: { sendFile: true, maxMb: 2 } });
    s.state.free = 0;
    await s.offer('Alice', { totalBytes: 2 * MB + 1 });
    await s.offer('Alice', { id: 'alice-2', folder: true, count: 2 });
    expect(s.refused.map((r) => r.why)).toEqual(['too-large', 'too-many']);
  });

  it('takes no slot for an offer whose disk check ends after stop', async () => {
    const s = setup();
    let release = (): void => {};
    s.state.freeGate = new Promise<void>((done) => { release = done; });
    s.emit('fileOffer', { id: 'a-1', from: 'alice', fromDisplay: 'Alice', count: 1, totalBytes: 100, name: 'a.txt', folder: false });
    await flush();
    s.intake.stop();
    release();
    await s.intake.idle();
    expect(s.calls).toEqual([]);
    expect(s.slots.active()).toBe(0);
    expect(s.clock.pending()).toBe(0);
  });

  it('tells the sender when the checksum failed', async () => {
    const s = setup();
    const id = await s.offer('Alice', { count: 2, totalBytes: 200 });
    await s.feed(id, [{ name: 'a.txt', bytes: NOTES }]);
    const writer = await s.sinkOf(id).begin({ name: 'b.txt', bytes: LONG.byteLength, modifiedAt: 0, index: 1, count: 2 });
    await writer.write(LONG);
    await writer.abort();
    await s.transfer(id, 'alice', { state: 'failed', failure: 'file-problem', index: 1 });
    await s.quiet();
    expect(s.refused).toEqual([{ to: 'alice', why: 'damaged' }]);
    expect(s.delivered[0]?.media.map((m) => m.name)).toEqual(['a.txt']);
    expect(s.opened.map((o) => [o.name, o.cancels, o.path])).toEqual([['a.txt', 0, '/media/inbound/1'], ['b.txt', 1, undefined]]);
    expect(s.removed).toEqual([]);
    expect(s.slots.active()).toBe(0);
  });

  it('cancels a transfer that has not moved for three minutes', async () => {
    const s = setup();
    const id = await s.offer('Alice', { count: 2, totalBytes: 200 });
    s.clock.advance(FILES_LIMITS.stallMs - 1000);
    await s.transfer(id, 'alice', { state: 'transferring' });
    s.clock.advance(FILES_LIMITS.stallMs - 1000);
    await s.feed(id, [{ name: 'a.txt', bytes: NOTES }]);
    s.clock.advance(FILES_LIMITS.stallMs - 1);
    expect(s.calls).toEqual([`accept ${id}`]);
    s.clock.advance(1);
    await flush();
    expect(s.calls).toEqual([`accept ${id}`, `cancel ${id}`]);
    expect(s.slots.active()).toBe(0);
    expect(s.clock.pending()).toBe(1);
    expect(s.delivered).toEqual([]);
    await s.pass(FILES_LIMITS.quietMs - 1);
    expect(s.delivered).toEqual([]);
    await s.pass(1);
    expect(s.delivered[0]?.media.map((m) => m.name)).toEqual(['a.txt']);
    expect(s.clock.pending()).toBe(0);
    expect(await s.feed(id, [{ name: 'b.txt', bytes: NOTES }])).toBeInstanceOf(Error);
    await s.transfer(id, 'alice', { state: 'cancelled', by: 'self' });
    await s.quiet();
    expect(s.delivered).toHaveLength(1);
    expect(s.refused).toEqual([]);
  });

  it('drops the file that was half written when a transfer stalls, and delivers the one that came whole', async () => {
    const s = setup();
    const id = await s.offer('Alice', { count: 2, totalBytes: 200 });
    await s.feed(id, [{ name: 'a.txt', bytes: NOTES }]);
    const writer = await s.sinkOf(id).begin({ name: 'b.txt', bytes: LONG.byteLength + 9, modifiedAt: 0, index: 1, count: 2 });
    await writer.write(LONG);
    s.clock.advance(FILES_LIMITS.stallMs);
    await flush();
    expect(s.calls.at(-1)).toBe(`cancel ${id}`);
    expect(s.opened.map((o) => [o.name, o.cancels > 0, o.path])).toEqual([['a.txt', false, '/media/inbound/1'], ['b.txt', true, undefined]]);
    await expect(writer.write(text('too late'))).rejects.toThrow();
    await expect(writer.finish()).rejects.toThrow();
    await writer.abort();
    await s.quiet();
    expect(s.delivered[0]?.media.map((m) => m.path)).toEqual(['/media/inbound/1']);
    expect(s.removed).toEqual([]);
  });

  it('gives a large offer the time it needs at the slowest rate, and a small one fifteen minutes', async () => {
    const s = setup({ files: { sendFile: true, maxMb: 1536 } });
    const small = await s.offer('Bob', { totalBytes: MB });
    expect(s.armed).toEqual([FILES_LIMITS.stallMs, FILES_LIMITS.transferMs]);
    await s.transfer(small, 'bob');
    s.armed.length = 0;
    const id = await s.offer('Alice', { totalBytes: 1536 * MB });
    expect(deadlineMs(1536 * MB)).toBe(6_144_000);
    expect(s.armed).toEqual([FILES_LIMITS.stallMs, 6_144_000]);
    const writer = await s.sinkOf(id).begin({ name: 'disk.img', bytes: 1536 * MB, modifiedAt: 0, index: 0, count: 1 });
    await writer.write(LONG);
    const step = FILES_LIMITS.stallMs - 1000;
    const steps = Math.floor(6_144_000 / step);
    for (let n = 0; n < steps; n += 1) {
      s.clock.advance(step);
      await s.transfer(id, 'alice', { state: 'transferring', bytesDone: n });
    }
    expect(s.calls).toEqual([`accept ${small}`, `accept ${id}`]);
    expect(s.opened[0]?.cancels).toBe(0);
    s.clock.advance(6_144_000 - steps * step);
    await flush();
    expect(s.calls).toEqual([`accept ${small}`, `accept ${id}`, `cancel ${id}`]);
    expect(s.opened[0]?.cancels).toBe(1);
    expect(s.delivered).toEqual([]);
    expect(s.clock.pending()).toBe(0);
  });

  it('cancels a transfer after fifteen minutes', async () => {
    const s = setup();
    const id = await s.offer('Alice');
    const step = FILES_LIMITS.stallMs - 1000;
    const steps = Math.floor(FILES_LIMITS.transferMs / step);
    for (let n = 0; n < steps; n += 1) {
      s.clock.advance(step);
      await s.transfer(id, 'alice', { state: 'transferring', bytesDone: n });
    }
    expect(s.calls).toEqual([`accept ${id}`]);
    s.clock.advance(FILES_LIMITS.transferMs - steps * step);
    await flush();
    expect(s.calls).toEqual([`accept ${id}`, `cancel ${id}`]);
    expect(s.slots.active()).toBe(0);
    expect(s.clock.pending()).toBe(0);
  });

  it('frees the slot when the cancel fails', async () => {
    const s = setup();
    s.fail.cancel = new Error('not-online');
    await s.offer('Alice');
    s.clock.advance(FILES_LIMITS.stallMs);
    await flush();
    expect(s.slots.active()).toBe(0);
    expect(s.warnings).toContain('a transfer was not cancelled');
  });

  it('frees the slot when the accept fails', async () => {
    const s = setup();
    s.fail.accept = new Error('not-online');
    await s.offer('Alice');
    expect(s.slots.active()).toBe(0);
    expect(s.clock.pending()).toBe(0);
    expect(s.delivered).toEqual([]);
    expect(s.refused).toEqual([]);
    expect(s.removed).toEqual([]);
  });

  it('frees only its own slot when the accept fails while other transfers of the person run', async () => {
    const s = setup();
    await s.offer('Bob', { id: 'bob-1' });
    await s.offer('Bob', { id: 'bob-2' });
    s.fail.accept = new Error('not-online');
    await s.offer('Bob', { id: 'bob-3' });
    expect(s.slots.active()).toBe(2);
    expect(s.clock.pending()).toBe(4);
    s.fail.accept = undefined;
    for (const id of ['bob-4', 'bob-5']) {
      await s.offer('Bob', { id });
      expect(s.calls.at(-1)).toBe(`accept ${id}`);
    }
    const over = await s.offer('Bob', { id: 'bob-6' });
    expect(s.calls.at(-1)).toBe(`decline ${over}`);
    expect(s.refused).toEqual([{ to: 'bob', why: 'busy' }]);
  });

  it('frees the slot of an offer that ended while the sender was checked', async () => {
    const s = setup();
    s.emit('fileOffer', { id: 'a-1', from: 'alice', fromDisplay: 'Alice', count: 1, totalBytes: 100, name: 'a.txt', folder: false });
    s.emit('transfer', { id: 'a-1', peer: 'alice', direction: 'in', state: 'cancelled', by: 'peer', index: 0, bytesDone: 0 });
    await s.intake.idle();
    expect(s.calls).toEqual(['accept a-1']);
    expect(s.slots.active()).toBe(0);
    expect(s.clock.pending()).toBe(0);
  });

  it('drops the files of a sender who is no longer allowed', async () => {
    const s = setup();
    const id = await s.offer('Bob');
    await s.feed(id, [{ name: 'a.txt', bytes: NOTES }]);
    s.state.cfg = { channels: { oscar: { owners: ['alice'], allowFrom: [], files: { sendFile: true } } } };
    await s.transfer(id, 'bob');
    expect(s.delivered).toEqual([]);
    expect(s.removed).toEqual(['/media/inbound/1']);
    expect(s.refused).toEqual([]);
    expect(s.strangers).toEqual([]);
    expect(s.slots.active()).toBe(0);
  });

  it('removes every saved file when the setting is switched off before the end', async () => {
    const s = setup({ files: { sendFile: true, anyType: true } });
    const id = await s.offer('Alice', { count: 2, totalBytes: 200 });
    await s.feed(id, [{ name: 'cat.png', bytes: PNG }, { name: 'tool.exe', bytes: TOOL }]);
    s.state.cfg = { channels: { oscar: { owners: ['alice'], files: { sendFile: false, anyType: true } } } };
    await s.transfer(id, 'alice');
    expect(s.delivered).toEqual([]);
    expect(s.removed).toEqual(['/media/inbound/1', '/media/inbound/2']);
    expect(s.refused).toEqual([]);
  });

  it('removes the files that needed an owner when the sender is an approved person at the end', async () => {
    const s = setup({ files: { sendFile: true, anyType: true, maxMb: 40 } });
    const id = await s.offer('Alice', { count: 3, totalBytes: 31 * MB });
    await s.feed(id, [{ name: 'cat.png', bytes: PNG }, { name: 'site.zip', bytes: TOOL }]);
    await s.feed(id, [{ name: 'big.txt', bytes: LONG }], 30 * MB);
    s.state.cfg = { channels: { oscar: { owners: ['carol'], allowFrom: ['alice'], files: { sendFile: true, anyType: true, maxMb: 40 } } } };
    await s.transfer(id, 'alice');
    await s.quiet();
    expect(s.delivered).toHaveLength(1);
    expect(s.delivered[0]?.media.map((m) => [m.name, m.path, m.attach])).toEqual([['cat.png', '/media/inbound/1', true]]);
    expect(s.removed).toEqual(['/media/inbound/2', '/media/inbound/3']);
    expect(s.refused).toEqual([{ to: 'alice', why: 'wrong-type' }, { to: 'alice', why: 'too-large', maxBytes: 25 * MB }]);
  });

  it('goes on when a saved file cannot be removed', async () => {
    const s = setup({ files: { sendFile: true, anyType: true } });
    const id = await s.offer('Alice', { count: 2, totalBytes: 200 });
    await s.feed(id, [{ name: 'cat.png', bytes: PNG }, { name: 'tool.exe', bytes: TOOL }]);
    s.state.cfg = { channels: { oscar: { owners: ['carol'], allowFrom: ['alice'], files: { sendFile: true, anyType: true } } } };
    s.state.removeError = new Error('EACCES');
    await s.transfer(id, 'alice');
    await s.quiet();
    expect(s.delivered[0]?.media.map((m) => m.name)).toEqual(['cat.png']);
    expect(s.warnings).toContain('a saved file was not removed');
    expect(s.slots.active()).toBe(0);
  });

  it('stops the transfer when the store fails, with no damaged line, and keeps the files before it', async () => {
    const s = setup();
    const id = await s.offer('Alice', { count: 3, totalBytes: 300 });
    await s.feed(id, [{ name: 'a.txt', bytes: NOTES }]);
    s.state.saveError = new Error('disk full');
    expect(await s.feed(id, [{ name: 'b.txt', bytes: NOTES }])).toBeInstanceOf(Error);
    s.state.saveError = undefined;
    s.state.writeError = new Error('disk full');
    expect(await s.feed(id, [{ name: 'c.txt', bytes: LONG }])).toBeInstanceOf(Error);
    await s.transfer(id, 'alice', { state: 'failed', failure: 'folder-problem', index: 1 });
    await s.quiet();
    expect(s.warnings.filter((w) => w === 'a received file was not saved')).toHaveLength(2);
    expect(s.opened.map((o) => [o.name, o.cancels > 0])).toEqual([['a.txt', false], ['b.txt', true], ['c.txt', true]]);
    expect(s.delivered[0]?.media.map((m) => m.name)).toEqual(['a.txt']);
    expect(s.refused).toEqual([]);
    expect(s.slots.active()).toBe(0);
  });

  it('takes the next chunk only after the store took the last one', async () => {
    const s = setup({ files: { sendFile: true, anyType: true } });
    const chunk = new Uint8Array(64 * 1024).fill(0x01);
    const id = await s.offer('Alice', { name: 'disk.img', totalBytes: 3 * chunk.byteLength });
    const writer = await s.sinkOf(id).begin({ name: 'disk.img', bytes: 3 * chunk.byteLength, modifiedAt: 0, index: 0, count: 1 });
    await writer.write(chunk);
    let release = (): void => {};
    s.state.writeGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let taken = false;
    const second = writer.write(chunk).then(() => {
      taken = true;
    });
    await flush();
    expect(taken).toBe(false);
    expect(s.opened[0]?.chunks).toHaveLength(1);
    release();
    await second;
    expect(s.opened[0]?.chunks).toHaveLength(2);
    await writer.write(chunk);
    await writer.finish();
    await s.transfer(id, 'alice');
    await s.quiet();
    expect(s.delivered[0]?.media.map((m) => [m.bytes, m.attach])).toEqual([[3 * chunk.byteLength, false]]);
  });

  it('keeps its own copy of the bytes it holds back', async () => {
    const s = setup();
    const id = await s.offer('Alice');
    const chunk = NOTES.slice();
    const writer = await s.sinkOf(id).begin({ name: 'a.md', bytes: chunk.byteLength, modifiedAt: 0, index: 0, count: 1 });
    await writer.write(chunk);
    expect(s.opened).toEqual([]);
    chunk.fill(0);
    await writer.finish();
    await s.transfer(id, 'alice');
    await s.quiet();
    expect(joined(s.opened[0])).toEqual(NOTES);
    expect(s.delivered[0]?.media[0]?.contentType).toBe('text/markdown');
  });

  it('removes a file that was saved as the transfer ended', async () => {
    const s = setup();
    const id = await s.offer('Alice');
    const writer = await s.sinkOf(id).begin({ name: 'a.txt', bytes: NOTES.byteLength, modifiedAt: 0, index: 0, count: 1 });
    await writer.write(NOTES);
    let release = (): void => {};
    s.state.finishGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const done = writer.finish();
    await flush();
    await s.transfer(id, 'alice', { state: 'cancelled', by: 'peer' });
    release();
    await expect(done).rejects.toThrow();
    expect(s.removed).toEqual(['/media/inbound/1']);
    expect(s.delivered).toEqual([]);
  });

  it('leaves alone a transfer that goes out', async () => {
    const s = setup();
    const id = await s.offer('Alice');
    await s.feed(id, [{ name: 'a.txt', bytes: NOTES }]);
    await s.transfer(id, 'alice', { direction: 'out' });
    expect(s.delivered).toEqual([]);
    expect(s.slots.active()).toBe(1);
    await s.transfer(id, 'alice');
    await s.quiet();
    expect(s.delivered).toHaveLength(1);
    expect(s.slots.active()).toBe(0);
  });

  it('frees the slot on every ending and clears its timers on stop', async () => {
    const endings: Partial<TransferEvent>[] = [
      { state: 'done' },
      { state: 'cancelled', by: 'peer' },
      { state: 'cancelled', by: 'self' },
      { state: 'declined', by: 'self' },
      { state: 'failed', failure: 'peer-closed' },
      { state: 'failed', failure: 'timed-out' },
      { state: 'failed', failure: 'refused-address' },
      { state: 'failed', failure: 'taken-elsewhere' },
      { state: 'failed', failure: 'signed-off' },
    ];
    for (const ending of endings) {
      const s = setup();
      const id = await s.offer('Alice');
      await s.transfer(id, 'alice', ending);
      expect(s.refused).toEqual([]);
      expect(s.slots.active()).toBe(0);
      expect(s.clock.pending()).toBe(0);
    }

    const s = setup();
    const a = await s.offer('Alice');
    await s.offer('Bob');
    expect(s.clock.pending()).toBe(4);
    await s.feed(a, [{ name: 'a.txt', bytes: NOTES }]);
    s.intake.stop();
    expect(s.clock.pending()).toBe(0);
    expect(s.slots.active()).toBe(0);
    expect(await s.feed(a, [{ name: 'b.txt', bytes: NOTES }])).toBeInstanceOf(Error);
    s.emit('transfer', { id: a, peer: 'alice', direction: 'in', state: 'done', index: 0, bytesDone: 0 });
    await s.intake.idle();
    await flush();
    expect(s.delivered).toEqual([]);
    expect(s.removed).toEqual(['/media/inbound/1']);
  });

  it('on stop, cancels the file that was half written and removes the ones that came whole', async () => {
    const s = setup({ files: { sendFile: true, anyType: true } });
    const a = await s.offer('Alice', { count: 2, totalBytes: 200 });
    await s.feed(a, [{ name: 'tool.exe', bytes: TOOL }]);
    const writer = await s.sinkOf(a).begin({ name: 'b.txt', bytes: LONG.byteLength + 9, modifiedAt: 0, index: 1, count: 2 });
    await writer.write(LONG);
    const b = await s.offer('Bob', { count: 1, totalBytes: 100 });
    await s.feed(b, [{ name: 'notes.md', bytes: NOTES }]);
    s.intake.stop();
    await s.intake.idle();
    expect(s.opened.map((o) => [o.name, o.cancels > 0])).toEqual([['tool.exe', false], ['b.txt', true], ['notes.md', false]]);
    expect(s.removed).toEqual(['/media/inbound/1', '/media/inbound/2']);
    await expect(writer.finish()).rejects.toThrow();
    expect(s.delivered).toEqual([]);
  });

  it('on stop, removes the files of a transfer that ended and was not handed over yet', async () => {
    const s = setup();
    const id = await s.offer('Alice');
    await s.feed(id, [{ name: 'a.txt', bytes: NOTES }]);
    s.emit('transfer', { id, peer: 'alice', direction: 'in', state: 'done', index: 0, bytesDone: 0 });
    s.intake.stop();
    await s.intake.idle();
    await flush();
    expect(s.delivered).toEqual([]);
    expect(s.removed).toEqual(['/media/inbound/1']);

    const t = setup();
    const next = await t.offer('Alice', { count: 2, totalBytes: 200 });
    await t.feed(next, [{ name: 'a.txt', bytes: NOTES }]);
    t.clock.advance(FILES_LIMITS.stallMs);
    t.intake.stop();
    await t.intake.idle();
    await flush();
    expect(t.delivered).toEqual([]);
    expect(t.removed).toEqual(['/media/inbound/1']);

    const u = setup();
    const last = await u.offer('Alice');
    await u.feed(last, [{ name: 'a.txt', bytes: NOTES }]);
    let release = (): void => {};
    u.state.admitGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    u.emit('transfer', { id: last, peer: 'alice', direction: 'in', state: 'done', index: 0, bytesDone: 0 });
    await flush();
    u.intake.stop();
    release();
    await u.intake.idle();
    await flush();
    expect(u.delivered).toEqual([]);
    expect(u.removed).toEqual(['/media/inbound/1']);
  });

  it('cancels the file that was half written when the sink is told to abort', async () => {
    const s = setup();
    const id = await s.offer('Alice');
    const writer = await s.sinkOf(id).begin({ name: 'a.txt', bytes: LONG.byteLength + 9, modifiedAt: 0, index: 0, count: 1 });
    await writer.write(LONG);
    await writer.abort();
    await writer.abort();
    expect(s.opened[0]?.cancels).toBeGreaterThan(0);
    await s.transfer(id, 'alice', { state: 'cancelled', by: 'peer' });
    expect(s.delivered).toEqual([]);
    expect(s.saved()).toEqual([]);
    expect(s.removed).toEqual([]);
  });
});

describe("Send File intake, a person's files together", () => {
  const one = (name: string): Sent[] => [{ name, bytes: NOTES }];
  const names = (s: ReturnType<typeof setup>): string[][] => s.delivered.map((d) => d.media.map((m) => m.name));
  // Accepts an offer of one file and takes the file whole. The transfer still runs.
  const take = async (s: ReturnType<typeof setup>, from: string, id: string, name: string): Promise<string> => {
    await s.offer(from, { id, name });
    expect(await s.feed(id, one(name))).toBe('ok');
    return id;
  };

  it('waits two seconds and gives the agent at most ten files a turn', () => {
    expect(FILES_LIMITS.quietMs).toBe(2000);
    expect(FILES_LIMITS.perTurn).toBe(10);
  });

  it('hands over the files of two transfers together, in the order they ended, two seconds after the last', async () => {
    const s = setup();
    await take(s, 'Alice', 'alice-1', 'a.txt');
    await take(s, 'Alice', 'alice-2', 'b.txt');
    await s.transfer('alice-2', 'alice');
    await s.pass(60_000);
    expect(s.delivered).toEqual([]);
    expect(s.slots.active()).toBe(1);
    await s.transfer('alice-1', 'alice');
    await s.pass(FILES_LIMITS.quietMs - 1);
    expect(s.delivered).toEqual([]);
    await s.pass(1);
    expect(s.delivered).toEqual([
      {
        from: 'alice',
        fromDisplay: 'Alice',
        text: '',
        media: [
          { path: '/media/inbound/2', contentType: 'text/plain', kind: 'document', name: 'b.txt', bytes: NOTES.byteLength, via: 'send-file', attach: true },
          { path: '/media/inbound/1', contentType: 'text/plain', kind: 'document', name: 'a.txt', bytes: NOTES.byteLength, via: 'send-file', attach: true },
        ],
        held: true,
      },
    ]);
    expect(s.removed).toEqual([]);
    expect(s.slots.active()).toBe(0);
    expect(s.clock.pending()).toBe(0);
    await s.pass(60_000);
    expect(s.delivered).toHaveLength(1);
  });

  it('starts the wait only when the last transfer of the person ends', async () => {
    const s = setup();
    for (const n of [1, 2, 3]) await take(s, 'Bob', `bob-${n}`, `${n}.txt`);
    await s.transfer('bob-1', 'bob');
    expect(s.clock.pending()).toBe(4);
    await s.transfer('bob-3', 'bob');
    expect(s.clock.pending()).toBe(2);
    await s.quiet();
    expect(s.delivered).toEqual([]);
    await s.transfer('bob-2', 'bob');
    expect(s.clock.pending()).toBe(1);
    await s.quiet();
    expect(names(s)).toEqual([['1.txt', '3.txt', '2.txt']]);
  });

  it('clears the wait when a new offer is accepted, and waits again from the end of that transfer', async () => {
    const s = setup();
    await take(s, 'Alice', 'alice-1', 'a.txt');
    await s.transfer('alice-1', 'alice');
    await s.pass(FILES_LIMITS.quietMs - 1);
    await s.offer('Alice', { id: 'alice-2', name: 'b.txt' });
    expect(s.calls.at(-1)).toBe('accept alice-2');
    expect(s.clock.pending()).toBe(2);
    await s.pass(60_000);
    expect(s.delivered).toEqual([]);
    expect(await s.feed('alice-2', one('b.txt'))).toBe('ok');
    await s.transfer('alice-2', 'alice');
    await s.pass(FILES_LIMITS.quietMs - 1);
    expect(s.delivered).toEqual([]);
    await s.pass(1);
    expect(names(s)).toEqual([['a.txt', 'b.txt']]);
    expect(s.clock.pending()).toBe(0);
  });

  it('holds the files when an offer is accepted just as the wait ends', async () => {
    const s = setup();
    await take(s, 'Alice', 'alice-1', 'a.txt');
    await s.transfer('alice-1', 'alice');
    s.emit('fileOffer', { id: 'alice-2', from: 'alice', fromDisplay: 'Alice', count: 1, totalBytes: 100, name: 'b.txt', folder: false });
    await s.quiet();
    expect(s.calls.at(-1)).toBe('accept alice-2');
    expect(s.delivered).toEqual([]);
    await s.transfer('alice-2', 'alice', { state: 'cancelled', by: 'peer' });
    await s.pass(FILES_LIMITS.quietMs - 1);
    expect(s.delivered).toEqual([]);
    await s.pass(1);
    expect(names(s)).toEqual([['a.txt']]);
  });

  it('does not clear the wait for an offer it declines', async () => {
    const s = setup();
    await take(s, 'Alice', 'alice-1', 'a.txt');
    await s.transfer('alice-1', 'alice');
    await s.pass(FILES_LIMITS.quietMs - 500);
    const folder = await s.offer('Alice', { id: 'alice-2', folder: true, count: 2, name: 'docs' });
    expect(s.calls.at(-1)).toBe(`decline ${folder}`);
    s.state.free = 0;
    const full = await s.offer('Alice', { id: 'alice-3' });
    expect(s.calls.at(-1)).toBe(`decline ${full}`);
    expect(s.refused.map((r) => r.why)).toEqual(['too-many', 'no-space']);
    await s.pass(499);
    expect(s.delivered).toEqual([]);
    await s.pass(1);
    expect(names(s)).toEqual([['a.txt']]);
  });

  it('does not clear the wait for an offer declined while every slot is taken', async () => {
    const s = setup({ allowFrom: ['bob', 'carol', 'dave', 'erin', 'frank'] });
    await take(s, 'Frank', 'frank-1', 'a.txt');
    await s.transfer('frank-1', 'frank');
    for (const name of ['Bob', 'Carol', 'Dave', 'Erin']) {
      for (let n = 1; n <= FILES_LIMITS.perPerson; n += 1) await s.offer(name, { id: `${name}-${n}` });
    }
    await s.pass(FILES_LIMITS.quietMs - 1);
    const over = await s.offer('Frank', { id: 'frank-2' });
    expect(s.calls.at(-1)).toBe(`decline ${over}`);
    expect(s.refused).toEqual([{ to: 'frank', why: 'busy-others' }]);
    await s.pass(1);
    expect(names(s)).toEqual([['a.txt']]);
  });

  it('waits again when the accept of a new offer fails', async () => {
    const s = setup();
    await take(s, 'Alice', 'alice-1', 'a.txt');
    await s.transfer('alice-1', 'alice');
    await s.pass(FILES_LIMITS.quietMs - 1);
    s.fail.accept = new Error('not-online');
    await s.offer('Alice', { id: 'alice-2' });
    expect(s.slots.active()).toBe(0);
    expect(s.clock.pending()).toBe(1);
    await s.pass(FILES_LIMITS.quietMs - 1);
    expect(s.delivered).toEqual([]);
    await s.pass(1);
    expect(names(s)).toEqual([['a.txt']]);
  });

  it("does not hold one person's files for another person's transfer", async () => {
    const s = setup();
    await s.offer('Alice', { id: 'alice-1' });
    await take(s, 'Bob', 'bob-1', 'b.txt');
    await s.transfer('bob-1', 'bob');
    await s.quiet();
    expect(s.delivered.map((d) => [d.from, d.media.map((m) => m.name)])).toEqual([['bob', ['b.txt']]]);
    expect(s.slots.active()).toBe(1);
    await take(s, 'Bob', 'bob-2', 'c.txt');
    await s.transfer('bob-2', 'bob');
    expect(await s.feed('alice-1', one('a.txt'))).toBe('ok');
    await s.transfer('alice-1', 'alice');
    await s.quiet();
    expect(s.delivered.map((d) => [d.from, d.fromDisplay, d.media.map((m) => m.name)])).toEqual([
      ['bob', 'Bob', ['b.txt']],
      ['bob', 'Bob', ['c.txt']],
      ['alice', 'Alice', ['a.txt']],
    ]);
  });

  it('starts the wait when the last transfer ends with no file to keep', async () => {
    const endings: Partial<TransferEvent>[] = [
      { state: 'cancelled', by: 'peer' },
      { state: 'failed', failure: 'peer-closed' },
      { state: 'failed', failure: 'file-problem' },
    ];
    for (const ending of endings) {
      const s = setup();
      await take(s, 'Alice', 'alice-1', 'a.txt');
      await s.offer('Alice', { id: 'alice-2', name: 'tool.exe' });
      await s.transfer('alice-1', 'alice');
      await s.quiet();
      expect(s.delivered).toEqual([]);
      await s.transfer('alice-2', 'alice', ending);
      expect(s.clock.pending()).toBe(1);
      await s.pass(FILES_LIMITS.quietMs - 1);
      expect(s.delivered).toEqual([]);
      await s.pass(1);
      expect(names(s)).toEqual([['a.txt']]);
      expect(s.clock.pending()).toBe(0);
    }
  });

  it('starts the wait when the last transfer brought only a file of another kind', async () => {
    const s = setup();
    await take(s, 'Alice', 'alice-1', 'a.txt');
    await s.offer('Alice', { id: 'alice-2', name: 'tool.exe' });
    await s.transfer('alice-1', 'alice');
    expect(await s.feed('alice-2', [{ name: 'tool.exe', bytes: BINARY }])).toBe('ok');
    await s.transfer('alice-2', 'alice');
    expect(s.refused).toEqual([{ to: 'alice', why: 'wrong-type' }]);
    await s.quiet();
    expect(names(s)).toEqual([['a.txt']]);
  });

  it('starts the wait when the last running transfer stalls', async () => {
    const s = setup();
    await take(s, 'Alice', 'alice-1', 'a.txt');
    await s.offer('Alice', { id: 'alice-2', count: 2, totalBytes: 200 });
    expect(await s.feed('alice-2', one('b.txt'))).toBe('ok');
    await s.transfer('alice-1', 'alice');
    await s.pass(FILES_LIMITS.stallMs - 1);
    expect(s.delivered).toEqual([]);
    expect(s.calls).not.toContain('cancel alice-2');
    await s.pass(1);
    expect(s.calls.at(-1)).toBe('cancel alice-2');
    expect(s.clock.pending()).toBe(1);
    await s.pass(FILES_LIMITS.quietMs - 1);
    expect(s.delivered).toEqual([]);
    await s.pass(1);
    expect(names(s)).toEqual([['a.txt', 'b.txt']]);
    await s.transfer('alice-2', 'alice', { state: 'cancelled', by: 'self' });
    await s.quiet();
    expect(s.delivered).toHaveLength(1);
    expect(s.clock.pending()).toBe(0);
  });

  it('starts the wait when the last running transfer takes too long', async () => {
    const s = setup();
    await take(s, 'Alice', 'alice-1', 'a.txt');
    await s.offer('Alice', { id: 'alice-2', count: 2, totalBytes: 200 });
    await s.transfer('alice-1', 'alice');
    const step = FILES_LIMITS.stallMs - 1000;
    const steps = Math.floor(FILES_LIMITS.transferMs / step);
    for (let n = 0; n < steps; n += 1) {
      s.clock.advance(step);
      await s.transfer('alice-2', 'alice', { state: 'transferring', bytesDone: n });
    }
    expect(s.delivered).toEqual([]);
    await s.pass(FILES_LIMITS.transferMs - steps * step);
    expect(s.calls.at(-1)).toBe('cancel alice-2');
    expect(s.delivered).toEqual([]);
    await s.pass(FILES_LIMITS.quietMs - 1);
    expect(s.delivered).toEqual([]);
    await s.pass(1);
    expect(names(s)).toEqual([['a.txt']]);
    expect(s.clock.pending()).toBe(0);
  });

  it('waits once for two transfers that stall at the same time', async () => {
    const s = setup();
    for (const n of [1, 2]) {
      await s.offer('Alice', { id: `alice-${n}`, count: 2, totalBytes: 200 });
      expect(await s.feed(`alice-${n}`, one(`${n}.txt`))).toBe('ok');
    }
    await s.pass(FILES_LIMITS.stallMs);
    expect(s.calls.slice(-2)).toEqual(['cancel alice-1', 'cancel alice-2']);
    expect(s.clock.pending()).toBe(1);
    await s.quiet();
    expect(names(s)).toEqual([['1.txt', '2.txt']]);
  });

  it('on stop during the wait, removes the files it holds and delivers nothing', async () => {
    const s = setup();
    await take(s, 'Alice', 'alice-1', 'a.txt');
    await take(s, 'Alice', 'alice-2', 'b.txt');
    await take(s, 'Bob', 'bob-1', 'c.txt');
    await s.transfer('alice-1', 'alice');
    await s.transfer('alice-2', 'alice');
    await s.transfer('bob-1', 'bob');
    await s.pass(FILES_LIMITS.quietMs - 1);
    expect(s.clock.pending()).toBe(2);
    s.intake.stop();
    expect(s.clock.pending()).toBe(0);
    await s.intake.idle();
    expect(s.removed).toEqual(['/media/inbound/1', '/media/inbound/2', '/media/inbound/3']);
    await s.pass(60_000);
    expect(s.delivered).toEqual([]);
  });

  it('on stop, removes the files it holds for a person whose other transfer still runs', async () => {
    const s = setup();
    await take(s, 'Alice', 'alice-1', 'a.txt');
    await take(s, 'Alice', 'alice-2', 'b.txt');
    await s.transfer('alice-1', 'alice');
    s.intake.stop();
    await s.intake.idle();
    expect(s.removed).toEqual(['/media/inbound/2', '/media/inbound/1']);
    expect(s.slots.active()).toBe(0);
    expect(s.clock.pending()).toBe(0);
    expect(s.delivered).toEqual([]);
  });

  it('on stop while the sender is checked at the end of the wait, removes the files once', async () => {
    const s = setup();
    await take(s, 'Alice', 'alice-1', 'a.txt');
    await s.transfer('alice-1', 'alice');
    let release = (): void => {};
    s.state.admitGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    s.clock.advance(FILES_LIMITS.quietMs);
    await flush();
    s.intake.stop();
    release();
    await s.intake.idle();
    await flush();
    expect(s.delivered).toEqual([]);
    expect(s.removed).toEqual(['/media/inbound/1']);
  });

  it('removes the files of a sender who is no longer allowed when the wait ends', async () => {
    const s = setup();
    await take(s, 'Bob', 'bob-1', 'a.txt');
    await take(s, 'Bob', 'bob-2', 'b.txt');
    await s.transfer('bob-1', 'bob');
    await s.transfer('bob-2', 'bob');
    s.state.cfg = { channels: { oscar: { owners: ['alice'], allowFrom: [], files: { sendFile: true } } } };
    await s.quiet();
    expect(s.delivered).toEqual([]);
    expect(s.removed).toEqual(['/media/inbound/1', '/media/inbound/2']);
    expect(s.refused).toEqual([]);
    expect(s.strangers).toEqual([]);
    expect(s.clock.pending()).toBe(0);
    await s.pass(60_000);
    expect(s.removed).toHaveLength(2);
  });

  it('removes the files of a sender the host no longer admits when the wait ends', async () => {
    const s = setup();
    await take(s, 'Bob', 'bob-1', 'a.txt');
    await s.transfer('bob-1', 'bob');
    s.state.admit = false;
    await s.quiet();
    expect(s.delivered).toEqual([]);
    expect(s.removed).toEqual(['/media/inbound/1']);
    expect(s.refused).toEqual([]);
  });

  it('removes the files it holds when the last transfer ends and the sender is no longer allowed', async () => {
    const s = setup();
    await take(s, 'Bob', 'bob-1', 'a.txt');
    await take(s, 'Bob', 'bob-2', 'b.txt');
    await s.transfer('bob-1', 'bob');
    s.state.cfg = { channels: { oscar: { owners: ['alice'], allowFrom: [], files: { sendFile: true } } } };
    await s.transfer('bob-2', 'bob');
    expect(s.removed).toEqual(['/media/inbound/2']);
    await s.quiet();
    expect(s.delivered).toEqual([]);
    expect(s.removed).toEqual(['/media/inbound/2', '/media/inbound/1']);
    expect(s.clock.pending()).toBe(0);
  });

  it('keeps the small attached files of an owner who is an approved person when the wait ends', async () => {
    const s = setup({ files: { sendFile: true, anyType: true, maxMb: 40 } });
    await s.offer('Alice', { id: 'alice-1', count: 2, totalBytes: 200 });
    await s.feed('alice-1', [{ name: 'cat.png', bytes: PNG }, { name: 'site.zip', bytes: TOOL }]);
    await s.offer('Alice', { id: 'alice-2', count: 2, totalBytes: 31 * MB });
    await s.feed('alice-2', [{ name: 'big.txt', bytes: LONG }], 30 * MB);
    await s.feed('alice-2', one('notes.md'));
    await s.transfer('alice-1', 'alice');
    await s.transfer('alice-2', 'alice');
    expect(s.refused).toEqual([]);
    expect(s.removed).toEqual([]);
    s.state.cfg = { channels: { oscar: { owners: ['carol'], allowFrom: ['alice'], files: { sendFile: true, anyType: true, maxMb: 40 } } } };
    await s.quiet();
    expect(s.delivered).toHaveLength(1);
    expect(s.delivered[0]?.media.map((m) => [m.name, m.path, m.attach])).toEqual([['cat.png', '/media/inbound/1', true], ['notes.md', '/media/inbound/4', true]]);
    expect(s.removed).toEqual(['/media/inbound/2', '/media/inbound/3']);
    expect(s.refused).toEqual([{ to: 'alice', why: 'wrong-type' }, { to: 'alice', why: 'too-large', maxBytes: 25 * MB }]);
    expect(s.clock.pending()).toBe(0);
  });

  it('delivers nothing when every file it holds needed an owner', async () => {
    const s = setup({ files: { sendFile: true, anyType: true } });
    await s.offer('Alice', { id: 'alice-1', name: 'tool.exe' });
    await s.feed('alice-1', [{ name: 'tool.exe', bytes: TOOL }]);
    await s.transfer('alice-1', 'alice');
    s.state.cfg = { channels: { oscar: { owners: ['carol'], allowFrom: ['alice'], files: { sendFile: true, anyType: true } } } };
    await s.quiet();
    expect(s.delivered).toEqual([]);
    expect(s.removed).toEqual(['/media/inbound/1']);
    expect(s.refused).toEqual([{ to: 'alice', why: 'wrong-type' }]);
  });

  it('removes the files it holds when the setting is switched off during the wait', async () => {
    const s = setup({ files: { sendFile: true, anyType: true } });
    await s.offer('Alice', { id: 'alice-1', count: 2, totalBytes: 200 });
    await s.feed('alice-1', [{ name: 'cat.png', bytes: PNG }, { name: 'tool.exe', bytes: TOOL }]);
    await s.transfer('alice-1', 'alice');
    await s.pass(FILES_LIMITS.quietMs - 1);
    s.state.cfg = { channels: { oscar: { owners: ['alice'], files: { sendFile: false, anyType: true } } } };
    await s.pass(1);
    expect(s.delivered).toEqual([]);
    expect(s.removed).toEqual(['/media/inbound/1', '/media/inbound/2']);
    expect(s.refused).toEqual([]);
  });

  it('hands over twelve files of four offers in one delivery', async () => {
    const s = setup();
    const sent: string[] = [];
    for (let n = 1; n <= FILES_LIMITS.perPerson; n += 1) {
      const files = ['a', 'b', 'c'].map((letter) => ({ name: `${letter}${n}.txt`, bytes: NOTES }));
      sent.push(...files.map((file) => file.name));
      await s.offer('Bob', { id: `bob-${n}`, count: 3, totalBytes: 300 });
      expect(await s.feed(`bob-${n}`, files)).toBe('ok');
    }
    for (let n = 1; n <= FILES_LIMITS.perPerson; n += 1) await s.transfer(`bob-${n}`, 'bob');
    await s.quiet();
    expect(names(s)).toEqual([sent]);
    expect(sent).toHaveLength(12);
    expect(s.delivered[0]?.held).toBe(true);
  });

  it('hands over each file once, and starts a new wait for the files that come after', async () => {
    const s = setup();
    await s.receive('Alice', one('a.txt'), { id: 'alice-1' });
    await s.receive('Alice', one('b.txt'), { id: 'alice-2' });
    await s.pass(60_000);
    expect(names(s)).toEqual([['a.txt'], ['b.txt']]);
    expect(s.delivered.map((d) => d.media.map((m) => m.path))).toEqual([['/media/inbound/1'], ['/media/inbound/2']]);
    expect(s.removed).toEqual([]);
    s.intake.stop();
    await s.intake.idle();
    expect(s.removed).toEqual([]);
  });
});
