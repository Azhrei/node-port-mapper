import { parseArgs } from 'node:util';

export type Command = 'probe' | 'scan' | 'trace' | 'report';

export interface Options {
  readonly command: Command;
  readonly json: boolean;
  readonly redact: 'none' | 'pseudonymize';
  readonly out: string | undefined;
  readonly family: 4 | 6;
  readonly interfaceName: string | undefined;
  readonly config: string | undefined;
  /** `scan` only. */
  readonly allInterfaces: boolean;
  /** `trace` only. */
  readonly yesChangeRouter: boolean;
  readonly port: number | undefined;
  readonly protocol: 'TCP' | 'UDP';
  /** `report` only. The saved report to read. */
  readonly input: string | undefined;
}

/** A mistake in the command line. The tool exits with 2. */
export class UsageError extends Error {}

export const USAGE = `Usage: diagnostics-cli <command> [options]

Commands
  probe    Probe the default gateway with each protocol and print what it says.
  scan     Probe every gateway that has a default route. --all-interfaces also
           sends a multicast search out of every interface.
  trace    Add a short lived mapping, test it, remove it, and write a report.
           Changes router state, so it needs --yes-change-router and --port.
  report   Read a saved JSON report (the file name follows) and print it.

Options
  --json                 Print JSON instead of text.
  --redact <mode>        pseudonymize (default) or none.
  --out <file>           Write the report to a file as well as printing it.
  --family <4|6>         Address family of the gateway. Default 4.
  --interface <name>     Only use default routes on this interface.
  --config <file>        A diagnostics configuration file (see the guide).
  --all-interfaces       scan only.
  --yes-change-router    trace only. Confirms that the router may be changed.
  --port <n>             trace only. The local port to map.
  --protocol <TCP|UDP>   trace only. Default TCP.
  -h, --help             Show this text.

Exit codes: 0 success, 1 a protocol failure was found, 2 usage error, 3 internal error.
`;

const COMMANDS: readonly string[] = ['probe', 'scan', 'trace', 'report'];

export function parseOptions(argv: readonly string[]): Options | 'help' {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        json: { type: 'boolean', default: false },
        redact: { type: 'string', default: 'pseudonymize' },
        out: { type: 'string' },
        family: { type: 'string', default: '4' },
        interface: { type: 'string' },
        config: { type: 'string' },
        'all-interfaces': { type: 'boolean', default: false },
        'yes-change-router': { type: 'boolean', default: false },
        port: { type: 'string' },
        protocol: { type: 'string', default: 'TCP' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  if (values.help) {
    return 'help';
  }
  const [command, input, ...extra] = positionals;
  if (command === undefined || !COMMANDS.includes(command)) {
    throw new UsageError(`expected a command: ${COMMANDS.join(', ')}`);
  }
  if (extra.length > 0 || (input !== undefined && command !== 'report')) {
    throw new UsageError('too many arguments');
  }
  if (values.redact !== 'none' && values.redact !== 'pseudonymize') {
    throw new UsageError('--redact must be none or pseudonymize');
  }
  if (values.family !== '4' && values.family !== '6') {
    throw new UsageError('--family must be 4 or 6');
  }
  if (values.protocol !== 'TCP' && values.protocol !== 'UDP') {
    throw new UsageError('--protocol must be TCP or UDP');
  }
  let port: number | undefined;
  if (values.port !== undefined) {
    port = Number(values.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new UsageError('--port must be a whole number from 1 to 65535');
    }
  }
  if (command === 'trace') {
    if (!values['yes-change-router']) {
      throw new UsageError('trace changes the router, add --yes-change-router to confirm');
    }
    if (port === undefined) {
      throw new UsageError('trace needs --port');
    }
  }
  if (command === 'report' && input === undefined) {
    throw new UsageError('report needs the file to read');
  }
  return {
    command: command as Command,
    json: values.json,
    redact: values.redact,
    out: values.out,
    family: values.family === '6' ? 6 : 4,
    interfaceName: values.interface,
    config: values.config,
    allInterfaces: values['all-interfaces'],
    yesChangeRouter: values['yes-change-router'],
    port,
    protocol: values.protocol,
    input,
  };
}
