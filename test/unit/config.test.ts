import { describe, expect, it } from 'vitest';
import {
  RELOAD_NOOP_PREFIXES, ROOM_CHUNK_MAX, ROOT_ONLY_KEYS, buddyList, configProblems, defaultAccountId, listAccountIds,
  OscarConfigSchema, SMALL_FILE_BYTES, UI_HINTS, fileLimit, oscarChannelConfigSchema, readPolicy, resolveAccount, rosterHash, smallLimit,
} from '../../src/config.js';
import type { ChainConfig } from '../../src/config.js';

type Sec = Record<string, unknown>;
const cfgOf = (sec: Sec) => ({ channels: { oscar: sec } });
const good = (): Sec => ({
  host: 'oscar.example.net', screenName: 'Bot One', password: 'hunter22',
  owners: ['Alice'], allowFrom: ['alice', 'Bob'],
});

describe('accounts', () => {
  it('lists default for a root-only block, keys for accounts, nothing for no block', () => {
    expect(listAccountIds(cfgOf(good()))).toEqual(['default']);
    expect(listAccountIds(cfgOf({ ...good(), accounts: { botone: {}, bottwo: {} } }))).toEqual(['botone', 'bottwo']);
    expect(listAccountIds({})).toEqual([]);
    expect(listAccountIds(cfgOf({ owners: ['alice'] }))).toEqual([]);
  });

  it('picks the default account', () => {
    expect(defaultAccountId(cfgOf(good()))).toBe('default');
    expect(defaultAccountId(cfgOf({ ...good(), accounts: { botone: {}, bottwo: {} }, defaultAccount: 'bottwo' }))).toBe('bottwo');
    expect(defaultAccountId(cfgOf({ ...good(), accounts: { botone: {} }, defaultAccount: 'gone' }))).toBe('botone');
  });

  it('resolves defaults and normalises the screen name', () => {
    const a = resolveAccount(cfgOf(good()));
    expect(a).toMatchObject({
      accountId: 'default', enabled: true, configured: true, screenName: 'botone', display: 'Bot One',
      host: 'oscar.example.net', port: 5190, tls: false, redirect: 'auto', dangerouslyAllowUnauthenticatedServer: false,
      typing: true, textChunkLimit: 1800, roomTextChunkLimit: 900, fallback: [],
      away: { enabled: true, message: 'Working on something. Back in a bit.', blurb: 'agent', graceMs: 30000, maxLength: 100, replyCooldownMinutes: 10 },
    });
    expect(a.blockStreaming).toBeUndefined();
  });

  it('clamps the room chunk limit to what a room accepts', () => {
    const limit = (sec: Sec, id?: string) => resolveAccount(cfgOf(sec), id).roomTextChunkLimit;
    expect(ROOM_CHUNK_MAX).toBe(1024);
    expect(limit({ ...good(), roomTextChunkLimit: 2000 })).toBe(1024);
    expect(limit({ ...good(), roomTextChunkLimit: 1024 })).toBe(1024);
    expect(limit({ ...good(), roomTextChunkLimit: 500 })).toBe(500);
    expect(limit({ ...good(), accounts: { bottwo: { screenName: 'bottwo', password: 'hunter23', roomTextChunkLimit: 1500 } } }, 'bottwo')).toBe(1024);
    expect(configProblems(cfgOf({ ...good(), roomTextChunkLimit: 2000 }))).toEqual([]);
  });

  it('lets an account override root transport keys and merges away', () => {
    const cfg = cfgOf({
      ...good(), port: 5191, away: { maxLength: 80 },
      accounts: { bottwo: { screenName: 'bottwo', password: 'hunter23', tls: true, away: { enabled: false }, typing: false, blockStreaming: true } },
    });
    const a = resolveAccount(cfg, 'bottwo');
    expect(a).toMatchObject({ accountId: 'bottwo', screenName: 'bottwo', host: 'oscar.example.net', port: 5191, tls: true, typing: false, blockStreaming: true });
    expect(a.away).toMatchObject({ enabled: false, maxLength: 80 });
  });

  it.each([
    [{ password: undefined }, false],
    [{ password: '' }, false],
    [{ password: undefined, passwordFile: '/run/secrets/oscar' }, true],
    [{ password: { source: 'env', provider: 'default', id: 'OSCAR_PASSWORD' } }, true],
    [{ host: undefined }, false],
    [{ screenName: undefined }, false],
  ])('configured for %j is %s', (patch, want) => {
    expect(resolveAccount(cfgOf({ ...good(), ...patch })).configured).toBe(want);
  });

  it('reports a disabled account', () => {
    expect(resolveAccount(cfgOf({ ...good(), enabled: false })).enabled).toBe(false);
    expect(resolveAccount(cfgOf({ ...good(), accounts: { botone: { enabled: false } } }), 'botone').enabled).toBe(false);
  });

  it('returns an unconfigured shell for an unknown account', () => {
    expect(resolveAccount({}, 'nope')).toMatchObject({ accountId: 'nope', configured: false, screenName: '' });
  });

  it('answers an unknown account id with the root defaults', () => {
    const cfg = cfgOf({ ...good(), port: 5191, accounts: { botone: { screenName: 'botone' } } });
    expect(resolveAccount(cfg, 'nope')).toMatchObject({ accountId: 'nope', configured: true, screenName: 'botone', host: 'oscar.example.net', port: 5191 });
  });
});

describe('configProblems', () => {
  it('accepts the spec example shape', () => {
    expect(configProblems(cfgOf({
      enabled: true, host: 'oscar.example.net', port: 5190, tls: false, redirect: 'auto', screenName: 'botone',
      password: { source: 'env', provider: 'default', id: 'OSCAR_PASSWORD' }, dangerouslyAllowUnauthenticatedServer: false,
      owners: ['alice'], allowFrom: ['alice', 'bob'], dmPolicy: 'allowlist', dangerouslyAllowOpenDm: false,
      contactNotice: { cooldownHours: 6, maxPerHour: 5 },
      nonOwnerTools: { deny: ['group:runtime', 'group:fs', 'group:automation', 'group:nodes', 'sessions_spawn'] },
      outbound: { allowUnlisted: false },
      room: { name: 'alicek7f3', exchange: 4, historyFrom: 'listed', notifyOnUnlistedJoin: true },
      invites: { accept: 'approved', maxRooms: 5, leaveWhenAloneMinutes: 10 },
      rooms: { alicek7f3: { toolsBySender: {}, systemPrompt: '' } },
      away: { enabled: true, message: 'Working on something. Back in a bit.', blurb: 'agent', graceMs: 2000, maxLength: 100 },
      typing: true, awareness: { lines: 5 },
      chain: {
        roster: [{ screenName: 'botone', role: 'lead', aliases: [] }, { screenName: 'bottwo', role: 'writing' }],
        floorSeconds: 120, takeoverMs: 10000, ackAfterMs: 8000, ackText: 'on it', busyText: 'busy, will pick this up next',
        maxHops: 2, resultTimeoutMinutes: 20, reviewResults: false,
      },
      textChunkLimit: 1800, roomTextChunkLimit: 900,
      accounts: { botone: { screenName: 'botone' } }, defaultAccount: 'botone',
    }))).toEqual([]);
  });

  it('is empty when the block is absent', () => {
    expect(configProblems({})).toEqual([]);
  });

  it.each(ROOT_ONLY_KEYS.map((k) => [k]))('rejects %s under an account and names the key', (key) => {
    const problems = configProblems(cfgOf({ ...good(), accounts: { botone: { screenName: 'botone', [key]: [] } } }));
    expect(problems.some((p) => p.startsWith(`channels.oscar.accounts.botone.${key}:`) && p.includes('root-only'))).toBe(true);
  });

  it.each([
    ['unknown root key', { pairing: true }, 'channels.oscar.pairing:'],
    ['pairing policy', { dmPolicy: 'pairing' }, 'channels.oscar.dmPolicy:'],
    ['open without the flag', { dmPolicy: 'open' }, 'channels.oscar.dangerouslyAllowOpenDm:'],
    ['non-ASCII owner', { owners: ['аlice'] }, 'channels.oscar.owners.0:'],
    ['non-ASCII approved', { allowFrom: ['alice', 'bøb'] }, 'channels.oscar.allowFrom.1:'],
    ['a star in allowFrom', { allowFrom: ['alice', ' * '] }, 'channels.oscar.allowFrom.1:'],
    ['a star in owners', { owners: ['*'] }, 'channels.oscar.owners.0:'],
    ['home room with a dash', { room: { name: 'my-room' } }, 'channels.oscar.room.name:'],
    ['roster name that is an owner', { chain: { roster: [{ screenName: 'botone' }, { screenName: 'Alice' }] } }, 'channels.oscar.chain.roster.1.screenName:'],
    ['roster name that is approved', { chain: { roster: [{ screenName: 'botone' }, { screenName: 'bob' }] } }, 'channels.oscar.chain.roster.1.screenName:'],
    ['self missing from the roster', { chain: { roster: [{ screenName: 'bottwo' }] } }, 'channels.oscar.chain.roster:'],
    ['alias equal to a roster name', { chain: { roster: [{ screenName: 'botone', aliases: ['Bot Two'] }, { screenName: 'bottwo' }] } }, 'channels.oscar.chain.roster.0.aliases.0:'],
    ['duplicate alias', { chain: { roster: [{ screenName: 'botone', aliases: ['b'] }, { screenName: 'bottwo', aliases: ['B'] }] } }, 'channels.oscar.chain.roster.1.aliases.0:'],
    ['alias equal to an approved name', { chain: { roster: [{ screenName: 'botone', aliases: ['Bob'] }] } }, 'channels.oscar.chain.roster.0.aliases.0:'],
    ['no password on an enabled account', { password: undefined }, 'channels.oscar.password:'],
    ['no owners', { owners: [] }, 'channels.oscar.owners:'],
    ['owners left out', { owners: undefined }, 'channels.oscar.owners:'],
    ['owners that can never match', { owners: ['*', 'аlice'] }, 'channels.oscar.owners:'],
  ])('%s', (_label, patch, prefix) => {
    const problems = configProblems(cfgOf({ ...good(), ...patch }));
    expect(problems.some((p) => p.startsWith(prefix)), problems.join(' | ')).toBe(true);
  });

  it('names both accounts that share a screen name', () => {
    const problems = configProblems(cfgOf({ host: 'h', password: 'hunter22', accounts: { a: { screenName: 'Bot One' }, b: { screenName: 'botone' } } }));
    expect(problems.some((p) => p.startsWith('channels.oscar.accounts.b.screenName:') && p.includes('"a"'))).toBe(true);
  });

  it('does not ask a disabled account for a password', () => {
    expect(configProblems(cfgOf({ ...good(), password: undefined, enabled: false }))).toEqual([]);
  });

  it('asks for an owner once, only when an account would run, and says why', () => {
    const two = configProblems(cfgOf({ host: 'h', password: 'hunter22', accounts: { a: { screenName: 'botone' }, b: { screenName: 'bottwo' } } }));
    expect(two.filter((p) => p.startsWith('channels.oscar.owners:'))).toEqual([
      'channels.oscar.owners: list at least one owner; with none, OpenClaw treats every approved person as an owner',
    ]);
    expect(configProblems(cfgOf({ ...good(), owners: [], enabled: false }))).toEqual([]);
  });

  it('points at the account that lacks a password', () => {
    const problems = configProblems(cfgOf({ host: 'h', accounts: { a: { screenName: 'botone' } } }));
    expect(problems.some((p) => p.startsWith('channels.oscar.accounts.a.password:'))).toBe(true);
  });
});

describe('readPolicy', () => {
  it('fills defaults and puts owners into allowFrom', () => {
    const p = readPolicy(cfgOf({ ...good(), owners: ['Alice B'], allowFrom: ['Sam Smith'] }));
    expect(p.owners).toEqual(['aliceb']);
    expect(p.allowFrom).toEqual(['aliceb', 'samsmith']);
    expect(p).toMatchObject({
      dmPolicy: 'allowlist', contactNotice: { cooldownHours: 6, maxPerHour: 5 },
      nonOwnerTools: { deny: ['group:runtime', 'group:fs', 'group:automation', 'group:nodes', 'sessions_spawn'] },
      outbound: { allowUnlisted: false }, invites: { accept: 'approved', maxRooms: 5, leaveWhenAloneMinutes: 10 },
      rooms: {}, awareness: { lines: 5 },
      chain: { roster: [], floorSeconds: 120, takeoverMs: 10000, ackAfterMs: 8000, ackText: 'on it', busyText: 'busy, will pick this up next', maxHops: 2, resultTimeoutMinutes: 20, reviewResults: false },
    });
    expect(p.room).toBeUndefined();
  });

  it('never throws and fails closed', () => {
    const owned = (patch: Sec) => cfgOf({ owners: ['alice'], ...patch });
    expect(readPolicy(owned({})).dmPolicy).toBe('allowlist');
    expect(readPolicy({ channels: { oscar: 7 } }).owners).toEqual([]);
    expect(readPolicy(owned({ dmPolicy: 'open' })).dmPolicy).toBe('allowlist');
    expect(readPolicy(owned({ dmPolicy: 'open', dangerouslyAllowOpenDm: true })).dmPolicy).toBe('open');
    expect(readPolicy(owned({ dmPolicy: 'pairing' })).dmPolicy).toBe('allowlist');
    expect(readPolicy(owned({ dmPolicy: 'disabled' })).dmPolicy).toBe('disabled');
  });

  it('approves nobody while there is no owner', () => {
    for (const cfg of [undefined, cfgOf({ allowFrom: ['bob'] }), cfgOf({ owners: [], allowFrom: ['bob'], dmPolicy: 'open', dangerouslyAllowOpenDm: true, outbound: { allowUnlisted: true } }), cfgOf({ owners: ['*'], allowFrom: ['bob'] })]) {
      expect(readPolicy(cfg)).toMatchObject({ owners: [], allowFrom: [], dmPolicy: 'disabled', outbound: { allowUnlisted: false } });
    }
    expect(readPolicy(cfgOf({ owners: ['alice'], allowFrom: ['bob'] })).allowFrom).toEqual(['alice', 'bob']);
  });

  it('drops names that can never match', () => {
    const p = readPolicy(cfgOf({ owners: ['alice', 'аlice', '', 42, '*'], allowFrom: ['bob', 'bob', ' Bob ', '*', 'oscar:*'] }));
    expect(p.owners).toEqual(['alice']);
    expect(p.allowFrom).toEqual(['alice', 'bob']);
  });

  it('reads the home room and the roster', () => {
    const p = readPolicy(cfgOf({
      room: { name: ' TestRoom ', exchange: 5, historyFrom: 'all', notifyOnUnlistedJoin: false },
      chain: { roster: [{ screenName: 'Bot One', role: 'lead', aliases: ['One'] }, { screenName: 'bottwo' }], maxHops: 3 },
    }));
    expect(p.room).toEqual({ ref: { exchange: 5, name: 'testroom' }, historyFrom: 'all', notifyOnUnlistedJoin: false, profile: { mode: 'team' } });
    expect(p.chain.roster).toEqual([{ screenName: 'botone', role: 'lead', aliases: ['one'] }, { screenName: 'bottwo', role: '', aliases: [] }]);
    expect(p.chain.maxHops).toBe(3);
  });
});

describe('room profiles', () => {
  const team = (patch: Sec = {}): Sec => ({ ...good(), chain: { roster: [{ screenName: 'botone' }, { screenName: 'bottwo' }] }, ...patch });

  it('accepts mode, trust and rank on the home room and on rooms', () => {
    expect(configProblems(cfgOf(team({
      room: { name: 'homeroom', mode: 'watch', trust: 'public', rank: ['botone'] },
      rooms: { TestRoom: { mode: 'lounge', trust: 'private', rank: ['BotTwo', 'botone'] } },
    })))).toEqual([]);
  });

  it('reads a profile for each configured room', () => {
    const p = readPolicy(cfgOf(team({
      room: { name: 'homeroom', trust: 'public' },
      rooms: { TestRoom: { mode: 'lounge', trust: 'private', rank: ['BotTwo', 'botone'] }, Other: { systemPrompt: 'hi' } },
    })));
    expect(p.rooms.testroom?.profile).toEqual({ mode: 'lounge', trust: 'private', rank: ['bottwo', 'botone'] });
    expect(p.rooms.other).toEqual({ systemPrompt: 'hi', profile: { mode: 'team' } });
    expect(p.room?.profile).toEqual({ mode: 'team', trust: 'public' });
  });

  it.each([
    ['a rank name that is not a teammate', ['botthree'], 'channels.oscar.rooms.testroom.rank.0: "botthree" is not one of this gateway\'s accounts or chain.roster'],
    ['a rank name listed twice', ['bottwo', 'Bot Two'], 'channels.oscar.rooms.testroom.rank.1: "bottwo" is listed twice'],
    ['a non-ASCII rank name', ['bøtone'], 'channels.oscar.rooms.testroom.rank.0: names must be ASCII'],
  ])('refuses %s', (_label, rank, problem) => {
    expect(configProblems(cfgOf(team({ rooms: { testroom: { rank } } })))).toEqual([problem]);
  });

  it('checks the home room rank against every account', () => {
    const sec = { host: 'h', password: 'hunter22', owners: ['alice'], accounts: { a: { screenName: 'botone' }, b: { screenName: 'bottwo' } } };
    expect(configProblems(cfgOf({ ...sec, room: { name: 'homeroom', rank: ['bottwo', 'botone'] } }))).toEqual([]);
    expect(configProblems(cfgOf({ ...sec, room: { name: 'homeroom', rank: ['botthree'] } }))).toEqual([
      'channels.oscar.room.rank.0: "botthree" is not one of this gateway\'s accounts or chain.roster',
    ]);
  });

  it('refuses an unknown mode', () => {
    const problems = configProblems(cfgOf(team({ rooms: { testroom: { mode: 'party' } } })));
    expect(problems.some((p) => p.startsWith('channels.oscar.rooms.testroom.mode:')), problems.join(' | ')).toBe(true);
  });

  it('reloads room profile keys without a restart', () => {
    for (const key of ['mode', 'trust', 'rank']) expect(RELOAD_NOOP_PREFIXES).toContain(`channels.oscar.room.${key}`);
  });
});

describe('files', () => {
  const MB = 1024 * 1024;
  const files = (patch: Sec) => cfgOf({ ...good(), files: patch });

  it('reads files off by default with a 10 MB limit', () => {
    const off = { directIm: false, sendFile: false, anyType: false, maxBytes: 10 * MB };
    expect(readPolicy(cfgOf(good())).files).toEqual(off);
    expect(readPolicy(undefined).files).toEqual(off);
    expect(readPolicy(files({})).files).toEqual(off);
  });

  it('reads files.directIm, files.sendFile, files.maxMb and files.relayHost', () => {
    const sec = { directIm: true, sendFile: true, maxMb: 25, relayHost: 'relay.example.net' };
    expect(configProblems(files(sec))).toEqual([]);
    expect(readPolicy(files(sec)).files).toEqual({ directIm: true, sendFile: true, anyType: false, maxBytes: 25 * MB, relayHost: 'relay.example.net' });
    expect(readPolicy(files({ directIm: true })).files).toEqual({ directIm: true, sendFile: false, anyType: false, maxBytes: 10 * MB });
    expect(readPolicy(files({ sendFile: true, maxMb: 1 })).files).toEqual({ directIm: false, sendFile: true, anyType: false, maxBytes: 1 * MB });
    for (const relayHost of ['192.0.2.7', '2001:db8::7', '::ffff:192.0.2.7']) {
      expect(configProblems(files({ relayHost })), relayHost).toEqual([]);
      expect(readPolicy(files({ relayHost })).files.relayHost).toBe(relayHost);
    }
  });

  it('reads files.anyType, off by default', () => {
    expect(configProblems(files({ anyType: true }))).toEqual([]);
    expect(readPolicy(files({ anyType: true })).files.anyType).toBe(true);
    expect(readPolicy(files({ anyType: false })).files.anyType).toBe(false);
    expect(readPolicy(files({ sendFile: true })).files.anyType).toBe(false);
    expect(configProblems(files({ anyType: 'yes' })).some((p) => p.startsWith('channels.oscar.files.anyType:'))).toBe(true);
    expect(readPolicy(files({ anyType: 'yes' })).files.anyType).toBe(false);
  });

  it('turns the switches off when no owner is set', () => {
    for (const owners of [[], undefined, ['*']]) {
      expect(readPolicy(cfgOf({ ...good(), owners, files: { directIm: true, sendFile: true, anyType: true, maxMb: 5 } })).files)
        .toEqual({ directIm: false, sendFile: false, anyType: false, maxBytes: 5 * MB });
    }
  });

  it('takes files.maxMb up to 2047', () => {
    for (const maxMb of [1, 25, 26, 1536, 2047]) {
      expect(configProblems(files({ maxMb })), String(maxMb)).toEqual([]);
      expect(readPolicy(files({ maxMb })).files.maxBytes).toBe(maxMb * MB);
    }
  });

  it('refuses files.maxMb outside 1 to 2047', () => {
    for (const maxMb of [0, 2048, 1.5, 2.5, -1]) {
      const problems = configProblems(files({ maxMb }));
      expect(problems.some((p) => p.startsWith('channels.oscar.files.maxMb:')), `${maxMb}: ${problems.join(' | ')}`).toBe(true);
      expect(readPolicy(files({ maxMb })).files.maxBytes).toBe(10 * MB);
    }
  });

  it('keeps the small limit at 25 MB whatever files.maxMb is', () => {
    expect(SMALL_FILE_BYTES).toBe(25 * MB);
    expect(smallLimit(readPolicy(files({ maxMb: 10 })).files)).toBe(10 * MB);
    expect(smallLimit(readPolicy(files({ maxMb: 25 })).files)).toBe(25 * MB);
    expect(smallLimit(readPolicy(files({ maxMb: 1536 })).files)).toBe(25 * MB);
  });

  it('gives an owner files.maxMb and anyone else the small limit', () => {
    const large = readPolicy(files({ maxMb: 1536 })).files;
    expect(fileLimit(large, true)).toBe(1536 * MB);
    expect(fileLimit(large, false)).toBe(25 * MB);
    const small = readPolicy(files({ maxMb: 5 })).files;
    expect(fileLimit(small, true)).toBe(5 * MB);
    expect(fileLimit(small, false)).toBe(5 * MB);
  });

  it('refuses an unknown key under files', () => {
    expect(configProblems(files({ sendFiles: true }))).toEqual(['channels.oscar.files.sendFiles: unknown key']);
  });

  it('refuses a relayHost with a port', () => {
    for (const relayHost of ['relay.example.net:5190', '192.0.2.7:443']) {
      expect(configProblems(files({ relayHost }))).toEqual(['channels.oscar.files.relayHost: give a host name or an address without a port']);
      expect(readPolicy(files({ relayHost })).files.relayHost).toBeUndefined();
    }
    for (const relayHost of ['', 'https://relay.example.net', 'relay example', 'r'.repeat(254)]) {
      const problems = configProblems(files({ relayHost }));
      expect(problems.some((p) => p.startsWith('channels.oscar.files.relayHost:')), `${relayHost}: ${problems.join(' | ')}`).toBe(true);
      expect(readPolicy(files({ relayHost })).files.relayHost).toBeUndefined();
    }
  });

  it('reports files under an account as a root-only key', () => {
    expect(ROOT_ONLY_KEYS).toContain('files');
    expect(configProblems(cfgOf({ ...good(), accounts: { botone: { screenName: 'botone', files: { directIm: true } } } }))).toEqual([
      'channels.oscar.accounts.botone.files: root-only key, move it to channels.oscar.files',
    ]);
  });

  it('restarts the account when files changes', () => {
    for (const path of ['channels.oscar.files', 'channels.oscar.files.directIm', 'channels.oscar.files.sendFile', 'channels.oscar.files.anyType', 'channels.oscar.files.maxMb', 'channels.oscar.files.relayHost']) {
      expect(RELOAD_NOOP_PREFIXES.some((p) => path === p || path.startsWith(`${p}.`)), path).toBe(false);
    }
  });

  it('gives each files key a label', () => {
    for (const key of ['files.directIm', 'files.sendFile', 'files.anyType', 'files.maxMb', 'files.relayHost'] as const) {
      expect(UI_HINTS[key].label.length, key).toBeGreaterThan(0);
      expect(UI_HINTS[key].help.length, key).toBeGreaterThan(0);
    }
  });
});

describe('rosterHash', () => {
  const chain = (roster: ChainConfig['roster']): ChainConfig => ({ ...readPolicy({}).chain, roster });
  const a = chain([{ screenName: 'botone', role: 'lead', aliases: ['one'] }, { screenName: 'bottwo', role: 'w', aliases: [] }]);

  it('is 8 hex and ignores roles', () => {
    expect(rosterHash(a)).toMatch(/^[0-9a-f]{8}$/);
    expect(rosterHash(chain([{ screenName: 'botone', role: 'x', aliases: ['one'] }, { screenName: 'bottwo', role: 'y', aliases: [] }]))).toBe(rosterHash(a));
  });

  it('changes with order, names and aliases', () => {
    expect(rosterHash(chain([...a.roster].reverse()))).not.toBe(rosterHash(a));
    expect(rosterHash(chain([{ screenName: 'botone', role: '', aliases: [] }, { screenName: 'bottwo', role: '', aliases: [] }]))).not.toBe(rosterHash(a));
    expect(rosterHash(chain([{ screenName: 'botone', role: '', aliases: ['one'] }, { screenName: 'botthree', role: '', aliases: [] }]))).not.toBe(rosterHash(a));
  });
});

describe('buddies, reload and schema export', () => {
  it('lists owners, approved people and roster peers without self', () => {
    const p = readPolicy(cfgOf({ owners: ['alice'], allowFrom: ['bob'], chain: { roster: [{ screenName: 'botone' }, { screenName: 'bottwo' }] } }));
    expect(buddyList(p, 'botone')).toEqual(['alice', 'bob', 'bottwo']);
  });

  it('lists every account as a teammate and buddies them without self', () => {
    const p = readPolicy(cfgOf({ owners: ['alice'], accounts: { a: { screenName: 'BotOne' }, b: { screenName: 'bottwo' } } }));
    expect(p.teammates).toEqual(['botone', 'bottwo']);
    expect(readPolicy(cfgOf(good())).teammates).toEqual(['botone']);
    expect(readPolicy(cfgOf({ screenName: 'botone', chain: { roster: [{ screenName: 'Bot One' }, { screenName: 'botthree' }] } })).teammates).toEqual(['botone', 'botthree']);
    expect(readPolicy(cfgOf({ accounts: { a: {} } })).teammates).toEqual([]);
    expect(buddyList(p, 'botone')).toContain('bottwo');
    expect(buddyList(p, 'botone')).not.toContain('botone');
  });

  it('marks people keys as no-restart and transport keys as restart', () => {
    for (const path of ['channels.oscar.allowFrom', 'channels.oscar.owners', 'channels.oscar.contactNotice', 'channels.oscar.away', 'channels.oscar.chain.ackText', 'channels.oscar.room.historyFrom', 'channels.oscar.fallback']) {
      expect(RELOAD_NOOP_PREFIXES).toContain(path);
    }
    for (const path of ['channels.oscar', 'channels.oscar.host', 'channels.oscar.password', 'channels.oscar.screenName', 'channels.oscar.room', 'channels.oscar.room.name', 'channels.oscar.chain', 'channels.oscar.chain.roster', 'channels.oscar.accounts']) {
      expect(RELOAD_NOOP_PREFIXES).not.toContain(path);
    }
  });

  it('exports a JSON Schema with the real properties', () => {
    const schema = oscarChannelConfigSchema.schema as { type?: string; properties?: Record<string, unknown> };
    expect(schema.type).toBe('object');
    for (const key of ['host', 'port', 'password', 'owners', 'allowFrom', 'accounts', 'chain', 'room']) {
      expect(schema.properties, key).toHaveProperty(key);
    }
    expect((oscarChannelConfigSchema.uiHints as Record<string, { sensitive?: boolean }>).password?.sensitive).toBe(true);
  });
});

describe('fallback', () => {
  const base = { host: 'h', password: 'p', owners: ['alice'] };
  const route = { screenName: 'Al Ice', channel: 'signal', to: 'c1072e4a' };

  it('resolves a per-account list with normalized names', () => {
    const cfg = { channels: { oscar: { ...base, accounts: { a: { screenName: 'botone', fallback: [route] } } } } };
    expect(resolveAccount(cfg, 'a').fallback).toEqual([{ screenName: 'alice', channel: 'signal', to: 'c1072e4a' }]);
  });

  it('is empty when unset', () => {
    expect(resolveAccount({ channels: { oscar: { ...base, screenName: 'botone' } } }).fallback).toEqual([]);
  });

  it('keeps an accountId for the other channel', () => {
    const cfg = { channels: { oscar: { ...base, screenName: 'botone', fallback: [{ ...route, accountId: 'main' }] } } };
    expect(resolveAccount(cfg).fallback[0]?.accountId).toBe('main');
  });

  it.each([
    [{ ...route, channel: 'oscar' }, 'fallback cannot use the oscar channel'],
    [{ ...route, channel: ' oscar' }, 'fallback cannot use the oscar channel'],
    [{ ...route, channel: 'OSCAR' }, 'fallback cannot use the oscar channel'],
    [{ ...route, to: '' }, undefined],
    [{ ...route, screenName: '' }, undefined],
  ])('refuses a bad route %j', (bad, message) => {
    const result = OscarConfigSchema.safeParse({ ...base, screenName: 'botone', fallback: [bad] });
    expect(result.success).toBe(false);
    if (message && !result.success) expect(result.error.issues.map((i) => i.message)).toContain(message);
  });

  it('drops a route back into this channel however it is written', () => {
    const routes = [{ ...route, channel: ' OSCAR ' }, { ...route, screenName: 'bob', channel: 'Oscar' }, { ...route, screenName: 'carol' }];
    const cfg = { channels: { oscar: { ...base, screenName: 'botone', fallback: routes } } };
    expect(resolveAccount(cfg).fallback).toEqual([{ screenName: 'carol', channel: 'signal', to: 'c1072e4a' }]);
  });

  it('refuses a person the bot does not watch', () => {
    const ok = OscarConfigSchema.safeParse({ ...base, allowFrom: ['bob'], screenName: 'botone', fallback: [route, { ...route, screenName: 'Bob' }] });
    expect(ok.success).toBe(true);
    const result = OscarConfigSchema.safeParse({ ...base, screenName: 'botone', accounts: { a: { fallback: [{ ...route, screenName: 'Car Ol' }] } } });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find((i) => i.path.join('.') === 'accounts.a.fallback.0.screenName');
      expect(issue?.message).toBe('"carol" is not in owners or allowFrom, so the bot cannot see when they are away');
    }
  });

  it('refuses the same person twice', () => {
    const result = OscarConfigSchema.safeParse({ ...base, screenName: 'botone', fallback: [route, { ...route, screenName: 'alice' }] });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues.map((i) => i.message)).toContain('"alice" already has a fallback');
  });
});

describe('buddyIcon', () => {
  it('is on by default and can be turned off', () => {
    expect(readPolicy(cfgOf(good())).buddyIcon).toBe(true);
    expect(readPolicy(undefined).buddyIcon).toBe(true);
    expect(configProblems(cfgOf({ ...good(), buddyIcon: false }))).toEqual([]);
    expect(readPolicy(cfgOf({ ...good(), buddyIcon: false })).buddyIcon).toBe(false);
  });

  it('is a root setting that restarts the account', () => {
    const problems = configProblems(cfgOf({ ...good(), accounts: { botone: { buddyIcon: false } } }));
    expect(problems.some((p) => p.startsWith('channels.oscar.accounts.botone.buddyIcon:')), problems.join(' | ')).toBe(true);
    expect(RELOAD_NOOP_PREFIXES.some((prefix) => 'channels.oscar.buddyIcon'.startsWith(prefix))).toBe(false);
  });
});
