// Manual real-world test for the operating system gateway locator. Not part of the published
// package. It only reads: it prints the default route this machine reports.
//
//   npm run build
//   node scripts/try-gateway-locator.mjs [--family 4|6] [--interface <name>]

import { parseArgs } from 'node:util';
import { OsGatewayLocator, PortMappingError } from '../dist/index.js';

const { values } = parseArgs({
  options: {
    family: { type: 'string', default: '4' },
    interface: { type: 'string' },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (values.help || (values.family !== '4' && values.family !== '6')) {
  console.log('Usage: node scripts/try-gateway-locator.mjs [--family 4|6] [--interface <name>]');
  process.exit(values.help ? 0 : 2);
}

const locator = new OsGatewayLocator({
  family: Number(values.family),
  ...(values.interface === undefined ? {} : { interfaceName: values.interface }),
});

try {
  const target = await locator.locate();
  console.log(`platform:          ${process.platform}`);
  console.log(`interface address: ${target.interfaceAddress}`);
  console.log(`gateway address:   ${target.gatewayAddress}`);
} catch (error) {
  if (error instanceof PortMappingError) {
    console.error(`${error.code}: ${error.message}`);
    process.exit(1);
  }
  throw error;
}
