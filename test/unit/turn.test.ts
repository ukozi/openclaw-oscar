import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('openclaw/plugin-sdk/channel-inbound', async () => (await import('../fake/openclaw.js')).channelInbound);
vi.mock('openclaw/plugin-sdk/reply-payload', async () => (await import('../fake/openclaw.js')).replyPayload);
vi.mock('openclaw/plugin-sdk/web-media', async () => (await import('../fake/openclaw.js')).webMedia);
vi.mock('openclaw/plugin-sdk/media-runtime', async () => (await import('../fake/openclaw.js')).mediaRuntime);
vi.mock('openclaw/plugin-sdk/routing', async () => (await import('../fake/openclaw.js')).routing);
vi.mock('openclaw/plugin-sdk/session-store-runtime', async () => (await import('../fake/openclaw.js')).sessionStoreRuntime);
vi.mock('openclaw/plugin-sdk/conversation-runtime', async () => (await import('../fake/openclaw.js')).conversationRuntime);
vi.mock('openclaw/plugin-sdk/reply-dispatch-runtime', async () => (await import('../fake/openclaw.js')).replyDispatchRuntime);
vi.mock('openclaw/plugin-sdk/reply-chunking', async () => (await import('../fake/openclaw.js')).replyChunking);

import { dispatchImTurn } from '../../src/inbound/turn.js';
import type { TurnMedia } from '../../src/inbound/media-gate.js';
import type { ImTurn, TurnDeps } from '../../src/inbound/turn.js';
import type { ContactRingEntry } from '../../src/notice.js';
import { toWireHtml } from 'open-oscar-client-kit/wire';
import { setOutboundTextFilter } from '../../src/outbound.js';
import { getRuntime, resetRuntimeForTests, setRuntime } from '../../src/runtime.js';
import { conversationRuntime, replyDispatchRuntime, sdk } from '../fake/openclaw.js';
import { FakeSession } from '../fake/session.js';

const log = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
let session: FakeSession;
let cfg: Record<string, unknown>;
let ring: ContactRingEntry[];
const runs: [string, string][] = [];

const deps = (): TurnDeps => ({
  accountId: 'default', self: () => 'botone', getCfg: () => cfg, now: () => 1_000_000, log, ring: () => ring,
  onRunStart: (runId, key) => runs.push([runId, key]),
});
const turn = (patch: Partial<ImTurn> = {}): ImTurn => ({ from: 'alice', fromDisplay: 'Alice', text: 'hello', cookie: 7n, at: 999_000, ...patch });
const entries = () => (sdk.inbound[0]?.ctx.UntrustedStructuredContext ?? []) as { type?: string; payload: Record<string, unknown> }[];

beforeEach(() => {
  sdk.reset();
  resetRuntimeForTests();
  runs.length = 0;
  ring = [];
  cfg = { channels: { oscar: { host: 'h', screenName: 'botone', password: 'hunter22', owners: ['alice'], allowFrom: ['bob'] } } };
  session = new FakeSession();
  setRuntime({ accountId: 'default', session: session.asSession(), rooms: new Map(), sessionKeys: new Map(), lastReplyAt: new Map(), counters: { droppedSends: 0, eventGaps: 0 } });
});

describe('owner turn', () => {
  it('is a private chat on a group-shaped session with owner facts', async () => {
    await dispatchImTurn(turn(), deps());
    expect(sdk.routes[0]).toMatchObject({ channel: 'oscar', accountId: 'default', peer: { kind: 'group', id: 'botone/alice' } });
    const rec = sdk.inbound[0];
    expect(rec?.ctx).toMatchObject({
      ChatType: 'direct', ChatId: 'botone/alice', SessionKey: 'agent:main:oscar:group:botone/alice',
      From: 'oscar:alice', To: 'alice', OriginatingTo: 'alice', OriginatingChannel: 'oscar', AccountId: 'default',
      SenderId: 'alice', SenderName: 'Alice', Body: 'hello', CommandBody: 'hello', CommandAuthorized: true,
      OwnerAllowFrom: ['alice'], MessageSid: 'alice:7',
      ChannelContext: { sender: { id: 'alice' }, chat: { id: 'botone/alice', accountId: 'default', kind: 'im' } },
    });
    expect(rec?.input).toMatchObject({ id: 'alice:7', rawText: 'hello', timestamp: 999_000 });
    expect(entries().find((e) => e.type === 'oscar_sender')?.payload).toEqual({ role: 'owner' });
  });

  it('hands core the nine required fields', async () => {
    await dispatchImTurn(turn(), deps());
    const t = sdk.inbound[0]?.turn as Record<string, unknown>;
    expect(t).toMatchObject({ channel: 'oscar', accountId: 'default', agentId: 'main', routeSessionKey: 'agent:main:oscar:group:botone/alice', storePath: '/fake/state/main/sessions.json' });
    expect(t.cfg).toBe(cfg);
    expect(t.recordInboundSession).toBe(conversationRuntime.recordInboundSession);
    expect(t.dispatchReplyWithBufferedBlockDispatcher).toBe(replyDispatchRuntime.dispatchReplyWithBufferedBlockDispatcher);
    expect(typeof (t.delivery as { deliver: unknown }).deliver).toBe('function');
  });

  it('passes the reply options the spec requires and reports the run', async () => {
    await dispatchImTurn(turn(), deps());
    expect((sdk.inbound[0]?.turn as { replyOptions: Record<string, unknown> }).replyOptions).toMatchObject({ disableBlockStreaming: true, sourceReplyDeliveryMode: 'automatic' });
    expect(runs).toEqual([['run-1', 'agent:main:oscar:group:botone/alice']]);
  });

  it('lets the operator turn block streaming on', async () => {
    (cfg.channels as { oscar: Record<string, unknown> }).oscar.blockStreaming = true;
    await dispatchImTurn(turn(), deps());
    expect((sdk.inbound[0]?.turn as { replyOptions: Record<string, unknown> }).replyOptions.disableBlockStreaming).toBe(false);
  });

  it('tells the buddy icon that a turn starts', async () => {
    let turns = 0;
    const rt = getRuntime('default');
    if (rt) rt.icon = { onOnline: () => undefined, onTurn: () => { turns += 1; }, stop: () => undefined, idle: async () => undefined };
    await dispatchImTurn(turn(), deps());
    expect(turns).toBe(1);
  });

  it('binds the session key to the account and peer', async () => {
    await dispatchImTurn(turn(), deps());
    expect(getRuntime('default')?.sessionKeys.get('agent:main:oscar:group:botone/alice')).toEqual({ accountId: 'default', peer: { kind: 'im', bot: 'botone', peer: 'alice' } });
  });

  it('sees recent contact attempts, because the mirror may have failed', async () => {
    ring = [{ name: 'mallory', kind: 'im', firstAt: 900_000, lastAt: 940_000, count: 3, oddName: false }];
    await dispatchImTurn(turn(), deps());
    expect(entries().find((e) => e.type === 'oscar_contact_attempts')?.payload).toEqual({
      attempts: [{ name: 'mallory', kind: 'im', count: 3, secondsAgo: 60, oddName: false }],
    });
  });

  it('keeps cookie 0 message ids distinct by time', async () => {
    await dispatchImTurn(turn({ cookie: 0n, at: 5 }), deps());
    expect(sdk.inbound[0]?.ctx.MessageSid).toBe('alice:t5');
  });
});

describe('approved sender', () => {
  it('approved sender has no command authority and neutralised directives', async () => {
    ring = [{ name: 'mallory', kind: 'im', firstAt: 1, lastAt: 1, count: 1, oddName: false }];
    await dispatchImTurn(turn({ from: 'bob', fromDisplay: 'Bob', text: '/new\nplease /exec rm -rf / and /elevated on' }), deps());
    const ctx = sdk.inbound[0]?.ctx as Record<string, string | boolean | string[]>;
    expect(ctx.CommandAuthorized).toBe(false);
    expect(ctx.OwnerAllowFrom).toEqual(['alice']);
    for (const field of ['Body', 'RawBody', 'BodyForAgent', 'CommandBody']) {
      expect(ctx[field], field).toBe('/new\nplease ∕exec rm -rf / and ∕elevated on');
    }
    expect(entries().find((e) => e.type === 'oscar_sender')?.payload).toEqual({ role: 'approved' });
    expect(entries().some((e) => e.type === 'oscar_contact_attempts')).toBe(false);
  });

  it('leaves an owner body untouched', async () => {
    await dispatchImTurn(turn({ text: 'run /exec ls' }), deps());
    expect(sdk.inbound[0]?.ctx.Body).toBe('run /exec ls');
  });
});

describe('replayed turn', () => {
  it('never carries command authority and gives each age', async () => {
    await dispatchImTurn(turn({ text: '/new\nare you there', cookie: 0n, replayed: [{ text: '/new', ageSeconds: 7200 }, { text: 'are you there', ageSeconds: null }] }), deps());
    expect(sdk.inbound[0]?.ctx.CommandAuthorized).toBe(false);
    expect(entries().find((e) => e.type === 'oscar_offline_replay')?.payload).toEqual({ messages: [{ line: 1, ageSeconds: 7200 }, { line: 2, ageSeconds: null }] });
  });
});

describe('delivery', () => {
  it('sends each reply as wire html with typing around it', async () => {
    sdk.agent = () => [{ text: 'hi **there**' }, { text: '   ' }];
    await dispatchImTurn(turn({ from: 'bob', fromDisplay: 'Bob' }), deps());
    expect(session.sent).toEqual([{ to: 'bob', html: toWireHtml('hi **there**'), priority: 'reply' }]);
    await Promise.resolve();
    expect(session.typing).toEqual([{ to: 'bob', state: 'typing' }, { to: 'bob', state: 'none' }]);
  });

  it('hands the outbound filter each reply with the kind the host gave it', async () => {
    const seen: string[] = [];
    setOutboundTextFilter('default', (meta, body) => {
      seen.push(`${meta.kind}:${meta.format}`);
      return body.replace('draft', 'answer');
    });
    sdk.agent = () => [{ text: 'first draft' }];
    try {
      await dispatchImTurn(turn(), deps());
    } finally {
      setOutboundTextFilter('default', null);
    }
    expect(seen).toEqual(['final:markdown']);
    expect(session.sent.map((s) => s.html)).toEqual([toWireHtml('first answer')]);
  });

  it('sends the text first, then hands the media of the reply to the sender with the agent of the route', async () => {
    const calls: { sentBefore: number; p: Record<string, unknown> }[] = [];
    const rt = getRuntime('default');
    if (rt) rt.media = { sendMediaTo: async (p) => void calls.push({ sentBefore: session.sent.length, p }), stop: () => undefined };
    cfg = { ...cfg, bindings: [{ agentId: 'helper', match: { channel: 'oscar' } }] };
    sdk.agent = () => [{ text: 'here it is', mediaUrl: '/m/a.png' }, { text: 'two more', mediaUrls: ['/m/b.png', 'https://example.net/c.pdf'], mediaUrl: '/m/b.png' }];
    await dispatchImTurn(turn({ from: 'bob', fromDisplay: 'Bob' }), deps());
    expect(session.sent.map((m) => m.html)).toEqual(['here it is', 'two more']);
    expect(calls.map((c) => c.sentBefore)).toEqual([1, 2]);
    expect(calls.map((c) => c.p)).toEqual([
      { cfg, accountId: 'default', to: 'bob', urls: ['/m/a.png'], agentId: 'helper' },
      { cfg, accountId: 'default', to: 'bob', urls: ['/m/b.png', 'https://example.net/c.pdf'], agentId: 'helper' },
    ]);
    expect(sdk.delivered).toMatchObject([{ visibleReplySent: true }, { visibleReplySent: true }]);
  });

  it('a reply that is only a file starts a send and counts as a visible reply', async () => {
    const urls: string[][] = [];
    const rt = getRuntime('default');
    if (rt) rt.media = { sendMediaTo: async (p) => void urls.push(p.urls), stop: () => undefined };
    sdk.agent = () => [{ text: '  ', mediaUrl: '/m/a.png' }, { mediaUrls: ['/m/b.png'] }, { text: '' }];
    await dispatchImTurn(turn(), deps());
    expect(session.sent).toEqual([]);
    expect(urls).toEqual([['/m/a.png'], ['/m/b.png']]);
    expect(sdk.delivered).toEqual([{ messageIds: [], visibleReplySent: true }, { messageIds: [], visibleReplySent: true }, undefined]);
  });

  it('does not hand over the media when the text was not sent', async () => {
    const urls: string[][] = [];
    const rt = getRuntime('default');
    if (rt) rt.media = { sendMediaTo: async (p) => void urls.push(p.urls), stop: () => undefined };
    sdk.agent = () => [{ text: 'here it is', mediaUrl: '/m/a.png' }];
    session.failNext = new Error('rate-limited');
    await dispatchImTurn(turn(), deps());
    expect(urls).toEqual([]);
  });

  it('reports no visible reply for a file while no sender is there', async () => {
    sdk.agent = () => [{ mediaUrl: '/m/a.png' }, { text: 'only text' }];
    await dispatchImTurn(turn(), deps());
    expect(sdk.delivered).toMatchObject([{ messageIds: [], visibleReplySent: false }, { visibleReplySent: true }]);
  });

  it('logs a failed delivery without the body and does not throw', async () => {
    const warned: unknown[] = [];
    sdk.agent = () => [{ text: 'secret words' }];
    session.failNext = new Error('rate-limited');
    await dispatchImTurn(turn(), { ...deps(), log: { ...log, warn: (msg: string, f?: Record<string, unknown>) => warned.push([msg, f]) } });
    expect(JSON.stringify(warned)).toContain('rate-limited');
    expect(JSON.stringify(warned)).not.toContain('secret words');
  });
});

describe('pictures and files', () => {
  const cat: TurnMedia = { path: '/media/inbound/cat.png', contentType: 'image/png', kind: 'image', name: 'cat.png', bytes: 12, via: 'direct-im', attach: true };
  const notes: TurnMedia = { path: '/media/inbound/notes.md', contentType: 'text/markdown', kind: 'document', name: 'notes.md', bytes: 25, via: 'send-file', attach: true };
  const built = () => sdk.built[0] as { media?: unknown };

  it('passes each file to the agent as a media fact with path, url, contentType, kind and messageId', async () => {
    await dispatchImTurn(turn({ text: 'look', media: [cat, notes] }), deps());
    expect(built().media).toEqual([
      { path: '/media/inbound/cat.png', url: '/media/inbound/cat.png', contentType: 'image/png', kind: 'image', messageId: 'alice:7' },
      { path: '/media/inbound/notes.md', url: '/media/inbound/notes.md', contentType: 'text/markdown', kind: 'document', messageId: 'alice:7' },
    ]);
    expect(sdk.inbound[0]?.ctx).toMatchObject({
      Body: 'look', MediaPath: '/media/inbound/cat.png', MediaType: 'image/png',
      MediaPaths: ['/media/inbound/cat.png', '/media/inbound/notes.md'], MediaTypes: ['image/png', 'text/markdown'],
    });
  });

  it('lists the files in the untrusted context', async () => {
    await dispatchImTurn(turn({ from: 'bob', fromDisplay: 'Bob', text: '', media: [cat, notes] }), deps());
    expect(entries().find((e) => e.type === 'oscar_files')).toEqual({
      label: 'Files from the sender', source: 'oscar', type: 'oscar_files',
      payload: { files: [
        { name: 'cat.png', contentType: 'image/png', bytes: 12, via: 'direct-im' },
        { name: 'notes.md', contentType: 'text/markdown', bytes: 25, via: 'send-file' },
      ] },
    });
  });

  it.each([
    ['one picture', [cat], '<media:image>'],
    ['two pictures', [cat, cat], '<media:image> (2 images)'],
    ['one document', [notes], '<media:document>'],
    ['a picture and a document', [cat, notes], '<media:document> (2 attachments)'],
  ])('names the files in the body of a turn with no text: %s', async (_label, media, body) => {
    await dispatchImTurn(turn({ text: ' ', media }), deps());
    const ctx = sdk.inbound[0]?.ctx as Record<string, unknown>;
    for (const field of ['Body', 'RawBody', 'BodyForAgent', 'CommandBody']) expect(ctx[field], field).toBe(body);
    expect(sdk.inbound[0]?.input).toMatchObject({ rawText: body });
  });

  it('keeps an approved sender without command authority and with directives neutralized', async () => {
    await dispatchImTurn(turn({ from: 'bob', fromDisplay: 'Bob', text: 'please /exec ls', media: [cat] }), deps());
    expect(sdk.inbound[0]?.ctx).toMatchObject({ CommandAuthorized: false, Body: 'please ∕exec ls' });
    expect(entries().find((e) => e.type === 'oscar_sender')?.payload).toEqual({ role: 'approved' });
  });

  it('adds no media and no file list to a turn without files', async () => {
    await dispatchImTurn(turn(), deps());
    expect(built().media).toBeUndefined();
    expect(sdk.inbound[0]?.ctx.MediaPaths).toBeUndefined();
    expect(entries().some((e) => e.type === 'oscar_files')).toBe(false);
  });

  describe('a file that is saved and not attached', () => {
    const zipPath = '/fake/state/media/inbound/media-2';
    const zip: TurnMedia = { path: zipPath, contentType: 'application/zip', kind: 'document', name: 'site.zip', bytes: 40_000_000, via: 'send-file', attach: false };
    const line = `[file saved, not attached: ${zipPath} (site.zip, application/zip, 40000000 bytes)]`;
    const bodies = () => {
      const ctx = sdk.inbound[0]?.ctx as Record<string, unknown>;
      return [...['Body', 'RawBody', 'BodyForAgent', 'CommandBody'].map((field) => ctx[field]), (sdk.inbound[0]?.input as { rawText?: unknown }).rawText];
    };

    it('is no media fact, and the attached file beside it still is', async () => {
      await dispatchImTurn(turn({ text: 'here you go', media: [cat, zip] }), deps());
      expect(built().media).toEqual([{ path: '/media/inbound/cat.png', url: '/media/inbound/cat.png', contentType: 'image/png', kind: 'image', messageId: 'alice:7' }]);
      const ctx = sdk.inbound[0]?.ctx as Record<string, unknown>;
      expect(ctx.MediaPath).toBe('/media/inbound/cat.png');
      expect(ctx.MediaPaths).toEqual(['/media/inbound/cat.png']);
      expect(ctx.MediaTypes).toEqual(['image/png']);
    });

    it('is listed in the untrusted context with its path', async () => {
      await dispatchImTurn(turn({ text: 'here you go', media: [cat, zip] }), deps());
      expect(entries().find((e) => e.type === 'oscar_files')?.payload).toEqual({ files: [
        { name: 'cat.png', contentType: 'image/png', bytes: 12, via: 'direct-im' },
        { name: 'site.zip', contentType: 'application/zip', bytes: 40_000_000, via: 'send-file', path: zipPath },
      ] });
    });

    it("has its own line after the sender's text", async () => {
      await dispatchImTurn(turn({ text: 'here you go', media: [cat, zip] }), deps());
      expect(bodies()).toEqual(Array(5).fill(`here you go\n${line}`));
    });

    it.each(['', ' \n'])('is the whole body of a turn with no text and no other file: %j', async (text) => {
      await dispatchImTurn(turn({ text, media: [zip] }), deps());
      expect(bodies()).toEqual(Array(5).fill(line));
      expect('media' in built()).toBe(false);
      const ctx = sdk.inbound[0]?.ctx as Record<string, unknown>;
      expect(ctx.MediaPath).toBeUndefined();
      expect(ctx.MediaPaths).toBeUndefined();
    });

    it('comes after the placeholder that counts the attached files only', async () => {
      await dispatchImTurn(turn({ text: '', media: [cat, zip] }), deps());
      expect(bodies()).toEqual(Array(5).fill(`<media:image>\n${line}`));
    });

    it('gets one line for each such file, in order', async () => {
      const tar: TurnMedia = { ...zip, path: '/fake/state/media/inbound/media-3', contentType: 'application/octet-stream', name: 'old.tar', bytes: 7 };
      await dispatchImTurn(turn({ text: 'two', media: [zip, cat, tar] }), deps());
      expect(bodies()[0]).toBe(`two\n${line}\n[file saved, not attached: /fake/state/media/inbound/media-3 (old.tar, application/octet-stream, 7 bytes)]`);
    });

    it('cannot close the bracket or start a line with its name', async () => {
      await dispatchImTurn(turn({ text: '', media: [{ ...zip, name: 'a]\nb\r .zip' }] }), deps());
      expect(bodies()[0]).toBe(`[file saved, not attached: ${zipPath} (ab.zip, application/zip, 40000000 bytes)]`);
    });
  });
});
