import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { configProblems } from '../src/config.js';
import { FILES_LIMITS } from '../src/inbound/media-gate.js';

const text = readFileSync(fileURLToPath(new URL('../README.md', import.meta.url)), 'utf8');
const lines = text.split('\n');
const prose = text.replace(/```[\s\S]*?```/g, '');
const flat = prose.replace(/\s+/g, ' ');

function jsonBlock(): Record<string, unknown> {
  const block = /```json\n([\s\S]*?)```/.exec(text)?.[1];
  if (!block) throw new Error('README has no json block');
  return JSON.parse(block) as Record<string, unknown>;
}

describe('README says what operators must know', () => {
  it.each<[string, RegExp]>([
    ['approved people start turns', /An approved person can start agent turns\./],
    ['shell and file tools are blocked for them', /blocks shell and file tools for them by default/],
    ['what an owner is', /An owner is someone you would give a shell on this host/],
    ['no owner, no start', /The bot does not start until `owners` names at least one person/],
    ['room name rule', /A room name has no `-`, `\/` or `:`/],
    ['what setup proposes', /setup proposes an owner's name followed by four random characters/],
    ['bots trust upward across hosts', /subordinate bots trust every bot above them, across hosts/],
    ['where to put senior bots', /Put the senior bots on the best-protected gateway/],
    ['plaintext lets the path become the owner', /On a plaintext server, anyone on the network path between an owner and the server can become that owner/],
    ['use TLS', /Use TLS where the server offers it/],
    ['rooms and away text are public', /Rooms, room names and away text are visible to everyone on the server/],
    ['private means unlisted', /A private room is unlisted, with no lock/],
    ['no password check voids it all', /A server that does not check passwords voids all of the above/],
    ['the plugin refuses such a server', /refuses to run there unless you set `dangerouslyAllowUnauthenticatedServer`/],
    ['the auto-created password', /An account auto-created on such a server has the password `welcome1`/],
    ['a second sign-in kicks the bot', /Never sign in to a bot's screen name from another client\. It kicks the bot/],
    ['so does a web login', /A web API login does the same/],
    ['the bot flag and the pacing without it', /set the bot flag on the account\. Without it the server paces the bot to about one IM every 5 seconds/],
    ['approval by command', /\/allowlist add dm <name>.*`commands\.config: true`/],
    ['daily reset and prune', /resets sessions daily at 04:00 by default, and the session store prunes at 500 entries/],
    ['session tools for other channels', /For awareness across channels, use OpenClaw's session tools/],
    ['memory-only state', /live in memory and are lost when the gateway restarts/],
    ['room settings persist, rooms are not rejoined', /Room settings persist in `<state dir>\/oscar\/`, but the bot does not rejoin invited rooms/],
    ['silent until the setup IM is answered', /it IMs the owner who invited it, or every owner, and says nothing in the room until it gets an answer/],
    ['the three modes', /In `team` mode.*In `lounge` mode.*In `watch` mode the bot answers only when named/],
    ['trust downgrade', /If someone on no list joins a private room, the bot treats the room as public/],
    ['public while someone unlisted is in it', /Whatever its settings say, a room is public to the agent while anyone on no list is in it/],
    ['leave without the agent', /`leave <room>` at any time.*type `\/leave` in the room.*Neither reaches the agent/],
    ['teammates are every account', /The teammates are every account on this gateway plus the roster/],
    ['fix owners', /the reply `fix owners` adds them/],
    ['sessions_send answers are not sent to owners', /does not IM owners the answer to a `sessions_send` task.*2026\.11\.3.*back to the session that asked.*Earlier versions can deliver it nowhere/],
    ['non-ASCII names', /non-ASCII letters cannot be owners, approved people or team members/],
    ['room rate limit silence', /silent in that room for up to two minutes/],
    ['an invited room that closed is created again', /invited room that closed before the bot joined it is created again/],
    ['a message can arrive twice after a stall', /long server stall, a message from the bot can arrive twice/],
    ['what is not built', /no TOC transport.*no pictures or files in a room/],
    ['files are off by default', /off by default.*`files\.directIm`.*`files\.sendFile`/],
    ['who may send files', /Owners and approved people.*Direct IM.*Send File/],
    ['a stranger offer gets no answer and no connection', /does not answer a stranger's offer and connects nowhere.*owners get the usual notice/],
    ['a teammate bot offer gets no answer', /teammate bot's offer gets no answer and no notice/],
    ['text is judged by content, Markdown included', /by its content.*Markdown/],
    ['the limits', /`files\.maxMb`.*10 by default.*3 files and no folders/],
    ['the relay requirement', /rendezvous relay.*`files\.relayHost`/],
    ['a refused file gets one IM', /refused gets one short IM/],
    ['the settings cover both directions', /Each setting covers both directions/],
    ['an empty file is refused', /empty file is refused/],
    ['more than 3 pictures in one message', /Direct IM message with more than 3 pictures is refused/],
    ['an offer of a kind that is off', /does not offer a kind that is switched off.*unanswered, with no IM/],
    ['no notice for a stranger when the kind is off', /usual notice when that kind of offer is switched on, and nothing otherwise/],
    ['the relay host takes no port', /`files\.relayHost`[^.]*no port/],
    ['who is sent files, and where', /sends them to an owner or an approved person, in an IM only/],
    ['which way a file goes out', /picture goes over Direct IM when `files\.directIm` is on.*Send File when `files\.sendFile` is on/],
    ['what an approved person can be sent', /approved person can be sent.*media folder, except one that somebody sent the bot/],
    ['the sending limits', /at most 3 files.*must be signed on/],
    ['what the person reads when a file is not sent', /not sent, the person gets a short IM.*with the link/],
    ['the buddy icon setting', /agent's avatar as its buddy icon.*`buddyIcon` to false/],
    ['what the icon needs', /square.*48 by 48 JPEG.*7168 bytes.*GIF/],
    ['web links are loaded by the host', /loaded by OpenClaw/],
    ['files stay until the host removes them', /`attachments\.ttlHours`.*`media\.ttlHours`.*Without that setting nothing is removed/],
    ['any kind is a setting for owners', /`files\.anyType` to true.*any kind from an owner/],
    ['how far files.maxMb goes', /`files\.maxMb` megabytes, 10 by default and at most 2047/],
    ['more than 25 MB is for an owner over Send File', /above 25 counts only for a file an owner sends the bot over Send File/],
    ['an approved person stays small', /approved person stays at pictures, PDFs and text of at most 25 MB/],
    ['a Direct IM picture stays small', /Direct IM picture stops at 25 MB/],
    ['the bot sends at most 25 MB', /file of any kind can go out, up to `files\.maxMb` megabytes and never more than 25\./],
    ['a large offer gets more time', /15 minutes.*256 KB a second.*102 minutes for 1536 MB/],
    ['the free space check', /declines a Send File offer that would leave.*less than 1 GB free/],
    ['a file is written as it arrives', /written to OpenClaw's media folder as it arrives and kept only when it arrived whole/],
    ['what is attached', /picture, a PDF or a text file of at most 25 MB reaches the agent as an attachment/],
    ['a file that is saved and not attached', /`\[file saved, not attached: <path> \(<name>, <content type>, <bytes> bytes\)\]`.*its own tools/],
    ['what the plugin removes', /removes only a file it saved and did not hand to the agent/],
    ['plaintext and files of any kind', /can become that owner\. With `files\.anyType` on, that person can also put a file of any kind on this host/],
    ['no file over 25 MB goes out', /does not send a folder or a file of more than 25 MB/],
    ['a killed gateway can leave a temporary file', /killed while a file arrives can leave a temporary file in the media folder/],
    ['a transfer ends with the server', /transfer through the relay ends when the server restarts/],
    ['several offers from one person at once', /can have several Send File offers to the bot running at once/],
    ['one Direct IM session and one outgoing transfer a person', /A person has one Direct IM session, and the bot sends a person one transfer at a time/],
    ['files are held for one turn', /holds the files a person sends over Send File until 2 seconds after that person's last such transfer ended.*one turn with all of them/],
    ['more files than a turn holds', /at most 10 files a turn, and more go into further turns/],
    ['a file is removed when the sender changed before the handover', /sender or the settings changed before the file was handed over/],
  ])('%s', (_name, pattern) => {
    expect(flat).toMatch(pattern);
  });

  it('gives the transfer limits the code has', () => {
    expect(flat).toContain(`anyone else at most ${FILES_LIMITS.perPerson}.`);
    expect(flat).toContain(`runs at most ${FILES_LIMITS.active} transfers at once, counting the ones it sends`);
    expect(flat).toContain(`until ${FILES_LIMITS.quietMs / 1000} seconds after`);
    expect(flat).toContain(`at most ${FILES_LIMITS.perTurn} files a turn`);
  });

  it('does not say a person has one transfer at a time', () => {
    expect(flat).not.toMatch(/one transfer of each kind at a time|at most 4 at once/);
  });

  it('does not say the plugin deletes nothing', () => {
    expect(flat).not.toMatch(/deletes nothing/);
  });

  it('does not say a file goes out up to files.maxMb with no cap', () => {
    expect(flat).not.toMatch(/can go out, up to `files\.maxMb` megabytes\./);
  });

  it('gives both install lines', () => {
    expect(lines).toContain('openclaw plugins install clawhub:@ukozi/openclaw-oscar');
    expect(lines).toContain('openclaw plugins install npm:@ukozi/openclaw-oscar');
  });
});

describe('README config example', () => {
  it('is valid for the real schema', () => {
    expect(configProblems(jsonBlock())).toEqual([]);
  });

  it('carries the tool line, the agent list, the binding and the command switch', () => {
    const cfg = jsonBlock() as {
      tools: { alsoAllow: string[] }; agents: { list: { id: string }[] };
      bindings: { agentId: string; match: { channel: string; accountId: string } }[];
      commands: { config: boolean; ownerAllowFrom: string[] };
      channels: { oscar: { owners: string[]; accounts: Record<string, { password: unknown }> } };
    };
    expect(cfg.tools.alsoAllow).toEqual(['message', 'oscar_delegate', 'oscar_status', 'oscar_room']);
    expect(cfg.agents.list.map((a) => a.id)).toContain(cfg.bindings[0]?.agentId);
    expect(cfg.bindings[0]?.match).toEqual({ channel: 'oscar', accountId: 'botone' });
    expect(cfg.commands.config).toBe(true);
    expect(cfg.commands.ownerAllowFrom).toEqual(cfg.channels.oscar.owners.map((o) => `oscar:${o}`));
    expect(cfg.channels.oscar.accounts.botone?.password).toEqual({ source: 'env', provider: 'default', id: 'OSCAR_PASSWORD' });
  });

  it('shows the files settings at their defaults', () => {
    const cfg = jsonBlock() as { channels: { oscar: { files: unknown } } };
    expect(cfg.channels.oscar.files).toEqual({ directIm: false, sendFile: false, maxMb: 10, anyType: false });
    expect(flat).toMatch(/`files` line shows the defaults/);
  });

  it('uses a room name with no dash, shaped like the one setup proposes', () => {
    const cfg = jsonBlock() as { channels: { oscar: { owners: string[]; room: { name: string } } } };
    const name = cfg.channels.oscar.room.name;
    expect(name).not.toContain('-');
    expect(name).toMatch(new RegExp(`^${cfg.channels.oscar.owners[0]}[a-z2-7]{4}$`));
  });

  it('uses only neutral names and an example host', () => {
    const block = JSON.stringify(jsonBlock());
    const names = [...block.matchAll(/"(?:screenName|agentId|id)":"([^"]+)"/g)].map((m) => m[1]);
    for (const name of names) expect(['botone', 'bottwo', 'main', 'OSCAR_PASSWORD']).toContain(name);
    expect(block).toContain('"host":"oscar.example.net"');
  });

  it('shows the password only as a SecretRef or a file path', () => {
    const literal = /\bpassword\b["']?\s*[:=]\s*["'`]?[^\s"'`{][^\s"'`]{15,}/i;
    expect(lines.filter((l) => literal.test(l))).toEqual([]);
    expect(text).toContain('"passwordFile": "/run/secrets/oscar-botone"');
    expect(text).not.toMatch(/--password/);
  });
});

describe('README style', () => {
  it('stays about a screen and a half', () => {
    expect(lines.length).toBeLessThanOrEqual(120);
  });

  it('is plain ASCII with no emoji, arrows, dashes or curly quotes', () => {
    expect(lines.filter((l) => /[^\x20-\x7e]/.test(l))).toEqual([]);
    expect(prose).not.toMatch(/--|->/);
  });

  it('writes headings in sentence case', () => {
    const headings = lines.filter((l) => l.startsWith('#')).map((l) => l.replace(/^#+\s*/, ''));
    expect(headings.length).toBeGreaterThan(3);
    for (const h of headings.slice(1)) {
      const later = h.split(' ').slice(1).filter((w) => /^[A-Z]/.test(w));
      expect(later).toEqual([]);
    }
  });

  it('has no sales words, badges or bold-led bullets', () => {
    expect(prose).not.toMatch(/\b(robust|seamless|powerful|comprehensive|leverag\w+|delve|blazing|effortless\w*|cutting-edge|feature-rich)\b/i);
    // Screenshots are fine; badges are not.
    expect(text).not.toMatch(/!\[[^\]]*\]\([^)]*(?:shields\.io|badgen|badge|travis-ci|circleci|codecov|app\.veyor)[^)]*\)/i);
    expect(lines.filter((l) => /^\s*[-*]\s+\*\*/.test(l))).toEqual([]);
  });

  it('names the older messenger only in the one allowed phrase', () => {
    const allowed = 'compatible with AOL Instant Messenger';
    expect(text.split(allowed)).toHaveLength(2);
    const rest = text.replace(allowed, '');
    expect(rest).not.toMatch(/\bAIM\b|\bAOL\b|Instant Messenger/);
  });

  it('keeps the package description to the same rule', () => {
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { description: string };
    expect(pkg.description).toBe('Use the OSCAR protocol, compatible with AOL Instant Messenger, to communicate with your OpenClaw agents.');
    expect(pkg.description.replace('compatible with AOL Instant Messenger', '')).not.toMatch(/\bAIM\b|\bAOL\b|Instant Messenger/);
  });
});
