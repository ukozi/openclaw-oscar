import { readPolicy, smallLimit } from '../config.js';
import type { RootPolicy } from '../config.js';
import { copy } from '../copy.js';
import { normalizeName } from '../names.js';
import type { Logger } from '../oscar/index.js';
import { roleOf } from '../policy.js';

export const FILES_LIMITS = {
  perOffer: 3, perSend: 3, perTurn: 10, active: 16, perPerson: 4, quietMs: 2000, idleMs: 300_000, stallMs: 180_000, transferMs: 900_000, minBytesPerSecond: 262_144, spareBytes: 1024 ** 3, refusalCooldownMs: 60_000, textChars: 8000,
};

// An offer has the time its total needs at the slowest rate, and never less than transferMs.
export function deadlineMs(totalBytes: number): number {
  return Math.max(FILES_LIMITS.transferMs, Math.ceil(totalBytes / FILES_LIMITS.minBytesPerSecond) * 1000);
}

export type Refusal = 'too-large' | 'wrong-type' | 'too-many' | 'busy' | 'busy-others' | 'damaged' | 'no-space';
// silent: the bot itself, a teammate bot, or a listed person the host does not admit.
export type GateResult = 'allow' | 'stranger' | 'silent';
export type TransferKind = 'direct-im' | 'send-file' | 'send-file-out';

export async function senderGate(p: {
  from: string;
  self: string;
  policy: RootPolicy;
  admit: (from: string, policy: RootPolicy) => Promise<boolean>;
}): Promise<GateResult> {
  const from = normalizeName(p.from);
  if (!from || from === normalizeName(p.self)) return 'silent';
  const role = roleOf(from, p.policy);
  if (role === 'bot') return 'silent';
  if (role === 'unlisted') return 'stranger';
  return (await p.admit(from, p.policy)) ? 'allow' : 'silent';
}

// Asked by the client before it keeps an offer. False leaves the offer with no answer.
export function offerRule(p: {
  self: () => string;
  getCfg: () => unknown;
  log: Logger;
  stranger: (name: string, display: string) => void;
}): (kind: Exclude<TransferKind, 'send-file-out'>, from: string) => boolean {
  return (kind, display) => {
    try {
      const from = normalizeName(display);
      if (!from || from === normalizeName(p.self())) return false;
      const policy = readPolicy(p.getCfg());
      const role = roleOf(from, policy);
      if (role !== 'unlisted') return role !== 'bot';
      if (kind === 'direct-im' ? policy.files.directIm : policy.files.sendFile) p.stranger(from, display);
    } catch (err) {
      p.log.warn('an offer could not be checked', { error: err instanceof Error ? err.message : String(err) });
    }
    return false;
  };
}

export class Slots {
  private readonly held = new Map<string, number>();
  private total = 0;

  // most: the slots one person may hold for this kind.
  take(peer: string, kind: TransferKind, most = 1): 'ok' | 'busy' | 'busy-others' {
    const key = slotKey(peer, kind);
    const mine = this.held.get(key) ?? 0;
    if (mine >= most) return 'busy';
    if (this.total >= FILES_LIMITS.active) return 'busy-others';
    this.held.set(key, mine + 1);
    this.total += 1;
    return 'ok';
  }

  release(peer: string, kind: TransferKind): void {
    const key = slotKey(peer, kind);
    const mine = this.held.get(key) ?? 0;
    if (mine === 0) return;
    if (mine === 1) this.held.delete(key);
    else this.held.set(key, mine - 1);
    this.total -= 1;
  }

  active(): number {
    return this.total;
  }
}

function slotKey(peer: string, kind: TransferKind): string {
  return `${kind}:${normalizeName(peer)}`;
}

export function createRefusals(p: {
  getCfg: () => unknown;
  now: () => number;
  log: Logger;
  send: (to: string, text: string) => Promise<void>;
}): (to: string, why: Refusal, maxBytes?: number) => void {
  const lastAt = new Map<string, number>();
  return (to, why, maxBytes) => {
    const name = normalizeName(to);
    const at = p.now();
    for (const [key, sent] of lastAt) if (at - sent >= FILES_LIMITS.refusalCooldownMs) lastAt.delete(key);
    const key = `${why}:${name}`;
    if (!name || lastAt.has(key)) return;
    lastAt.set(key, at);
    const maxMb = Math.round((maxBytes ?? smallLimit(readPolicy(p.getCfg()).files)) / (1024 * 1024));
    p.send(name, copy.fileRefused(why, maxMb)).catch((err: unknown) => {
      p.log.warn('refusal was not delivered', { to: name, why, error: err instanceof Error ? err.message : String(err) });
    });
  };
}

// attach false: no media fact, the agent gets the saved path in the text of the turn.
export type TurnMedia = { path: string; contentType: string; kind: 'image' | 'document'; name: string; bytes: number; via: Exclude<TransferKind, 'send-file-out'>; attach: boolean };
// held: the intake waited already, so the turn starts with no debounce.
export type MediaEvent = { from: string; fromDisplay: string; text: string; media: TurnMedia[]; held?: boolean };
