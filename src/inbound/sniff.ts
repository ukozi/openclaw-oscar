export type Sniffed = { kind: 'image' | 'pdf' | 'text'; contentType: string } | { kind: 'other' };

export type Sniffer = {
  push(chunk: Uint8Array): void;
  // True once 26 bytes have come. From then on early() cannot change.
  ready(): boolean;
  // The image or PDF type, once the first bytes show one.
  early(): string | undefined;
  // Once true, no further byte can make the file an image, a PDF or text.
  isOther(): boolean;
  end(): Sniffed;
};

// No signature check reads past this many bytes.
const HEAD = 26;

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const BMP_HEADER_SIZES = new Set([12, 40, 52, 56, 64, 108, 124]);
const TEXT_TYPES: Record<string, string> = {
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
};

function startsWith(bytes: Uint8Array, sig: readonly number[] | string, at = 0): boolean {
  const want = typeof sig === 'string' ? [...sig].map((c) => c.charCodeAt(0)) : sig;
  if (bytes.length < at + want.length) return false;
  return want.every((b, i) => bytes[at + i] === b);
}

function isBmp(bytes: Uint8Array): boolean {
  if (bytes.length < HEAD || !startsWith(bytes, 'BM') || !startsWith(bytes, [0, 0, 0, 0], 6)) return false;
  const header = (bytes[14] ?? 0) | ((bytes[15] ?? 0) << 8) | ((bytes[16] ?? 0) << 16) | ((bytes[17] ?? 0) << 24);
  return BMP_HEADER_SIZES.has(header);
}

function imageType(bytes: Uint8Array): string | undefined {
  if (startsWith(bytes, PNG)) return 'image/png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, 'GIF87a') || startsWith(bytes, 'GIF89a')) return 'image/gif';
  if (isBmp(bytes)) return 'image/bmp';
  if (startsWith(bytes, 'RIFF') && startsWith(bytes, 'WEBP', 8)) return 'image/webp';
  return undefined;
}

// Tab, line feed, form feed and carriage return are the only control bytes text may hold.
function onlyTextBytes(bytes: Uint8Array): boolean {
  for (const b of bytes) {
    if (b === 0x7f || (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0c && b !== 0x0d)) return false;
  }
  return true;
}

export function textType(name: string): string {
  const base = baseName(name);
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  return TEXT_TYPES[ext] ?? 'text/plain';
}

function signature(bytes: Uint8Array): { kind: 'image' | 'pdf'; contentType: string } | undefined {
  const image = imageType(bytes);
  if (image !== undefined) return { kind: 'image', contentType: image };
  if (startsWith(bytes, '%PDF-')) return { kind: 'pdf', contentType: 'application/pdf' };
  return undefined;
}

function judge(head: Uint8Array, text: () => boolean, name: string): Sniffed {
  return signature(head) ?? (text() ? { kind: 'text', contentType: textType(name) } : { kind: 'other' });
}

export function sniff(bytes: Uint8Array, name: string): Sniffed {
  return judge(bytes, () => bytes.length > 0 && onlyTextBytes(bytes), name);
}

export function createSniffer(name: string): Sniffer {
  const head = new Uint8Array(HEAD);
  let count = 0;
  let clean = true;
  const seen = (): Uint8Array => head.subarray(0, Math.min(count, HEAD));
  const early = (): string | undefined => signature(seen())?.contentType;
  return {
    push(chunk) {
      if (count < HEAD) head.set(chunk.subarray(0, HEAD - count), count);
      count += chunk.length;
      clean &&= onlyTextBytes(chunk);
    },
    ready: () => count >= HEAD,
    early,
    isOther: () => !clean && count >= HEAD && early() === undefined,
    end: () => judge(seen(), () => count > 0 && clean, name),
  };
}

export function baseName(name: string): string {
  const last = name.split(/[/\\:\u0001]/).pop() ?? '';
  const clean = Array.from(last.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim())
    .slice(0, 100)
    .join('');
  return clean === '' || clean === '.' || clean === '..' ? 'file' : clean;
}
