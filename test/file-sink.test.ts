import { describe, expect, it } from 'vitest';
import { FileSink, gatewayKey, type FileSinkOptions } from '../src/diagnostics/file-sink.js';
import type { TraceEntry } from '../src/diagnostics/trace-entry.js';
import { FakeClock } from './doubles/fake-clock.js';
import { FakeFileApi } from './doubles/fake-file-api.js';

const DIR = '/logs';
const DAY = 86_400_000;

function entry(seq: number, gateway?: string): TraceEntry {
  return {
    seq,
    atMs: seq,
    kind: 'note',
    source: 't',
    message: 'm',
    ...(gateway === undefined ? {} : { gateway }),
  };
}

function setup(overrides: Partial<FileSinkOptions> = {}) {
  const files = new FakeFileApi();
  const clock = new FakeClock(1_000_000_000_000);
  const errors: Error[] = [];
  const sink = new FileSink({
    files,
    clock,
    directory: DIR,
    baseName: 'trace',
    maxFileBytes: 1_000_000,
    maxFileAgeHours: 24,
    retention: { maxAgeDays: 14, maxFilesPerGateway: 10, maxGateways: 4 },
    onError: (error) => errors.push(error),
    ...overrides,
  });
  const names = (): string[] =>
    [...files.files.keys()].map((path) => path.slice(DIR.length + 1)).sort();
  return { files, clock, sink, errors, names };
}

describe('FileSink', () => {
  it('writes JSON lines into a per-gateway file whose name hides the address', async () => {
    const { files, sink, names } = setup();
    sink.record(entry(0, '192.168.1.1'));
    sink.record(entry(1, '192.168.1.1'));
    await sink.flush();
    expect(names()).toHaveLength(1);
    expect(names()[0]).toMatch(/^trace\.[0-9a-f]{8}\.\d{15}\.jsonl$/);
    expect(names()[0]).not.toContain('192');
    const [content] = [...files.files.values()];
    expect(
      content
        ?.trim()
        .split('\n')
        .map((line) => (JSON.parse(line) as TraceEntry).seq),
    ).toEqual([0, 1]);
    expect(files.directories.has(DIR)).toBe(true);
  });

  it('keeps gateways in separate files', async () => {
    const { sink, names } = setup();
    sink.record(entry(0, '192.168.1.1'));
    sink.record(entry(1, '10.0.0.1'));
    sink.record(entry(2));
    await sink.flush();
    expect(names()).toHaveLength(3);
    expect(names().some((name) => name.includes('.unassigned.'))).toBe(true);
    expect(gatewayKey('192.168.1.1')).not.toBe(gatewayKey('10.0.0.1'));
  });

  it('starts a new file at the size limit', async () => {
    const line = `${JSON.stringify(entry(0, 'g'))}\n`.length;
    const { clock, sink, names } = setup({ maxFileBytes: line * 2 });
    for (let seq = 0; seq < 5; seq += 1) {
      sink.record(entry(seq, 'g'));
      clock.advanceMs(1);
    }
    await sink.flush();
    expect(names()).toHaveLength(3);
  });

  it('starts a new file at the age limit', async () => {
    const { clock, sink, names } = setup({ maxFileAgeHours: 1 });
    sink.record(entry(0, 'g'));
    await sink.flush();
    clock.advanceMs(3_600_000);
    sink.record(entry(1, 'g'));
    await sink.flush();
    expect(names()).toHaveLength(2);
  });

  it('never reuses a name even when the clock stands still', async () => {
    const line = `${JSON.stringify(entry(0, 'g'))}\n`.length;
    const { sink, names } = setup({ maxFileBytes: line });
    for (let seq = 0; seq < 4; seq += 1) sink.record(entry(seq, 'g'));
    await sink.flush();
    expect(new Set(names()).size).toBe(4);
  });

  it('never appends to a file from an earlier run', async () => {
    const { files, clock, sink, names } = setup();
    sink.record(entry(0, 'g'));
    await sink.flush();
    const second = new FileSink({
      files,
      clock,
      directory: DIR,
      baseName: 'trace',
      maxFileBytes: 1_000_000,
      maxFileAgeHours: 24,
      retention: { maxAgeDays: 14, maxFilesPerGateway: 10, maxGateways: 4 },
    });
    second.record(entry(1, 'g'));
    await second.flush();
    expect(names()).toHaveLength(2);
  });

  it('keeps only the newest files per gateway', async () => {
    const line = `${JSON.stringify(entry(0, 'g'))}\n`.length;
    const { clock, sink, names } = setup({
      maxFileBytes: line,
      retention: { maxAgeDays: 14, maxFilesPerGateway: 2, maxGateways: 4 },
    });
    for (let seq = 0; seq < 5; seq += 1) {
      sink.record(entry(seq, 'g'));
      clock.advanceMs(10);
    }
    await sink.flush();
    expect(names()).toHaveLength(2);
  });

  it('deletes files older than maxAgeDays but not the one in use', async () => {
    const { clock, sink, names } = setup({
      maxFileAgeHours: 1,
      retention: { maxAgeDays: 1, maxFilesPerGateway: 10, maxGateways: 4 },
    });
    sink.record(entry(0, 'g'));
    await sink.flush();
    clock.advanceMs(3 * DAY);
    sink.record(entry(1, 'g'));
    await sink.flush();
    expect(names()).toHaveLength(1);
  });

  it('drops the gateway written longest ago when there are too many', async () => {
    const { clock, sink, names } = setup({
      retention: { maxAgeDays: 14, maxFilesPerGateway: 10, maxGateways: 2 },
    });
    for (const gateway of ['a', 'b', 'c']) {
      sink.record(entry(0, gateway));
      await sink.flush();
      clock.advanceMs(10);
    }
    const keys = names().map((name) => name.split('.')[1]);
    expect(keys).toHaveLength(2);
    expect(keys).not.toContain(gatewayKey('a'));
  });

  it('does not count unassigned as a gateway', async () => {
    const { clock, sink, names } = setup({
      retention: { maxAgeDays: 14, maxFilesPerGateway: 10, maxGateways: 1 },
    });
    sink.record(entry(0));
    await sink.flush();
    clock.advanceMs(10);
    sink.record(entry(1, 'g'));
    await sink.flush();
    expect(names()).toHaveLength(2);
  });

  it('retries a failed delete at the next pruning and reports it', async () => {
    const line = `${JSON.stringify(entry(0, 'g'))}\n`.length;
    const { files, clock, sink, errors, names } = setup({
      maxFileBytes: line,
      retention: { maxAgeDays: 14, maxFilesPerGateway: 1, maxGateways: 4 },
    });
    sink.record(entry(0, 'g'));
    await sink.flush();
    const first = [...files.files.keys()][0] ?? '';
    files.undeletable.add(first);
    clock.advanceMs(10);
    sink.record(entry(1, 'g'));
    await sink.flush();
    expect(errors.length).toBeGreaterThan(0);
    expect(names()).toHaveLength(2);
    files.undeletable.clear();
    clock.advanceMs(10);
    sink.record(entry(2, 'g'));
    await sink.flush();
    expect(names()).toHaveLength(1);
  });

  it('reports a failed write and keeps going', async () => {
    const { files, sink, errors, names } = setup();
    files.failNext.add('appendText');
    sink.record(entry(0, 'g'));
    sink.record(entry(1, 'g'));
    await sink.flush();
    expect(errors).toHaveLength(1);
    expect(names().length).toBeGreaterThan(0);
  });

  it('rejects bad limits', () => {
    expect(() => setup({ maxFileBytes: 0 })).toThrow(RangeError);
    expect(() => setup({ directory: '' })).toThrow(RangeError);
  });
});
