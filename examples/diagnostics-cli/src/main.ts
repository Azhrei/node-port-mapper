import { readFile, writeFile } from 'node:fs/promises';
import process from 'node:process';
import {
  EchoIpReachabilityChecker,
  FileSink,
  NodeNetworkTransport,
  OsGatewayLocator,
  PortManager,
  PortMappingError,
  StaticGatewayLocator,
  buildReport,
  diagnose,
  formatReport,
  loadDiagnosticsConfig,
  createDiagnostics,
  nodeFileApi,
  nodeTcpListenerFactory,
  redactReport,
  systemClock,
  systemRandomSource,
  systemScheduler,
  type DiagnosticReport,
  type DiagnosticsConfig,
  type GatewayDiagnosis,
  type RedactionMode,
} from '@azhrei/node-port-mapper';
import { USAGE, UsageError, parseOptions, type Options } from './args.js';

/** Raised when the run found a protocol failure, which is a finding and not a crash. */
const EXIT_FINDING = 1;
const EXIT_USAGE = 2;
const EXIT_INTERNAL = 3;

async function readConfig(path: string | undefined): Promise<DiagnosticsConfig> {
  if (path === undefined) {
    return loadDiagnosticsConfig({ readText: () => Promise.resolve(undefined) }, 'none');
  }
  return loadDiagnosticsConfig(nodeFileApi, path);
}

async function emit(options: Options, report: DiagnosticReport): Promise<void> {
  const text = options.json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report);
  process.stdout.write(text);
  if (options.out !== undefined) {
    await writeFile(options.out, text, { encoding: 'utf8', mode: 0o600 });
  }
}

function anyFailure(gateways: readonly GatewayDiagnosis[]): boolean {
  return (
    gateways.length === 0 || gateways.some((gateway) => !gateway.protocols.some((p) => p.answered))
  );
}

function locatorFor(options: Options): OsGatewayLocator {
  return new OsGatewayLocator({
    family: options.family,
    ...(options.interfaceName === undefined ? {} : { interfaceName: options.interfaceName }),
  });
}

/** Everything the commands share: the config, the collector, and the traced transport. */
async function prepare(options: Options) {
  const config = await readConfig(options.config);
  const sink = config.fileSink.enabled
    ? new FileSink({
        files: nodeFileApi,
        clock: systemClock,
        directory: config.fileSink.directory,
        baseName: config.fileSink.baseName,
        maxFileBytes: config.fileSink.maxFileBytes,
        maxFileAgeHours: config.fileSink.maxFileAgeHours,
        retention: config.fileSink.retention,
        onError: (error) => {
          process.stderr.write(`file sink: ${error.message}\n`);
        },
      })
    : undefined;
  const real = new NodeNetworkTransport();
  const { collector, transport } = createDiagnostics({
    transport: real,
    clock: systemClock,
    config,
    ...(sink === undefined ? {} : { sinks: [sink] }),
  });
  // An explicit --redact on the command line wins over the configuration file.
  const redaction: RedactionMode = options.redact === 'none' ? 'none' : config.redaction;
  return { config, collector, transport, real, sink, redaction };
}

async function runProbeOrScan(options: Options): Promise<number> {
  const { collector, real, sink, redaction } = await prepare(options);
  const locator = locatorFor(options);
  const single =
    options.command === 'probe' ? new StaticGatewayLocator(await locator.locate()) : locator;
  const result = await diagnose({
    transport: real,
    clock: systemClock,
    scheduler: systemScheduler,
    random: systemRandomSource,
    locator: single,
    collector,
    interfaces: options.allInterfaces ? 'all' : 'default',
  });
  await sink?.flush();
  await emit(
    options,
    buildReport({ collector, clock: systemClock, gateways: result.gateways, redaction }),
  );
  return anyFailure(result.gateways) ? EXIT_FINDING : 0;
}

async function runTrace(options: Options): Promise<number> {
  const { config, collector, transport, real, sink, redaction } = await prepare(options);
  const port = options.port ?? 0;
  const locator = locatorFor(options);
  const target = await locator.locate();
  const found = await diagnose({
    transport: real,
    clock: systemClock,
    scheduler: systemScheduler,
    random: systemRandomSource,
    locator: new StaticGatewayLocator(target),
    collector,
  });

  const manager = new PortManager({
    transport,
    clock: systemClock,
    scheduler: systemScheduler,
    random: systemRandomSource,
    locator: new StaticGatewayLocator(target),
    diagnostics: collector,
  });
  let failed = anyFailure(found.gateways);
  try {
    await manager.start();
    const mapping = await manager.addMapping({
      internalPort: port,
      protocol: options.protocol,
      lifetimeSeconds: 120,
      description: 'node-port-mapper trace',
    });
    process.stderr.write(
      `mapped ${options.protocol} ${String(mapping.internalPort)} to external port ${String(mapping.externalPort)}\n`,
    );
    if (config.reachability.enabled) {
      const service = config.reachability.services[config.reachability.service];
      if (service !== undefined) {
        const checker = new EchoIpReachabilityChecker({
          transport: real,
          listeners: nodeTcpListenerFactory,
          clock: systemClock,
          scheduler: systemScheduler,
          service: config.reachability.service,
          url: service.url,
          minIntervalSeconds: service.minIntervalSeconds,
        });
        // The listener opens on the internal port, so the mapping must not be using it already.
        const result = await checker.check({
          target,
          externalPort: mapping.externalPort,
          internalPort: mapping.internalPort,
          protocol: options.protocol,
        });
        collector.setReachability(target.gatewayAddress, result);
      }
    }
  } catch (error) {
    failed = true;
    collector.note(
      'trace',
      `the trace failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.stderr.write(
      `trace failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  } finally {
    await manager.stop().catch((error: unknown) => {
      collector.note('trace', `removing the mapping failed: ${String(error)}`);
    });
  }
  await sink?.flush();
  await emit(
    options,
    buildReport({ collector, clock: systemClock, gateways: found.gateways, redaction }),
  );
  return failed ? EXIT_FINDING : 0;
}

async function runReport(options: Options): Promise<number> {
  const text = await readFile(options.input ?? '', 'utf8');
  const saved = JSON.parse(text) as DiagnosticReport;
  if (saved.version !== 1) {
    throw new UsageError('this is not a version 1 diagnostic report');
  }
  const report = options.redact === 'none' ? saved : redactReport(saved);
  await emit(options, report);
  return 0;
}

async function main(argv: readonly string[]): Promise<number> {
  const options = parseOptions(argv);
  if (options === 'help') {
    process.stdout.write(USAGE);
    return 0;
  }
  switch (options.command) {
    case 'probe':
    case 'scan':
      return runProbeOrScan(options);
    case 'trace':
      return runTrace(options);
    case 'report':
      return runReport(options);
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  if (error instanceof UsageError) {
    process.stderr.write(`${error.message}\n\n${USAGE}`);
    process.exitCode = EXIT_USAGE;
  } else if (error instanceof PortMappingError) {
    process.stderr.write(`${error.code}: ${error.message}\n`);
    process.exitCode = EXIT_FINDING;
  } else {
    process.stderr.write(
      `internal error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    process.exitCode = EXIT_INTERNAL;
  }
}
