import { isIPv4, isIPv6 } from 'node:net';
import { fromPcpBytes, toPcpBytes } from '../protocols/pcp/ip-address.js';
import type { DeviceIdentity } from './identity.js';
import type { TraceEntry } from './trace-entry.js';

export type AddressKind =
  | 'private'
  | 'cgnat'
  | 'global'
  | 'link-local'
  | 'loopback'
  | 'multicast'
  | 'unspecified'
  | 'documentation';

/** The kinds that identify nobody and are left as they are. */
const KEPT_KINDS: ReadonlySet<AddressKind> = new Set(['loopback', 'multicast', 'unspecified']);

function stripZone(address: string): string {
  const index = address.indexOf('%');
  return index < 0 ? address : address.slice(0, index);
}

function bytesOf(address: string): Uint8Array | undefined {
  const bare = stripZone(address.replace(/^\[|\]$/g, ''));
  if (!isIPv4(bare) && !isIPv6(bare)) {
    return undefined;
  }
  try {
    return toPcpBytes(bare);
  } catch {
    return undefined;
  }
}

function isMapped(bytes: Uint8Array): boolean {
  return (
    bytes.subarray(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff
  );
}

/** What kind of address this is, or `undefined` when it is not an IP address. */
export function classifyAddress(address: string): AddressKind | undefined {
  const bytes = bytesOf(address);
  if (bytes === undefined) {
    return undefined;
  }
  if (isMapped(bytes)) {
    const [a = 0, b = 0, c = 0] = bytes.subarray(12);
    if (a === 0 && b === 0 && c === 0 && bytes[15] === 0) return 'unspecified';
    if (a === 127) return 'loopback';
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'private';
    if (a === 100 && b >= 64 && b <= 127) return 'cgnat';
    if (a === 169 && b === 254) return 'link-local';
    if (a >= 224 && a <= 239) return 'multicast';
    if (
      (a === 192 && b === 0 && c === 2) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113)
    ) {
      return 'documentation';
    }
    return 'global';
  }
  const first = bytes[0] ?? 0;
  const second = bytes[1] ?? 0;
  if (bytes.every((byte) => byte === 0)) return 'unspecified';
  if (bytes.subarray(0, 15).every((byte) => byte === 0) && bytes[15] === 1) return 'loopback';
  if (first === 0xff) return 'multicast';
  if (first === 0xfe && (second & 0xc0) === 0x80) return 'link-local';
  if ((first & 0xfe) === 0xfc) return 'private';
  if (first === 0x20 && second === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8)
    return 'documentation';
  return 'global';
}

/** Whether the external address of a gateway shows a second NAT in front of it. */
export function isSecondNat(kind: AddressKind | undefined): boolean {
  return kind === 'private' || kind === 'cgnat';
}

export interface RedactionSummary {
  /** How many distinct values of each sort were replaced. */
  readonly replaced: Readonly<Record<string, number>>;
  /**
   * Datagram bytes cannot hold a name, so addresses inside them are replaced by a real looking
   * address of the same kind. This says which placeholder each stands for.
   */
  readonly binaryPlaceholders: Readonly<Record<string, string>>;
}

/** Synthetic address of a kind and number, written into datagram bytes. */
function syntheticBytes(kind: AddressKind, n: number, v6: boolean): Uint8Array {
  const low = Math.min(n, 250);
  if (!v6) {
    const base: Record<string, readonly [number, number, number]> = {
      private: [10, 0, 0],
      cgnat: [100, 64, 0],
      'link-local': [169, 254, 0],
      documentation: [198, 51, 100],
      global: [203, 0, 113],
    };
    const [a, b, c] = base[kind] ?? [203, 0, 113];
    return toPcpBytes(`${String(a)}.${String(b)}.${String(c)}.${String(low)}`);
  }
  const prefix: Record<string, string> = {
    private: 'fd00::',
    'link-local': 'fe80::',
    documentation: '2001:db8:1::',
    global: '2001:db8::',
  };
  return toPcpBytes(`${prefix[kind] ?? '2001:db8::'}${low.toString(16)}`);
}

const MAC = /\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b/g;
const UUID = /\buuid:[0-9A-Fa-f-]{8,}/gi;
const IPV4 = /(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])/g;
const IPV6 = /[0-9A-Fa-f:]*:[0-9A-Fa-f:.]*(?:%[A-Za-z0-9_.-]+)?/g;
const SERIAL_TAG = /(<(?:\w+:)?serialNumber>)([^<]+)(<)/g;
const UDN_TAG = /(<(?:\w+:)?UDN>)([^<]+)(<)/g;
const DESCRIPTION_TAG =
  /(<(?:\w+:)?(?:NewPortMappingDescription|PortMappingDescription)>)([^<]+)(<)/g;
const VERSION_TAGS =
  /(<(?:\w+:)?(?:modelNumber|modelName|modelDescription|friendlyName|manufacturer|deviceType)>)([^<]*)(<)/g;
const VERSION_HEADERS = new Set(['server', 'user-agent']);

/**
 * Replaces addresses and identifiers with stable placeholders, so the same value is always the
 * same placeholder within one report and the kind of address stays readable. See
 * `design/diagnostics.md`.
 */
export class Redactor {
  private readonly names = new Map<string, string>();
  private readonly counters = new Map<string, number>();
  private readonly known = new Map<string, string>();
  private readonly syntheticOf = new Map<string, string>();

  /** The placeholder for one address, or the address itself when it identifies nobody. */
  address(address: string): string {
    const kind = classifyAddress(address);
    if (kind === undefined || KEPT_KINDS.has(kind)) {
      return address;
    }
    const bytes = bytesOf(address);
    return this.name(kind, `ip:${Buffer.from(bytes ?? []).toString('hex')}`, kind, bytes);
  }

  /** Remembers a value that must be replaced wherever it appears, such as a serial number. */
  learn(sort: 'serial' | 'uuid' | 'mac', value: string): void {
    if (value.length >= 4 && !this.known.has(value)) {
      this.known.set(value, this.name(sort, `${sort}:${value.toLowerCase()}`, sort));
    }
  }

  learnIdentity(identity: DeviceIdentity): void {
    if (identity.serialNumber !== undefined) this.learn('serial', identity.serialNumber);
    if (identity.udn !== undefined) this.learn('uuid', identity.udn);
  }

  /** The identity with its identifying fields replaced. */
  identity(identity: DeviceIdentity): DeviceIdentity {
    this.learnIdentity(identity);
    const out: Record<string, unknown> = { natProtocol: identity.natProtocol };
    for (const [key, value] of Object.entries(identity)) {
      if (key === 'natProtocol' || typeof value !== 'string') continue;
      out[key] = this.text(value, { keepVersions: true });
    }
    return out as unknown as DeviceIdentity;
  }

  /** Free text with every address, MAC, UUID, serial, and port mapping description replaced. */
  text(text: string, options: { keepVersions?: boolean } = {}): string {
    let out = text;
    const stash: string[] = [];
    out = out.replace(VERSION_TAGS, (_all, open: string, body: string, close: string) => {
      stash.push(body);
      return `${open}\uE000${String(stash.length - 1)}\uE000${close}`;
    });
    out = out.replace(
      SERIAL_TAG,
      (_a, o: string, v: string, c: string) => `${o}${this.named('serial', v)}${c}`,
    );
    out = out.replace(
      UDN_TAG,
      (_a, o: string, v: string, c: string) => `${o}${this.named('uuid', v)}${c}`,
    );
    out = out.replace(
      DESCRIPTION_TAG,
      (_a, o: string, v: string, c: string) => `${o}${this.named('description', v)}${c}`,
    );
    out = this.replaceKnown(out);
    out = out.replace(UUID, (value) => this.named('uuid', value));
    out = this.replaceMacsAndAddresses(out, options.keepVersions === true);
    return out.replace(/\uE000(\d+)\uE000/g, (_all, index: string) =>
      this.replaceMacsAndAddresses(stash[Number(index)] ?? '', true),
    );
  }

  /** The entry with everything identifying replaced. */
  entry(entry: TraceEntry): TraceEntry {
    const gateway =
      entry.gateway === undefined ? {} : { gateway: this.address(stripZone(entry.gateway)) };
    const base = { seq: entry.seq, atMs: entry.atMs, ...gateway };
    switch (entry.kind) {
      case 'udp-open':
        return { ...entry, ...gateway, localAddress: this.address(entry.localAddress) };
      case 'udp-close':
        return { ...entry, ...gateway };
      case 'udp-send':
      case 'udp-receive': {
        const redacted = this.datagram(entry.bytesHex, entry.truncated);
        return {
          ...entry,
          ...gateway,
          address: this.address(entry.address),
          bytesHex: redacted ?? '',
          ...(redacted === undefined ? { hexOmitted: true } : {}),
        };
      }
      case 'http-request':
        return {
          ...entry,
          ...gateway,
          url: this.text(entry.url),
          ...(entry.zoneId === undefined ? {} : { zoneId: 'zone' }),
          ...(entry.localAddress === undefined
            ? {}
            : { localAddress: this.address(entry.localAddress) }),
          headers: this.headers(entry.headers),
          ...(entry.body === undefined ? {} : { body: this.text(entry.body) }),
        };
      case 'http-response':
        return {
          ...entry,
          ...gateway,
          url: this.text(entry.url),
          headers: this.headers(entry.headers),
          body: this.text(entry.body),
        };
      case 'http-error':
        return {
          ...entry,
          ...gateway,
          url: this.text(entry.url),
          message: this.text(entry.message),
        };
      case 'note':
        return {
          ...entry,
          ...gateway,
          message: this.text(entry.message),
          ...(entry.data === undefined
            ? {}
            : { data: this.value(entry.data) as Record<string, unknown> }),
          ...(base.seq < 0 ? {} : {}),
        };
    }
  }

  /** Redacts a list of entries, learning every identity first so earlier entries are covered. */
  entries(entries: readonly TraceEntry[]): TraceEntry[] {
    for (const entry of entries) {
      if (entry.kind === 'note' && entry.source === 'identity' && entry.data !== undefined) {
        const { serialNumber, udn } = entry.data as { serialNumber?: unknown; udn?: unknown };
        if (typeof serialNumber === 'string') this.learn('serial', serialNumber);
        if (typeof udn === 'string') this.learn('uuid', udn);
      }
    }
    return entries.map((entry) => this.entry(entry));
  }

  summary(): RedactionSummary {
    const replaced: Record<string, number> = {};
    for (const [sort, count] of this.counters) {
      replaced[sort] = count;
    }
    return { replaced, binaryPlaceholders: Object.fromEntries(this.syntheticOf) };
  }

  private headers(headers: Readonly<Record<string, string>>): Record<string, string> {
    return Object.fromEntries(
      Object.entries(headers).map(([name, value]) => [
        name,
        this.text(value, { keepVersions: VERSION_HEADERS.has(name.toLowerCase()) }),
      ]),
    );
  }

  private value(value: unknown): unknown {
    if (typeof value === 'string') return this.text(value);
    if (Array.isArray(value)) return value.map((item) => this.value(item));
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, this.value(item)]),
      );
    }
    return value;
  }

  private name(sort: string, key: string, kind: string, bytes?: Uint8Array): string {
    const existing = this.names.get(key);
    if (existing !== undefined) return existing;
    const next = (this.counters.get(sort) ?? 0) + 1;
    this.counters.set(sort, next);
    const placeholder = `${sort}-${String(next)}`;
    this.names.set(key, placeholder);
    if (bytes !== undefined) {
      const v6 = !isMapped(bytes);
      this.syntheticOf.set(
        placeholder,
        fromPcpBytes(syntheticBytes(kind as AddressKind, next, v6)),
      );
    }
    return placeholder;
  }

  private named(sort: 'serial' | 'uuid' | 'description', value: string): string {
    return this.name(sort, `${sort}:${value.trim().toLowerCase()}`, sort);
  }

  private replaceKnown(text: string): string {
    let out = text;
    for (const [value, placeholder] of [...this.known].sort((a, b) => b[0].length - a[0].length)) {
      out = out.split(value).join(placeholder);
    }
    return out;
  }

  private replaceMacsAndAddresses(text: string, keepVersions: boolean): string {
    let out = text.replace(MAC, (mac) =>
      this.name('mac', `mac:${mac.toLowerCase().replace(/-/g, ':')}`, 'mac'),
    );
    out = out.replace(IPV6, (token) => this.v6Token(token));
    if (!keepVersions) {
      out = out.replace(IPV4, (token) => this.address(token));
    }
    return out;
  }

  private v6Token(token: string): string {
    for (const candidate of [token, token.replace(/[:.]+$/, '')]) {
      if (candidate !== '' && isIPv6(stripZone(candidate))) {
        const replaced = this.address(candidate);
        return replaced + token.slice(candidate.length);
      }
    }
    return token;
  }

  /** Redacted hex of a datagram, or `undefined` when it cannot be done with certainty. */
  private datagram(hex: string, truncated: boolean): string | undefined {
    const bytes = Uint8Array.from(Buffer.from(hex, 'hex'));
    if (bytes.length === 0) return '';
    const first = bytes[0] ?? 0;
    if (first >= 0x41 && first <= 0x7a) {
      const text = new TextDecoder('utf-8', { fatal: true });
      try {
        return Buffer.from(this.text(text.decode(bytes)), 'utf8').toString('hex');
      } catch {
        return undefined;
      }
    }
    if (truncated) return undefined;
    if (first === 0) return this.natPmp(bytes);
    if (first === 2) return this.pcp(bytes);
    return undefined;
  }

  private natPmp(bytes: Uint8Array): string | undefined {
    // Version 0. Only the external address reply (opcode 128, 12 bytes) holds an address.
    if (bytes.length === 12 && bytes[1] === 128) {
      const out = Uint8Array.from(bytes);
      const mapped = toPcpBytes(
        `${String(bytes[8])}.${String(bytes[9])}.${String(bytes[10])}.${String(bytes[11])}`,
      );
      const replaced = this.binaryAddress(mapped);
      out.set(replaced.subarray(12, 16), 8);
      return Buffer.from(out).toString('hex');
    }
    return bytes.length <= 16 ? Buffer.from(bytes).toString('hex') : undefined;
  }

  private pcp(bytes: Uint8Array): string | undefined {
    // Version 2. The client address is at 8 in a request. A MAP payload starts at 24 with its
    // external address at 44. Anything of another shape is left out, not guessed at.
    if (bytes.length !== 24 && bytes.length !== 60) return undefined;
    const out = Uint8Array.from(bytes);
    const isResponse = ((bytes[1] ?? 0) & 0x80) !== 0;
    const fields = isResponse
      ? bytes.length === 60
        ? [44]
        : []
      : bytes.length === 60
        ? [8, 44]
        : [8];
    for (const offset of fields) {
      out.set(this.binaryAddress(bytes.subarray(offset, offset + 16)), offset);
    }
    return Buffer.from(out).toString('hex');
  }

  private binaryAddress(field: Uint8Array): Uint8Array {
    const text = fromPcpBytes(field);
    const kind = classifyAddress(text);
    if (kind === undefined || KEPT_KINDS.has(kind)) return Uint8Array.from(field);
    this.address(text);
    const placeholder = this.names.get(`ip:${Buffer.from(field).toString('hex')}`);
    const synthetic = placeholder === undefined ? undefined : this.syntheticOf.get(placeholder);
    return synthetic === undefined ? new Uint8Array(16) : toPcpBytes(synthetic);
  }
}
