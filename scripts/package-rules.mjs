// Rules that decide whether the packed tarball is acceptable.
// They live apart from verify-package.mjs so unit tests can check them directly.

/** Files allowed at the root of the published tarball. */
export const ALLOWED_ROOT_FILES = ['package.json', 'README.md', 'LICENSE'];

/** Files the tarball must contain. */
export const REQUIRED_FILES = [...ALLOWED_ROOT_FILES, 'dist/index.js', 'dist/index.d.ts'];

/**
 * Runtime exports the package must provide. Types are erased at runtime and are not listed.
 * Add a name here when a feature adds a public runtime export.
 */
export const REQUIRED_EXPORTS = [
  'InMemoryMementoStore',
  'JsonFileMementoStore',
  'NatPmpClient',
  'NodeNetworkTransport',
  'OsGatewayLocator',
  'DiagnosticsCollector',
  'EchoIpReachabilityChecker',
  'createDiagnostics',
  'diagnose',
  'FileSink',
  'loadDiagnosticsConfig',
  'parseDiagnosticsConfig',
  'buildReport',
  'redactReport',
  'renderBytes',
  'formatReport',
  'PcpClient',
  'Redactor',
  'TracingTransport',
  'PortManager',
  'PortMappingError',
  'PortMappingErrorCode',
  'StaticGatewayLocator',
  'createDefaultClients',
  'createMappingId',
  'detectGatewayReset',
  'detectPcpServerReset',
  'epochObservationOf',
  'nodeCommandRunner',
  'nodeFileApi',
  'nodeInterfaceTable',
  'parseMemento',
  'systemClock',
  'systemRandomSource',
  'systemScheduler',
  'UpnpClient',
  'UpnpFamilyClient',
  'UpnpPinholeClient',
  'validateMappingRequest',
];

/** Paths in the tarball that should not be there. */
export function findUnexpectedFiles(paths) {
  return paths.filter((path) => {
    if (ALLOWED_ROOT_FILES.includes(path)) {
      return false;
    }
    return !(path.startsWith('dist/') && (path.endsWith('.js') || path.endsWith('.d.ts')));
  });
}

/** Required paths that are absent from the tarball. */
export function findMissingFiles(paths) {
  return REQUIRED_FILES.filter((file) => !paths.includes(file));
}

/** Required runtime exports that the imported package does not have. */
export function findMissingExports(names) {
  return REQUIRED_EXPORTS.filter((name) => !names.includes(name));
}
