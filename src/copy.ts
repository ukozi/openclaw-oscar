import type { RoomProfile } from './config.js';
import type { Refusal } from './inbound/media-gate.js';
import type { SendProblem } from './sending/notes.js';

export type AwayFamily = 'shell' | 'files' | 'web' | 'handoff' | 'memory';
export type Outcome = 'done' | 'none' | 'failed';

const AWAY_DEFAULT = 'Working on something. Back in a bit.';

const AWAY_PHRASES: Record<AwayFamily, string> = {
  shell: 'Running some commands',
  files: 'Working in some files',
  web: 'Looking something up',
  handoff: 'Handing work to a teammate',
  memory: 'Checking my notes',
};

const OUTCOMES: Record<Outcome, string> = {
  done: 'done',
  none: 'nothing to report',
  failed: 'that failed on my side',
};

const TRUST_LINES = {
  private:
    'This room is private: only your owner and your teammates are here. You may talk about personal details your owner has shared with you.',
  public:
    'This room is public: anyone on the server can read it. Do not share personal details about your owner, such as where they live, family, money, health or contacts. Offer to continue by IM instead.',
} as const;

const FILE_REFUSALS: Record<Refusal, (maxMb: number) => string> = {
  'too-large': (maxMb) => `That file is too large for me. I can take files up to ${maxMb} MB.`,
  'wrong-type': () => "I can't take that kind of file. I can take pictures, PDFs and text files.",
  'too-many': () => 'I can take up to 3 files at a time, and no folders.',
  busy: () => "I'm still receiving your files. Send the next one when one of them is done.",
  'busy-others': () => "I'm busy receiving other files. Send it again in a minute.",
  damaged: () => "That file didn't arrive in one piece. Please send it again.",
  'no-space': () => "I don't have room for that file right now.",
};

// The lines said when a file is not sent.
const FILE_NOT_SENT: Record<SendProblem, (p: { maxMb: number; link?: string }) => string> = {
  off: () => "I can't send files here.",
  failed: ({ link }) => (link ? `I couldn't send you that file. Here is the link: ${link}` : "I couldn't send you that file."),
  'too-large': ({ maxMb }) => `That file is too large for me to send. I can send files up to ${maxMb} MB.`,
  'too-many': () => 'I can send up to 3 files at a time. I left the rest out.',
};

function orDefault(text: string, fallback: string): string {
  return text.trim().length > 0 ? text : fallback;
}

export type DelegateErrorKind =
  | 'not-in-room'
  | 'absent'
  | 'not-below'
  | 'hops'
  | 'wildcard'
  | 'mismatch'
  | 'rate'
  | 'send-failed'
  | 'lost-turn'
  | 'too-long'
  | 'empty';

function setupOptions(teammates: string[]): string[] {
  return [
    'team: one bot answers each line that names nobody, the highest ranked one present, and it can hand the job to another bot.',
    'lounge: every bot present may answer an owner, and bots answering each other stop after four lines until a person speaks.',
    'watch: I answer only when someone names me.',
    "private: I may talk about your personal details there. public: I won't, because anyone who learns the room's name can join and read it.",
    ...(teammates.length > 1 ? [`Add a rank to set who leads in team mode, like '${['team', 'private', ...teammates].join(' ')}'.`] : []),
  ];
}

export const copy = {
  noticeIm: (name: string): string => `${name} tried to message me. I did not reply.`,
  noticeInvite: (name: string): string => `${name} invited me to a chat. I did not join.`,
  noticeFile: (name: string): string => `${name} tried to send me a file. I did not accept it.`,
  noticeApprove: (name: string, viaChat: boolean): string =>
    viaChat
      ? `To let them in, reply: /allowlist add dm ${name}`
      : `To let them in, add ${name} to channels.oscar.allowFrom.`,
  noticeOddName: (): string => 'That name contains unusual letters.',
  noticeRollup: (n: number): string =>
    n === 1
      ? '1 more person tried to reach me this hour. I did not reply to them.'
      : `${n} more people tried to reach me this hour. I did not reply to any of them.`,
  unlistedJoin: (name: string, room: string): string => `${name} joined ${room}. They are not on my lists.`,
  inviteFull: (): string => "I can't join right now, I'm in too many rooms.",
  ack: (text: string): string => orDefault(text, 'on it'),
  busy: (text: string): string => orDefault(text, 'busy, will pick this up next'),
  closing: (): string => 'nothing to add',
  takeover: (lead: string): string => `${lead} is quiet, I'll take this.`,
  mismatch: (a: string, b: string): string =>
    `${a} and ${b} disagree about the chain of command. Using name order until their configs match.`,
  outcome: (delegator: string, id: string, kind: Outcome): string => `${delegator}: ${OUTCOMES[kind]} [d:${id}]`,
  delegateError: (kind: DelegateErrorKind, to = ''): string => {
    switch (kind) {
      case 'not-in-room':
        return 'hand-offs only work in a room; tell the owner';
      case 'absent':
        return `${to} is not in this room`;
      case 'not-below':
        return `${to} is not below you in the chain`;
      case 'hops':
        return 'too many hops';
      case 'wildcard':
        return 'the chain is unsafe on this host: commands.ownerAllowFrom contains *';
      case 'mismatch':
        return `${to} has a different chain config; hand-offs to it are off until the configs match`;
      case 'rate':
        return 'the room is rate limited and the hand-off has not gone out; tell the owner';
      case 'lost-turn':
        return 'I lost track of who asked for this; ask them to repeat it';
      case 'too-long':
        return 'the task is too long for one room message; shorten it';
      case 'send-failed':
        return 'the hand-off could not be sent; tell the owner';
      case 'empty':
        return 'say what the job is';
    }
  },
  delegateSent: (to: string, id: string): string => `handed to ${to} as ${id}`,
  noteTimeout: (to: string, id: string, minutes: number): string =>
    `System note: ${to} has not answered hand-off ${id} after ${minutes} minutes. Tell the person who asked.`,
  noteLeft: (to: string, id: string): string =>
    `System note: ${to} left the room before answering hand-off ${id}. Tell the person who asked.`,
  noteLostLedger: (id: string): string =>
    `System note: this is a result for hand-off ${id}, which I no longer have a record of.`,
  noteResult: (to: string, id: string): string => `System note: ${to} finished hand-off ${id}. Review the result below.`,
  awayDefault: (): string => AWAY_DEFAULT,
  awayPhrase: (family: AwayFamily): string => AWAY_PHRASES[family],
  awayAutoReply: (line: string): string => orDefault(line.trim(), AWAY_DEFAULT),
  trustLine: (trust: keyof typeof TRUST_LINES): string => TRUST_LINES[trust],
  profileSummary: (profile: RoomProfile, rankWord: boolean): string =>
    [profile.mode, profile.trust, profile.rank?.length ? `${rankWord ? 'rank ' : ''}${profile.rank.join(' ')}` : undefined]
      .filter(Boolean)
      .join(', '),
  setupAskNew: (room: string, teammates: string[], inviter?: string): string =>
    [
      `I joined ${room}${inviter ? ` (invited by ${inviter})` : ''}. I won't talk there until you tell me how to act. ` +
        `Reply with a mode, then private or public, like 'watch private'.`,
      ...setupOptions(teammates),
      'Reply leave to send me away.',
    ].join('\n'),
  setupAskBack: (room: string, summary: string, teammates: string[]): string =>
    [`I'm back in ${room}. Last time: ${summary}. Reply same to keep that, new settings, or leave.`, ...setupOptions(teammates)].join('\n'),
  setupReminder: (room: string): string => `I'm waiting for your settings for ${room} before I talk there.`,
  setupApplied: (room: string, summary: string): string => `${room}: ${summary}.`,
  setupLeaving: (room: string): string => `Leaving ${room}.`,
  leaveHome: (room: string): string => `${room} is my home room; change channels.oscar.room to move me.`,
  notInRoom: (room: string): string => `I'm not in ${room}.`,
  setupNotUnderstood: (word: string): string =>
    `I didn't understand '${word}'. Reply team, lounge or watch, then private or public, or leave.`,
  setupWhichRoom: (room: string): string =>
    `More than one room is waiting. Start with the room name, like '${room} team private'.`,
  setupConfigRoom: (room: string): string => `${room} is set in my config.`,
  trustDowngraded: (name: string, room: string): string =>
    `${name} joined ${room}, who isn't on my lists. I'm treating ${room} as public now. Reply '${room} private' to change it back.`,
  trustExposed: (name: string, room: string): string =>
    `${name} is in ${room} and isn't on my lists. I'm treating ${room} as public while they are there.`,
  ownersMissing: (entry: string): string =>
    `OpenClaw doesn't treat you as an owner over IM, so some of my tools refuse you. Reply 'fix owners' and I'll add ${entry} to commands.ownerAllowFrom.`,
  ownersFixed: (list: string): string => `Added ${list} to commands.ownerAllowFrom.`,
  ownersNothingToFix: (): string => 'Nothing to add; every owner is already listed.',
  ownersFixFailed: (reason: string): string => `I couldn't change the config: ${reason}.`,
  fileRefused: (why: Refusal, maxMb: number): string => FILE_REFUSALS[why](maxMb),
  fileNotSent: (why: SendProblem, p: { maxMb: number; link?: string }): string => FILE_NOT_SENT[why](p),
};
