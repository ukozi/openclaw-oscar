import { SMALL_FILE_BYTES, fileLimit, readPolicy, smallLimit } from '../config.js';
import type { RootPolicy } from '../config.js';
import { normalizeName } from '../names.js';
import type { FileOfferEvent, FileSink, FileWriter, IncomingFile, OscarSession, TransferEvent, TransferFailure } from '../oscar/index.js';
import { isOwner } from '../policy.js';
import type { IntakeDeps } from './direct-im.js';
import { FILES_LIMITS, deadlineMs, senderGate } from './media-gate.js';
import type { GateResult, Refusal, TurnMedia } from './media-gate.js';
import type { InboundWriter } from './media-store.js';
import { baseName, createSniffer, textType } from './sniff.js';

type Timer = ReturnType<typeof setTimeout>;
type Kept = Omit<TurnMedia, 'via'>;
type Live = {
  id: string;
  peer: string;
  display: string;
  owner: boolean;
  // Whether a file that is not a picture, a PDF or text is kept.
  anyType: boolean;
  maxBytes: number;
  // What the offer said all its files hold.
  total: number;
  begun: number;
  kept: Kept[];
  refusals: Set<Refusal>;
  over: boolean;
  writer?: InboundWriter;
  stall?: Timer;
  deadline?: Timer;
};

// timer: the wait after the person's last transfer.
type Batch = { display: string; files: Kept[]; timer?: Timer };

const ENDINGS = new Set<TransferEvent['state']>(['done', 'declined', 'cancelled', 'failed']);

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createSendFileIntake(
  session: Pick<OscarSession, 'on' | 'acceptFileOffer' | 'declineFileOffer' | 'cancelTransfer'>,
  deps: Omit<IntakeDeps, 'save'>,
): { stop(): void; idle(): Promise<void> } {
  const live = new Map<string, Live>();
  // Transfers that ended and are not settled yet.
  const ended = new Set<Live>();
  // By person, the files of settled transfers that are not handed over yet, oldest first.
  const batches = new Map<string, Batch>();
  let stopped = false;
  let tail: Promise<void> = Promise.resolve();

  // One step at a time, so an ending never overtakes the offer before it.
  const queue = (what: string, step: () => Promise<void>): void => {
    tail = tail.then(async () => {
      if (stopped) return;
      try {
        await step();
      } catch (err) {
        deps.log.warn(`file ${what} failed`, { error: errText(err) });
      }
    });
  };

  const gate = async (from: string, policy: RootPolicy): Promise<GateResult> => {
    try {
      return await senderGate({ from, self: deps.self(), policy, admit: deps.admit });
    } catch (err) {
      deps.log.warn('the sender of a file could not be checked', { from, error: errText(err) });
      return 'silent';
    }
  };

  const refuse = (to: string, why: Refusal, maxBytes: number): void => {
    if (why === 'too-large') deps.refuse(to, why, maxBytes);
    else deps.refuse(to, why);
  };

  // Only paths the store returned for a file that was not handed over.
  const discard = async (paths: string[]): Promise<void> => {
    for (const path of paths) {
      try {
        await deps.remove(path);
      } catch (err) {
        deps.log.warn('a saved file was not removed', { path, error: errText(err) });
      }
    }
  };

  const end = (id: string): Live | undefined => {
    const t = live.get(id);
    if (!t) return undefined;
    live.delete(id);
    ended.add(t);
    t.over = true;
    if (t.stall !== undefined) deps.timers.clearTimeout(t.stall);
    if (t.deadline !== undefined) deps.timers.clearTimeout(t.deadline);
    deps.slots.release(t.peer, 'send-file');
    // The store drops the file that was half written.
    const half = t.writer;
    t.writer = undefined;
    half?.cancel().catch(() => {});
    return t;
  };

  const receiving = (peer: string): boolean => [...live.values()].some((t) => t.peer === peer);

  // What only an owner may send.
  const ownerOnly = (files: Kept[], maxBytes: number): Kept[] => files.filter((file) => !file.attach || file.bytes > maxBytes);
  const whyNot = (file: Kept, maxBytes: number): Refusal => (file.bytes > maxBytes ? 'too-large' : 'wrong-type');

  // The sender is checked once more, because the wait can be long.
  const handOver = async (peer: string): Promise<void> => {
    const batch = batches.get(peer);
    // A new transfer or a newer wait hands the files over.
    if (!batch || batch.timer !== undefined || receiving(peer)) return;
    const policy = readPolicy(deps.getCfg());
    const allowed = policy.files.sendFile && (await gate(peer, policy)) === 'allow';
    // stop() has taken the files by then.
    if (stopped) return;
    batches.delete(peer);
    if (!allowed) {
      deps.log.info('dropped the files of a sender who is no longer allowed', { peer, files: batch.files.length });
      await discard(batch.files.map((file) => file.path));
      return;
    }
    const maxBytes = smallLimit(policy.files);
    const dropped = isOwner(peer, policy) ? [] : ownerOnly(batch.files, maxBytes);
    for (const why of new Set(dropped.map((file) => whyNot(file, maxBytes)))) refuse(peer, why, maxBytes);
    const media = batch.files.filter((file) => !dropped.includes(file)).map((file): TurnMedia => ({ ...file, via: 'send-file' }));
    if (media.length > 0) deps.deliver({ from: peer, fromDisplay: batch.display, text: '', media, held: true });
    if (dropped.length === 0) return;
    deps.log.info('dropped the files that needed an owner', { peer, files: dropped.length });
    await discard(dropped.map((file) => file.path));
  };

  // The wait starts when the last transfer of the person is settled.
  const rest = (peer: string): void => {
    const batch = batches.get(peer);
    if (!batch || receiving(peer)) return;
    if (batch.timer !== undefined) deps.timers.clearTimeout(batch.timer);
    batch.timer = deps.timers.setTimeout(() => {
      batch.timer = undefined;
      queue('handover', () => handOver(peer));
    }, FILES_LIMITS.quietMs);
  };

  // The files that came whole wait for the agent, however the transfer ended.
  const settle = async (t: Live, failure?: TransferFailure): Promise<void> => {
    const policy = readPolicy(deps.getCfg());
    const allowed = policy.files.sendFile && (await gate(t.peer, policy)) === 'allow';
    // stop() has taken the files by then.
    if (stopped) return;
    ended.delete(t);
    const kept = t.kept.splice(0);
    if (!allowed) {
      rest(t.peer);
      deps.log.info('dropped the files of a sender who is no longer allowed', { peer: t.peer, files: kept.length });
      await discard(kept.map((file) => file.path));
      return;
    }
    // Someone who was an owner at the offer and is not one now has an approved person's rules.
    const demoted = t.owner && !isOwner(t.peer, policy);
    const maxBytes = demoted ? smallLimit(policy.files) : t.maxBytes;
    const dropped = demoted ? ownerOnly(kept, maxBytes) : [];
    for (const file of dropped) t.refusals.add(whyNot(file, maxBytes));
    if (failure === 'file-problem') t.refusals.add('damaged');
    for (const why of t.refusals) refuse(t.peer, why, maxBytes);
    const whole = kept.filter((file) => !dropped.includes(file));
    if (whole.length > 0) {
      const batch = batches.get(t.peer) ?? { display: t.display, files: [] };
      batch.display = t.display;
      batch.files.push(...whole);
      batches.set(t.peer, batch);
    }
    rest(t.peer);
    if (dropped.length === 0) return;
    deps.log.info('dropped the files that needed an owner', { peer: t.peer, files: dropped.length });
    await discard(dropped.map((file) => file.path));
  };

  // The timers do not wait in the queue.
  const expire = (id: string, why: string): void => {
    const t = end(id);
    if (!t) return;
    deps.log.info('cancelling a transfer', { peer: t.peer, why });
    session.cancelTransfer(id).catch((err: unknown) => {
      deps.log.warn('a transfer was not cancelled', { peer: t.peer, error: errText(err) });
    });
    queue('ending', () => settle(t));
  };

  const moved = (t: Live): void => {
    if (t.over) return;
    if (t.stall !== undefined) deps.timers.clearTimeout(t.stall);
    t.stall = deps.timers.setTimeout(() => expire(t.id, 'stalled'), FILES_LIMITS.stallMs);
  };

  const sinkFor = (t: Live): FileSink => ({
    begin: async (file: IncomingFile): Promise<FileWriter> => {
      if (t.over) throw new Error('the transfer ended');
      const stop = (why: Refusal, text: string): never => {
        t.refusals.add(why);
        throw new Error(text);
      };
      if (t.begun >= FILES_LIMITS.perOffer || file.count > FILES_LIMITS.perOffer) stop('too-many', 'more files than the limit');
      if (file.name.includes('\u0001')) stop('too-many', 'a file inside a folder');
      if (file.bytes > t.maxBytes) stop('too-large', 'a file over the limit');
      t.begun += 1;
      moved(t);
      const sniffer = createSniffer(file.name);
      // The first bytes wait here until they show the kind.
      const head: Uint8Array[] = [];
      let got = 0;
      let out: InboundWriter | undefined;
      let refused = false;
      const open = async (): Promise<InboundWriter> => {
        // With no type the store picks one from the bytes and the name.
        const contentType = sniffer.early() ?? (t.anyType ? undefined : textType(file.name));
        const made = deps.open({ ...(contentType !== undefined ? { contentType } : {}), name: file.name, maxBytes: file.bytes });
        out = made;
        t.writer = made;
        for (const chunk of head.splice(0)) await made.write(chunk);
        return made;
      };
      const close = async (): Promise<void> => {
        head.length = 0;
        const made = out;
        out = undefined;
        if (!made) return;
        if (t.writer === made) t.writer = undefined;
        await made.cancel();
      };
      // The rest of the file is read and dropped, so the files after it still come.
      const wrongType = async (): Promise<void> => {
        refused = true;
        t.refusals.add('wrong-type');
        await close();
      };
      const stored = async <T>(work: () => Promise<T>): Promise<T> => {
        try {
          return await work();
        } catch (err) {
          if (!t.over) deps.log.warn('a received file was not saved', { from: t.peer, error: errText(err) });
          throw err;
        }
      };
      return {
        write: async (chunk) => {
          if (t.over) throw new Error('the transfer ended');
          got += chunk.byteLength;
          if (got > file.bytes) stop('damaged', 'more bytes than the file named');
          if (!refused) {
            sniffer.push(chunk);
            const made = out;
            if (!t.anyType && sniffer.isOther()) await wrongType();
            else if (made) await stored(() => made.write(chunk));
            else if (sniffer.ready()) {
              head.push(chunk);
              await stored(open);
            } else head.push(chunk.slice());
          }
          moved(t);
        },
        finish: async () => {
          if (t.over) throw new Error('the transfer ended');
          if (refused) return;
          const found = sniffer.end();
          if (got === 0 || (found.kind === 'other' && !t.anyType)) {
            await wrongType();
            return;
          }
          const saved = await stored(async () => (out ?? (await open())).finish());
          out = undefined;
          t.writer = undefined;
          if (t.over) {
            await discard([saved.path]);
            throw new Error('the transfer ended');
          }
          t.kept.push({
            path: saved.path,
            contentType: found.kind === 'other' ? (saved.contentType ?? 'application/octet-stream') : found.contentType,
            kind: found.kind === 'image' ? 'image' : 'document',
            name: baseName(file.name),
            bytes: file.bytes,
            attach: found.kind !== 'other' && file.bytes <= SMALL_FILE_BYTES,
          });
        },
        abort: close,
      };
    },
  });

  const decline = async (id: string): Promise<void> => {
    await session.declineFileOffer(id).catch((err: unknown) => {
      deps.log.warn('a file offer was not declined', { error: errText(err) });
    });
  };

  const onOffer = async (ev: FileOfferEvent): Promise<void> => {
    const from = normalizeName(ev.from);
    const policy = readPolicy(deps.getCfg());
    const verdict = await gate(from, policy);
    if (stopped) return;
    // Anyone not allowed gets no answer, because an answer costs a send.
    if (verdict !== 'allow') {
      if (verdict === 'stranger' && policy.files.sendFile) deps.stranger(from, ev.fromDisplay);
      return;
    }
    if (!policy.files.sendFile) {
      await decline(ev.id);
      return;
    }
    const owner = isOwner(from, policy);
    const maxBytes = fileLimit(policy.files, owner);
    const refusal: Refusal | undefined =
      ev.folder || ev.count > FILES_LIMITS.perOffer ? 'too-many' : ev.totalBytes > Math.max(1, ev.count) * maxBytes ? 'too-large' : undefined;
    if (refusal !== undefined) {
      await decline(ev.id);
      refuse(from, refusal, maxBytes);
      return;
    }
    const free = await deps.free();
    if (stopped) return;
    if (free === undefined) deps.log.info('the free space of the disk could not be read', { from });
    else {
      // The transfers that run are counted whole, whatever they have written.
      const running = [...live.values()].reduce((sum, other) => sum + other.total, 0);
      if (free < ev.totalBytes + running + FILES_LIMITS.spareBytes) {
        deps.log.warn('declining a file offer the disk has no room for', { from, free, offered: ev.totalBytes, running, spare: FILES_LIMITS.spareBytes });
        await decline(ev.id);
        deps.refuse(from, 'no-space');
        return;
      }
    }
    const slot = deps.slots.take(from, 'send-file', owner ? FILES_LIMITS.active : FILES_LIMITS.perPerson);
    if (slot !== 'ok') {
      await decline(ev.id);
      deps.refuse(from, slot);
      return;
    }
    // The files that wait go with the files of this transfer.
    const waiting = batches.get(from);
    if (waiting?.timer !== undefined) {
      deps.timers.clearTimeout(waiting.timer);
      waiting.timer = undefined;
    }
    const t: Live = {
      id: ev.id, peer: from, display: ev.fromDisplay, owner, anyType: owner && policy.files.anyType, maxBytes, total: ev.totalBytes, begun: 0, kept: [], refusals: new Set(), over: false,
    };
    live.set(ev.id, t);
    moved(t);
    t.deadline = deps.timers.setTimeout(() => expire(ev.id, 'took too long'), deadlineMs(ev.totalBytes));
    try {
      await session.acceptFileOffer(ev.id, sinkFor(t));
    } catch (err) {
      deps.log.warn('a file offer was not accepted', { from, error: errText(err) });
      if (end(ev.id)) await settle(t);
    }
  };

  const onTransfer = async (ev: TransferEvent): Promise<void> => {
    if (ev.direction === 'out') return;
    const t = live.get(ev.id);
    if (!t) return;
    if (!ENDINGS.has(ev.state)) {
      moved(t);
      return;
    }
    end(ev.id);
    await settle(t, ev.failure);
  };

  const offs = [
    session.on('fileOffer', (ev) => queue('offer', () => onOffer(ev))),
    session.on('transfer', (ev) => queue('transfer', () => onTransfer(ev))),
  ];

  return {
    stop(): void {
      stopped = true;
      for (const off of offs) off();
      for (const id of [...live.keys()]) end(id);
      const paths = [...ended].flatMap((t) => t.kept.splice(0).map((file) => file.path));
      ended.clear();
      for (const batch of batches.values()) {
        if (batch.timer !== undefined) deps.timers.clearTimeout(batch.timer);
        paths.push(...batch.files.map((file) => file.path));
      }
      batches.clear();
      if (paths.length === 0) return;
      deps.log.info('removing the files that were not handed over', { files: paths.length });
      tail = tail.then(() => discard(paths));
    },
    idle: () => tail,
  };
}
