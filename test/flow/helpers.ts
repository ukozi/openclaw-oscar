import { oscarPlugin, startAccount } from '../../src/channel.js';
import { resolveAccount } from '../../src/config.js';
import { IM_TIMING } from '../../src/inbound/im.js';
import { FILES_LIMITS } from '../../src/inbound/media-gate.js';
import { NOTICE_TIMING } from '../../src/notice.js';
import { getRuntime, resetRuntimeForTests, setHost } from '../../src/runtime.js';
import { sdk } from '../fake/openclaw.js';
import type { FakeOscarServer, FakePeer } from 'open-oscar-client-kit/testing';
import { startServer } from '../fake/kit.js';
import type { ServerOptions } from '../fake/kit.js';

const ICBM = 0x04;
const ICBM_SEND = 0x06;
const ICBM_TYPING = 0x14;

// How long a flow waits after a person's last transfer before it hands over the files.
export const FLOW_QUIET_MS = 500;

export type Flow = {
  server: FakeOscarServer; cfgRef: { current: Record<string, unknown> }; status(): Record<string, unknown>;
  peer(name: string): FakePeer; restart(): Promise<void>; stop(): Promise<void>;
};

export async function waitFor(check: () => boolean, ms = 8000, what = 'condition'): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const latin1 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('latin1');

function imRecipient(body: Uint8Array): string | null {
  if (body.length < 11) return null;
  const length = body[10] ?? 0;
  return latin1(body.subarray(11, 11 + length)).replace(/ /g, '').toLowerCase();
}

export function snacsReferencing(server: FakeOscarServer, bot: string, name: string): { family: number; subtype: number }[] {
  return server.snacsFrom(bot).filter((s) => {
    if (s.conn === 'auth') return false;
    if (s.family === ICBM && (s.subtype === ICBM_SEND || s.subtype === ICBM_TYPING)) return imRecipient(s.body) === name;
    return latin1(s.body).toLowerCase().includes(name);
  }).map((s) => ({ family: s.family, subtype: s.subtype }));
}

export function imsSentTo(server: FakeOscarServer, bot: string, name: string): number {
  const cookies = server.snacsFrom(bot)
    .filter((s) => s.family === ICBM && s.subtype === ICBM_SEND && imRecipient(s.body) === name)
    .map((s) => Buffer.from(s.body.subarray(0, 8)).toString('hex'));
  return new Set(cookies).size;
}

const ICBM_CLIENT_ERR = 0x0b;

// Every ICBM the bot addressed to the name: IMs, rendezvous answers, client errors and typing.
export function icbmsSentTo(server: FakeOscarServer, bot: string, name: string): { subtype: number }[] {
  return server.snacsFrom(bot)
    .filter((s) => s.conn !== 'auth' && s.family === ICBM && [ICBM_SEND, ICBM_CLIENT_ERR, ICBM_TYPING].includes(s.subtype) && imRecipient(s.body) === name)
    .map((s) => ({ subtype: s.subtype }));
}

export function imsNaming(server: FakeOscarServer, bot: string, name: string): { to: string; cookie: string }[] {
  const byCookie = new Map<string, { to: string; cookie: string }>();
  for (const s of server.snacsFrom(bot)) {
    if (s.conn === 'auth' || s.family !== ICBM || s.subtype !== ICBM_SEND) continue;
    if (!latin1(s.body).toLowerCase().includes(name)) continue;
    const cookie = Buffer.from(s.body.subarray(0, 8)).toString('hex');
    byCookie.set(cookie, { to: imRecipient(s.body) ?? '', cookie });
  }
  return [...byCookie.values()];
}

export async function startFlow(opts: { sec?: Record<string, unknown>; host?: Record<string, unknown>; server?: ServerOptions; expectOnline?: boolean } = {}): Promise<Flow> {
  sdk.reset();
  resetRuntimeForTests();
  Object.assign(IM_TIMING, { debounceMs: 30, replyCooldownMs: 0, replaySettleMs: 200 });
  FILES_LIMITS.quietMs = FLOW_QUIET_MS;
  NOTICE_TIMING.windowMs = 3600_000;

  const server = await startServer(opts.server ?? {});
  server.addUser('botone', 'hunter22');
  for (const name of ['alice', 'bob', 'mallory', 'trudy', 'victor']) server.addUser(name, `pw-${name}`);

  const cfgRef = {
    current: {
      commands: { config: true },
      ...opts.host,
      channels: { oscar: { host: '127.0.0.1', port: server.port, tls: false, redirect: 'pin', screenName: 'botone', password: 'hunter22', owners: ['alice'], allowFrom: ['bob'], typing: false, ...opts.sec } },
    } as Record<string, unknown>,
  };
  setHost({ config: { current: () => cfgRef.current } });
  sdk.usePlugin(oscarPlugin);

  let status: Record<string, unknown> = { accountId: 'default' };
  let abort = new AbortController();
  let parked: Promise<void> = Promise.resolve();
  const run = async (): Promise<void> => {
    abort = new AbortController();
    parked = startAccount({
      cfg: cfgRef.current, accountId: 'default', account: resolveAccount(cfgRef.current, 'default'), runtime: {}, abortSignal: abort.signal,
      log: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
      getStatus: () => status, setStatus: (next: Record<string, unknown>) => { status = next; },
    } as never);
    if (opts.expectOnline !== false) {
      await waitFor(() => getRuntime('default')?.session.getState().phase === 'online', 10_000, 'the bot to sign on');
    }
  };
  await run();

  return {
    server, cfgRef, status: () => status,
    peer: (name) => server.peer(name),
    async restart(): Promise<void> {
      abort.abort();
      await parked;
      await run();
    },
    async stop(): Promise<void> {
      abort.abort();
      await parked;
      await server.stop();
      setHost(undefined);
      Object.assign(IM_TIMING, { debounceMs: 2000, replyCooldownMs: 2000, replaySettleMs: 3000 });
      FILES_LIMITS.quietMs = 2000;
      NOTICE_TIMING.windowMs = 3600_000;
    },
  };
}
