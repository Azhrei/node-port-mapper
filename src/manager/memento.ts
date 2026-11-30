import { PortMappingError, PortMappingErrorCode } from '../errors/port-mapping-error.js';
import type { NatProtocol, PortMapping, TransportProtocol } from '../types/mapping.js';

/** A plain JSON snapshot of the mappings a `PortManager` holds. */
export interface MappingMemento {
  readonly version: 1;
  /** 128 random bits as hex. Identifies the manager instance that wrote the snapshot. */
  readonly instanceId: string;
  /** When the snapshot was taken, in epoch milliseconds. */
  readonly createdAtMs: number;
  readonly mappings: readonly PortMapping[];
  /**
   * Older ids of mappings whose external port changed, each pointing at the id the mapping
   * has now. Lets an application keep using the id it first received.
   */
  readonly links: Readonly<Record<string, string>>;
}

const MAX_MAPPINGS = 10_000;
const MAX_STRING = 4096;
const MAX_PROTOCOL_DATA_ENTRIES = 64;
const MAX_PORT = 65535;
const MAX_LIFETIME_SECONDS = 4294967295;
const NAT_PROTOCOLS: readonly string[] = ['pcp', 'nat-pmp', 'upnp'];
const TRANSPORT_PROTOCOLS: readonly string[] = ['TCP', 'UDP'];

function invalid(message: string, cause?: unknown): PortMappingError {
  return new PortMappingError(
    PortMappingErrorCode.INVALID_ARGUMENT,
    `invalid memento: ${message}`,
    cause === undefined ? {} : { cause },
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_STRING) {
    throw invalid(`${path} must be a non-empty string of at most ${String(MAX_STRING)} characters`);
  }
  return value;
}

function optionalText(value: unknown, path: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.length > MAX_STRING) {
    throw invalid(`${path} must be a string of at most ${String(MAX_STRING)} characters`);
  }
  return value;
}

function integer(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw invalid(`${path} must be an integer from ${String(min)} to ${String(max)}`);
  }
  return value;
}

function parseMapping(value: unknown, path: string): PortMapping {
  if (!isRecord(value)) {
    throw invalid(`${path} must be an object`);
  }
  const target = value['target'];
  if (!isRecord(target)) {
    throw invalid(`${path}.target must be an object`);
  }
  const natProtocol = value['natProtocol'];
  if (typeof natProtocol !== 'string' || !NAT_PROTOCOLS.includes(natProtocol)) {
    throw invalid(`${path}.natProtocol must be pcp, nat-pmp, or upnp`);
  }
  const protocol = value['protocol'];
  if (typeof protocol !== 'string' || !TRANSPORT_PROTOCOLS.includes(protocol)) {
    throw invalid(`${path}.protocol must be TCP or UDP`);
  }
  const externalAddress = optionalText(value['externalAddress'], `${path}.externalAddress`);
  const description = optionalText(value['description'], `${path}.description`);

  let protocolData: Record<string, string> | undefined;
  const rawData = value['protocolData'];
  if (rawData !== undefined) {
    if (!isRecord(rawData)) {
      throw invalid(`${path}.protocolData must be an object`);
    }
    const entries = Object.entries(rawData);
    if (entries.length > MAX_PROTOCOL_DATA_ENTRIES) {
      throw invalid(
        `${path}.protocolData has more than ${String(MAX_PROTOCOL_DATA_ENTRIES)} entries`,
      );
    }
    protocolData = {};
    for (const [key, entry] of entries) {
      if (typeof entry !== 'string' || entry.length > MAX_STRING) {
        throw invalid(`${path}.protocolData.${key} must be a string`);
      }
      protocolData[key] = entry;
    }
  }

  return {
    id: text(value['id'], `${path}.id`),
    natProtocol: natProtocol as NatProtocol,
    target: {
      interfaceAddress: text(target['interfaceAddress'], `${path}.target.interfaceAddress`),
      gatewayAddress: text(target['gatewayAddress'], `${path}.target.gatewayAddress`),
    },
    protocol: protocol as TransportProtocol,
    internalPort: integer(value['internalPort'], `${path}.internalPort`, 1, MAX_PORT),
    externalPort: integer(value['externalPort'], `${path}.externalPort`, 1, MAX_PORT),
    ...(externalAddress === undefined ? {} : { externalAddress }),
    lifetimeSeconds: integer(
      value['lifetimeSeconds'],
      `${path}.lifetimeSeconds`,
      0,
      MAX_LIFETIME_SECONDS,
    ),
    createdAtMs: integer(value['createdAtMs'], `${path}.createdAtMs`, 0, Number.MAX_SAFE_INTEGER),
    expiresAtMs: integer(value['expiresAtMs'], `${path}.expiresAtMs`, 0, Number.MAX_SAFE_INTEGER),
    ...(description === undefined ? {} : { description }),
    ...(protocolData === undefined ? {} : { protocolData }),
  };
}

/**
 * Validates data that came from outside (a file, a database, the network) and returns a
 * clean `MappingMemento`. Unknown fields are dropped. Anything wrong throws a
 * `PortMappingError` with code `INVALID_ARGUMENT` and a message that names the field.
 */
export function parseMemento(value: unknown): MappingMemento {
  if (!isRecord(value)) {
    throw invalid('the snapshot must be an object');
  }
  if (value['version'] !== 1) {
    throw invalid('version must be 1');
  }
  const instanceId = value['instanceId'];
  if (typeof instanceId !== 'string' || !/^[0-9a-f]{32}$/.test(instanceId)) {
    throw invalid('instanceId must be 32 lowercase hexadecimal characters');
  }
  const createdAtMs = integer(value['createdAtMs'], 'createdAtMs', 0, Number.MAX_SAFE_INTEGER);
  const rawMappings = value['mappings'];
  if (!Array.isArray(rawMappings)) {
    throw invalid('mappings must be an array');
  }
  if (rawMappings.length > MAX_MAPPINGS) {
    throw invalid(`mappings has more than ${String(MAX_MAPPINGS)} entries`);
  }
  const seen = new Set<string>();
  const mappings = (rawMappings as unknown[]).map((raw, index) => {
    const mapping = parseMapping(raw, `mappings[${String(index)}]`);
    if (seen.has(mapping.id)) {
      throw invalid(`mappings[${String(index)}].id ${mapping.id} appears twice`);
    }
    seen.add(mapping.id);
    return mapping;
  });

  const rawLinks = value['links'];
  if (!isRecord(rawLinks)) {
    throw invalid('links must be an object');
  }
  const linkEntries = Object.entries(rawLinks);
  if (linkEntries.length > MAX_MAPPINGS) {
    throw invalid(`links has more than ${String(MAX_MAPPINGS)} entries`);
  }
  for (const [from, to] of linkEntries) {
    if (from.length === 0 || from.length > MAX_STRING) {
      throw invalid('a link has an empty or oversized id');
    }
    if (typeof to !== 'string' || !seen.has(to)) {
      throw invalid(`link ${from} must point at the id of a mapping`);
    }
    if (seen.has(from)) {
      throw invalid(`link ${from} is also the id of a mapping`);
    }
  }
  const links = Object.fromEntries(linkEntries) as Record<string, string>;
  return { version: 1, instanceId, createdAtMs, mappings, links };
}
