import { PortMappingError, PortMappingErrorCode } from '../errors/port-mapping-error.js';
import type { FileApi } from '../manager/json-file-memento-store.js';
import type { BufferLimits } from './ring-buffer-sink.js';
import { DEFAULT_BUFFER_LIMITS } from './ring-buffer-sink.js';
import type { RetentionLimits } from './file-sink.js';
import type { RedactionMode } from './report.js';

export interface ReachabilityServiceConfig {
  readonly kind: 'echoip-port';
  /** The service address. The external port is appended. */
  readonly url: string;
  /** The least time between two requests to this service. */
  readonly minIntervalSeconds: number;
}

export interface DiagnosticsConfig {
  readonly version: 1;
  readonly buffer: BufferLimits;
  readonly redaction: RedactionMode;
  readonly fileSink: {
    readonly enabled: boolean;
    readonly directory: string;
    readonly baseName: string;
    readonly maxFileBytes: number;
    readonly maxFileAgeHours: number;
    readonly retention: RetentionLimits;
  };
  readonly reachability: {
    readonly enabled: boolean;
    readonly service: string;
    readonly services: Readonly<Record<string, ReachabilityServiceConfig>>;
  };
}

export const DEFAULT_DIAGNOSTICS_CONFIG: DiagnosticsConfig = {
  version: 1,
  buffer: DEFAULT_BUFFER_LIMITS,
  redaction: 'pseudonymize',
  fileSink: {
    enabled: false,
    directory: 'diagnostics',
    baseName: 'node-port-mapper',
    maxFileBytes: 1_048_576,
    maxFileAgeHours: 24,
    retention: { maxAgeDays: 14, maxFilesPerGateway: 10, maxGateways: 4 },
  },
  reachability: {
    enabled: false,
    service: 'ifconfig.co',
    services: {
      'ifconfig.co': {
        kind: 'echoip-port',
        url: 'https://ifconfig.co/port/',
        minIntervalSeconds: 60,
      },
    },
  },
};

function bad(path: string, problem: string): PortMappingError {
  return new PortMappingError(
    PortMappingErrorCode.INVALID_ARGUMENT,
    `diagnostics config: ${path} ${problem}`,
  );
}

type Plain = Record<string, unknown>;

function object(value: unknown, path: string): Plain {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw bad(path, 'must be an object');
  }
  return value as Plain;
}

/** Rejects keys that are not allowed, naming the first one. */
function onlyKeys(value: Plain, path: string, allowed: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw bad(path === '' ? key : `${path}.${key}`, 'is not a known key');
    }
  }
}

function integer(value: unknown, path: string, fallback: number, max: number): number {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw bad(path, `must be a whole number from 1 to ${String(max)}`);
  }
  return value;
}

function text(value: unknown, path: string, fallback: string): string {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw bad(path, 'must be a non-empty string');
  }
  return value;
}

function flag(value: unknown, path: string, fallback: boolean): boolean {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'boolean') {
    throw bad(path, 'must be true or false');
  }
  return value;
}

function section(root: Plain, key: string): Plain {
  const value = root[key];
  return value === undefined ? {} : object(value, key);
}

function parseService(value: unknown, path: string): ReachabilityServiceConfig {
  const service = object(value, path);
  onlyKeys(service, path, ['kind', 'url', 'minIntervalSeconds']);
  if (service['kind'] !== 'echoip-port') {
    throw bad(`${path}.kind`, 'must be "echoip-port"');
  }
  const url = text(service['url'], `${path}.url`, '');
  if (url === '') {
    throw bad(`${path}.url`, 'is required');
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw bad(`${path}.url`, 'must be a valid URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw bad(`${path}.url`, 'must start with http: or https:');
  }
  return {
    kind: 'echoip-port',
    url,
    minIntervalSeconds: integer(
      service['minIntervalSeconds'],
      `${path}.minIntervalSeconds`,
      60,
      86_400,
    ),
  };
}

/**
 * Checks a parsed configuration, fills in defaults, and returns the complete configuration.
 * Unknown keys and values out of range are rejected with an `INVALID_ARGUMENT` error that
 * names the key. A `services` entry replaces a default of the same name and adds new ones.
 */
export function parseDiagnosticsConfig(value: unknown): DiagnosticsConfig {
  const root = object(value, 'config');
  onlyKeys(root, '', ['version', 'buffer', 'redaction', 'fileSink', 'reachability']);
  if (root['version'] !== undefined && root['version'] !== 1) {
    throw bad('version', 'must be 1');
  }
  const defaults = DEFAULT_DIAGNOSTICS_CONFIG;

  const buffer = section(root, 'buffer');
  onlyKeys(buffer, 'buffer', ['maxEntries', 'maxBytes', 'maxBodyBytes', 'maxPinned']);
  const limits: BufferLimits = {
    maxEntries: integer(
      buffer['maxEntries'],
      'buffer.maxEntries',
      defaults.buffer.maxEntries,
      1_000_000,
    ),
    maxBytes: integer(
      buffer['maxBytes'],
      'buffer.maxBytes',
      defaults.buffer.maxBytes,
      1_073_741_824,
    ),
    maxBodyBytes: integer(
      buffer['maxBodyBytes'],
      'buffer.maxBodyBytes',
      defaults.buffer.maxBodyBytes,
      1_048_576,
    ),
    maxPinned: integer(buffer['maxPinned'], 'buffer.maxPinned', defaults.buffer.maxPinned, 100_000),
  };

  const redaction = root['redaction'] ?? defaults.redaction;
  if (redaction !== 'pseudonymize' && redaction !== 'none') {
    throw bad('redaction', 'must be "pseudonymize" or "none"');
  }

  const file = section(root, 'fileSink');
  onlyKeys(file, 'fileSink', [
    'enabled',
    'directory',
    'baseName',
    'maxFileBytes',
    'maxFileAgeHours',
    'retention',
  ]);
  const retention = section(file, 'retention');
  onlyKeys(retention, 'fileSink.retention', ['maxAgeDays', 'maxFilesPerGateway', 'maxGateways']);
  const base = defaults.fileSink;
  const baseName = text(file['baseName'], 'fileSink.baseName', base.baseName);
  if (!/^[A-Za-z0-9_-]+$/.test(baseName)) {
    throw bad('fileSink.baseName', 'may only hold letters, digits, underscore, and hyphen');
  }

  const reach = section(root, 'reachability');
  onlyKeys(reach, 'reachability', ['enabled', 'service', 'services']);
  const services: Record<string, ReachabilityServiceConfig> = {
    ...defaults.reachability.services,
  };
  if (reach['services'] !== undefined) {
    const given = object(reach['services'], 'reachability.services');
    for (const [name, entry] of Object.entries(given)) {
      services[name] = parseService(entry, `reachability.services.${name}`);
    }
  }
  const service = text(reach['service'], 'reachability.service', defaults.reachability.service);
  if (!(service in services)) {
    throw bad('reachability.service', `names "${service}", which is not in reachability.services`);
  }

  const config: DiagnosticsConfig = {
    version: 1,
    buffer: limits,
    redaction,
    fileSink: {
      enabled: flag(file['enabled'], 'fileSink.enabled', base.enabled),
      directory: text(file['directory'], 'fileSink.directory', base.directory),
      baseName,
      maxFileBytes: integer(
        file['maxFileBytes'],
        'fileSink.maxFileBytes',
        base.maxFileBytes,
        1_073_741_824,
      ),
      maxFileAgeHours: integer(
        file['maxFileAgeHours'],
        'fileSink.maxFileAgeHours',
        base.maxFileAgeHours,
        8_760,
      ),
      retention: {
        maxAgeDays: integer(
          retention['maxAgeDays'],
          'fileSink.retention.maxAgeDays',
          base.retention.maxAgeDays,
          3_650,
        ),
        maxFilesPerGateway: integer(
          retention['maxFilesPerGateway'],
          'fileSink.retention.maxFilesPerGateway',
          base.retention.maxFilesPerGateway,
          10_000,
        ),
        maxGateways: integer(
          retention['maxGateways'],
          'fileSink.retention.maxGateways',
          base.retention.maxGateways,
          1_000,
        ),
      },
    },
    reachability: {
      enabled: flag(reach['enabled'], 'reachability.enabled', defaults.reachability.enabled),
      service,
      services,
    },
  };
  return config;
}

/**
 * Reads and checks a configuration file through `files`. The library never searches for the
 * file, the caller names it. A missing file gives the defaults. A file that is not valid JSON
 * or not a valid configuration is an error.
 */
export async function loadDiagnosticsConfig(
  files: Pick<FileApi, 'readText'>,
  path: string,
): Promise<DiagnosticsConfig> {
  const content = await files.readText(path);
  if (content === undefined) {
    return parseDiagnosticsConfig({});
  }
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch (error) {
    throw new PortMappingError(
      PortMappingErrorCode.INVALID_ARGUMENT,
      `diagnostics config: ${path} is not valid JSON`,
      { cause: error },
    );
  }
  return parseDiagnosticsConfig(value);
}
