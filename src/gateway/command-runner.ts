import { execFile } from 'node:child_process';
import { PortMappingError, PortMappingErrorCode } from '../errors/port-mapping-error.js';

export interface RunOptions {
  readonly signal?: AbortSignal;
  /** Kills the program after this many milliseconds. Defaults to 5000. */
  readonly timeoutMs?: number;
}

/** Runs a program and resolves its standard output. Rejects when it cannot run or exits non zero. */
export interface CommandRunner {
  run(command: string, args: readonly string[], options?: RunOptions): Promise<string>;
}

const DEFAULT_TIMEOUT_MS = 5000;
const MAX_OUTPUT_BYTES = 1024 * 1024;

/** `CommandRunner` over `execFile`. No shell is involved, so arguments are never interpreted. */
export const nodeCommandRunner: CommandRunner = {
  run(command, args, options = {}) {
    return new Promise<string>((resolve, reject) => {
      execFile(
        command,
        [...args],
        {
          encoding: 'utf8',
          timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          maxBuffer: MAX_OUTPUT_BYTES,
          windowsHide: true,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
        (error, stdout) => {
          if (error === null) {
            resolve(stdout);
          } else if (options.signal?.aborted === true) {
            reject(
              new PortMappingError(PortMappingErrorCode.ABORTED, 'the command was aborted', {
                cause: error,
              }),
            );
          } else {
            reject(new Error(error.message, { cause: error }));
          }
        },
      );
    });
  },
};
