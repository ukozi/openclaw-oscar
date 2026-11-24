import { describe, expect, it } from 'vitest';
import { copy } from '../../../src/copy.js';
import { FILES_LIMITS, Slots, createRefusals, deadlineMs, offerRule, senderGate } from '../../../src/inbound/media-gate.js';
import { policyFixture } from '../rooms-fixtures.js';

const yes = async (): Promise<boolean> => true;
const no = async (): Promise<boolean> => false;

describe('senderGate', () => {
  it('allows an owner and an approved person', async () => {
    const policy = policyFixture();
    expect(await senderGate({ from: 'Alice', self: 'BotOne', policy, admit: yes })).toBe('allow');
    expect(await senderGate({ from: 'bob', self: 'BotOne', policy, admit: yes })).toBe('allow');
  });

  it('calls an unlisted sender a stranger, also under dmPolicy open', async () => {
    expect(await senderGate({ from: 'mallory', self: 'BotOne', policy: policyFixture(), admit: yes })).toBe('stranger');
    expect(await senderGate({ from: 'mallory', self: 'BotOne', policy: policyFixture({ dmPolicy: 'open' }), admit: yes })).toBe('stranger');
  });

  it("is silent for a teammate bot and for the bot's own name", async () => {
    const policy = policyFixture({ teammates: ['bottwo'] });
    expect(await senderGate({ from: 'Bot Two', self: 'BotOne', policy, admit: yes })).toBe('silent');
    expect(await senderGate({ from: 'bot one', self: 'BotOne', policy, admit: yes })).toBe('silent');
    expect(await senderGate({ from: '', self: 'BotOne', policy, admit: yes })).toBe('silent');
  });

  it('is silent for an approved person the host does not admit', async () => {
    const asked: string[] = [];
    const admit = async (from: string): Promise<boolean> => {
      asked.push(from);
      return false;
    };
    expect(await senderGate({ from: 'Bob', self: 'BotOne', policy: policyFixture(), admit })).toBe('silent');
    expect(asked).toEqual(['bob']);
    expect(await senderGate({ from: 'alice', self: 'BotOne', policy: policyFixture(), admit: no })).toBe('silent');
  });

  it('does not ask the host about a stranger', async () => {
    let asked = 0;
    const admit = async (): Promise<boolean> => {
      asked += 1;
      return true;
    };
    await senderGate({ from: 'mallory', self: 'BotOne', policy: policyFixture(), admit });
    expect(asked).toBe(0);
  });
});

describe('deadlineMs', () => {
  const MB = 1024 * 1024;

  it('is fifteen minutes for an offer that needs less at the slowest rate', () => {
    expect(deadlineMs(0)).toBe(900_000);
    expect(deadlineMs(200 * MB)).toBe(900_000);
    expect(deadlineMs(225 * MB)).toBe(FILES_LIMITS.transferMs);
  });

  it('grows with the size of a larger offer', () => {
    expect(FILES_LIMITS.minBytesPerSecond).toBe(262_144);
    expect(deadlineMs(225 * MB + 1)).toBe(901_000);
    expect(deadlineMs(1536 * MB)).toBe(6_144_000);
    expect(deadlineMs(2047 * MB)).toBe(8_188_000);
  });
});

describe('Slots', () => {
  it('gives one transfer per person and sixteen in total', () => {
    const slots = new Slots();
    expect(FILES_LIMITS.active).toBe(16);
    expect(slots.take('alice', 'send-file')).toBe('ok');
    expect(slots.take('Alice', 'send-file')).toBe('busy');
    for (let n = 1; n < FILES_LIMITS.active; n += 1) expect(slots.take(`p${n}`, 'send-file')).toBe('ok');
    expect(slots.active()).toBe(FILES_LIMITS.active);
    expect(slots.take('erin', 'send-file')).toBe('busy-others');
    expect(slots.take('alice', 'send-file')).toBe('busy');
    slots.release('ALICE', 'send-file');
    expect(slots.active()).toBe(15);
    expect(slots.take('erin', 'send-file')).toBe('ok');
  });

  it('gives a person as many slots as the caller allows, and then says busy', () => {
    const slots = new Slots();
    expect(FILES_LIMITS.perPerson).toBe(4);
    for (let n = 0; n < FILES_LIMITS.perPerson; n += 1) expect(slots.take('Bob', 'send-file', FILES_LIMITS.perPerson)).toBe('ok');
    expect(slots.take('bob', 'send-file', FILES_LIMITS.perPerson)).toBe('busy');
    expect(slots.take('b ob', 'send-file')).toBe('busy');
    expect(slots.active()).toBe(4);
    expect(slots.take('bob', 'send-file', 5)).toBe('ok');
    expect(slots.take('carol', 'send-file', FILES_LIMITS.perPerson)).toBe('ok');
    expect(slots.active()).toBe(6);
  });

  it('frees one slot for each release and never goes below zero', () => {
    const slots = new Slots();
    for (let n = 0; n < 3; n += 1) slots.take('bob', 'send-file', 3);
    slots.take('carol', 'send-file');
    expect(slots.take('bob', 'send-file', 3)).toBe('busy');
    slots.release('Bob', 'send-file');
    expect(slots.active()).toBe(3);
    expect(slots.take('bob', 'send-file', 3)).toBe('ok');
    expect(slots.take('bob', 'send-file', 3)).toBe('busy');
    for (let n = 0; n < 5; n += 1) slots.release('bob', 'send-file');
    expect(slots.active()).toBe(1);
    slots.release('dave', 'send-file');
    expect(slots.active()).toBe(1);
    for (let n = 0; n < 3; n += 1) expect(slots.take('bob', 'send-file', 3)).toBe('ok');
    expect(slots.take('bob', 'send-file', 3)).toBe('busy');
  });

  it('stops at sixteen in total when one person may hold them all', () => {
    const slots = new Slots();
    for (let n = 0; n < 10; n += 1) expect(slots.take('alice', 'send-file', FILES_LIMITS.active)).toBe('ok');
    for (let n = 0; n < 6; n += 1) expect(slots.take(`p${n}`, 'send-file', FILES_LIMITS.perPerson)).toBe('ok');
    expect(slots.take('alice', 'send-file', FILES_LIMITS.active)).toBe('busy-others');
    expect(slots.take('p0', 'send-file', FILES_LIMITS.perPerson)).toBe('busy-others');
    expect(slots.active()).toBe(16);
    slots.release('p0', 'send-file');
    for (let n = 0; n < 6; n += 1) slots.release('alice', 'send-file');
    for (let n = 0; n < 7; n += 1) expect(slots.take('alice', 'send-file', FILES_LIMITS.active)).toBe('ok');
    expect(slots.take('alice', 'send-file', FILES_LIMITS.active)).toBe('busy-others');
    for (let n = 1; n < 6; n += 1) slots.release(`p${n}`, 'send-file');
    for (let n = 0; n < 5; n += 1) expect(slots.take('alice', 'send-file', FILES_LIMITS.active)).toBe('ok');
    expect(slots.take('alice', 'send-file', FILES_LIMITS.active)).toBe('busy');
  });

  it('counts a Direct IM session and a transfer of one person apart', () => {
    const slots = new Slots();
    expect(slots.take('alice', 'direct-im')).toBe('ok');
    expect(slots.take('alice', 'send-file')).toBe('ok');
    expect(slots.take('alice', 'direct-im')).toBe('busy');
    expect(slots.active()).toBe(2);
    slots.release('alice', 'direct-im');
    slots.release('alice', 'direct-im');
    expect(slots.active()).toBe(1);
  });

  it('counts a file the bot sends apart from one it takes, within the same sixteen', () => {
    const slots = new Slots();
    expect(slots.take('alice', 'send-file')).toBe('ok');
    expect(slots.take('alice', 'send-file-out')).toBe('ok');
    expect(slots.take('Alice', 'send-file-out')).toBe('busy');
    expect(slots.take('bob', 'send-file-out')).toBe('ok');
    expect(slots.take('carol', 'direct-im')).toBe('ok');
    for (let n = 4; n < FILES_LIMITS.active; n += 1) expect(slots.take(`p${n}`, 'send-file', FILES_LIMITS.perPerson)).toBe('ok');
    expect(slots.take('dave', 'send-file-out')).toBe('busy-others');
    slots.release('alice', 'send-file-out');
    expect(slots.take('dave', 'send-file-out')).toBe('ok');
  });
});

describe('createRefusals', () => {
  const MB = 1024 * 1024;
  const cfgOf = (maxMb: number) => ({ channels: { oscar: { owners: ['alice'], allowFrom: ['bob'], files: { sendFile: true, maxMb } } } });
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  function harness(send?: (to: string, text: string) => Promise<void>, cfg: unknown = cfgOf(5)) {
    const clock = { at: 1_000_000 };
    const sent: { to: string; text: string }[] = [];
    const warnings: { msg: string; fields?: Record<string, unknown> }[] = [];
    const refuse = createRefusals({
      getCfg: () => cfg,
      now: () => clock.at,
      log: { debug() {}, info() {}, warn: (msg, fields) => void warnings.push({ msg, ...(fields ? { fields } : {}) }), error() {} },
      send: send ?? (async (to, text) => void sent.push({ to, text })),
    });
    return { clock, sent, warnings, refuse };
  }

  it('sends one IM for a refusal', async () => {
    const h = harness();
    h.refuse('Bob', 'too-large');
    await settle();
    expect(h.sent).toEqual([{ to: 'bob', text: copy.fileRefused('too-large', 5) }]);
  });

  it('names 25 MB when files.maxMb is larger', async () => {
    const h = harness(undefined, cfgOf(1536));
    h.refuse('bob', 'too-large');
    await settle();
    expect(h.sent).toEqual([{ to: 'bob', text: copy.fileRefused('too-large', 25) }]);
  });

  it('names the limit it is given', async () => {
    const h = harness(undefined, cfgOf(1536));
    h.refuse('alice', 'too-large', 40 * MB);
    await settle();
    expect(h.sent).toEqual([{ to: 'alice', text: copy.fileRefused('too-large', 40) }]);
  });

  it('says there is no room, with no size in the line', async () => {
    const h = harness();
    h.refuse('Alice', 'no-space');
    await settle();
    expect(h.sent).toEqual([{ to: 'alice', text: copy.fileRefused('no-space', 5) }]);
    expect(h.sent[0]?.text).not.toMatch(/\d/);
  });

  it('sends the same refusal to the same person once a minute', async () => {
    const h = harness();
    h.refuse('bob', 'busy');
    h.clock.at += FILES_LIMITS.refusalCooldownMs - 1;
    h.refuse('Bob', 'busy');
    h.refuse('bob', 'wrong-type');
    h.refuse('alice', 'busy');
    await settle();
    expect(h.sent.map((m) => `${m.to}:${m.text}`)).toEqual([
      `bob:${copy.fileRefused('busy', 5)}`, `bob:${copy.fileRefused('wrong-type', 5)}`, `alice:${copy.fileRefused('busy', 5)}`,
    ]);
    h.clock.at += 1;
    h.refuse('bob', 'busy');
    await settle();
    expect(h.sent).toHaveLength(4);
    expect(h.sent[3]).toEqual({ to: 'bob', text: copy.fileRefused('busy', 5) });
  });

  it('logs a refusal that could not be sent', async () => {
    const h = harness(async () => { throw new Error('rate limited'); });
    h.refuse('bob', 'damaged');
    await settle();
    expect(h.warnings).toEqual([{ msg: 'refusal was not delivered', fields: { to: 'bob', why: 'damaged', error: 'rate limited' } }]);
  });
});

describe('offerRule', () => {
  function setup(sec: Record<string, unknown> = {}) {
    const strangers: { name: string; display: string }[] = [];
    const warnings: string[] = [];
    const state: { cfg: unknown } = { cfg: { channels: { oscar: { owners: ['alice'], allowFrom: ['bob'], chain: { roster: [{ screenName: 'botone' }, { screenName: 'bottwo' }] }, files: { directIm: true, sendFile: true }, ...sec } } } };
    const rule = offerRule({
      self: () => 'BotOne',
      getCfg: () => state.cfg,
      log: { debug() {}, info() {}, warn: (msg: string) => void warnings.push(msg), error() {} },
      stranger: (name, display) => void strangers.push({ name, display }),
    });
    return { rule, strangers, warnings, state };
  }

  it('lets the offer of an owner or an approved person through, with no notice', () => {
    const s = setup();
    expect(s.rule('send-file', 'Alice')).toBe(true);
    expect(s.rule('direct-im', 'B ob')).toBe(true);
    expect(s.strangers).toEqual([]);
  });

  it('drops the offer of a stranger and reports each attempt, also under dmPolicy open', () => {
    const s = setup({ dmPolicy: 'open', dangerouslyAllowOpenDm: true });
    expect(s.rule('send-file', 'Mallory')).toBe(false);
    expect(s.rule('direct-im', 'Mal lory')).toBe(false);
    expect(s.strangers).toEqual([{ name: 'mallory', display: 'Mallory' }, { name: 'mallory', display: 'Mal lory' }]);
  });

  it('drops the offer of a teammate bot, of the bot itself and of no name, with no notice', () => {
    const s = setup();
    expect(s.rule('send-file', 'Bot Two')).toBe(false);
    expect(s.rule('direct-im', 'botone')).toBe(false);
    expect(s.rule('send-file', '')).toBe(false);
    expect(s.strangers).toEqual([]);
  });

  it('reports a stranger only for the kind that is on', () => {
    const s = setup({ files: { directIm: true, sendFile: false } });
    expect(s.rule('send-file', 'Mallory')).toBe(false);
    expect(s.strangers).toEqual([]);
    expect(s.rule('direct-im', 'Mallory')).toBe(false);
    expect(s.strangers).toHaveLength(1);
  });

  it('reads the lists again for each offer', () => {
    const s = setup();
    expect(s.rule('send-file', 'Mallory')).toBe(false);
    s.state.cfg = { channels: { oscar: { owners: ['alice'], allowFrom: ['mallory'], files: { sendFile: true } } } };
    expect(s.rule('send-file', 'Mallory')).toBe(true);
  });

  it('drops the offer when the notice throws', () => {
    const rule = offerRule({
      self: () => 'BotOne',
      getCfg: () => ({ channels: { oscar: { owners: ['alice'], files: { sendFile: true } } } }),
      log: { debug() {}, info() {}, warn() {}, error() {} },
      stranger: () => {
        throw new Error('no notice');
      },
    });
    expect(rule('send-file', 'Mallory')).toBe(false);
  });
});
