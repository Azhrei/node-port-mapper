import { describe, expect, it } from 'vitest';
import { PortMappingErrorCode } from '../src/errors/port-mapping-error.js';
import { nodeCommandRunner } from '../src/gateway/command-runner.js';

describe('nodeCommandRunner', () => {
  it('resolves standard output', async () => {
    const out = await nodeCommandRunner.run(process.execPath, ['-e', 'process.stdout.write("hi")']);
    expect(out).toBe('hi');
  });

  it('rejects for a non zero exit and for a missing program', async () => {
    await expect(
      nodeCommandRunner.run(process.execPath, ['-e', 'process.exit(3)']),
    ).rejects.toThrow();
    await expect(nodeCommandRunner.run('no-such-program-xyz', [])).rejects.toThrow();
  });

  it('does not interpret arguments as shell syntax', async () => {
    const out = await nodeCommandRunner.run(process.execPath, [
      '-e',
      'process.stdout.write(process.argv[1])',
      '$(echo pwned); x',
    ]);
    expect(out).toBe('$(echo pwned); x');
  });

  it('rejects with ABORTED when the signal fires', async () => {
    const controller = new AbortController();
    const pending = nodeCommandRunner.run(process.execPath, ['-e', 'setTimeout(()=>{},5000)'], {
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: PortMappingErrorCode.ABORTED });
  });

  it('kills a program that runs past the timeout', async () => {
    await expect(
      nodeCommandRunner.run(process.execPath, ['-e', 'setTimeout(()=>{},5000)'], {
        timeoutMs: 100,
      }),
    ).rejects.toThrow();
  });
});
