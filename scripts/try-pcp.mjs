// Manual real-world test for the PCP client. Not part of the published package.
//
//   npm run build
//   node scripts/try-pcp.mjs <interface-address> <gateway-address> [options]
//
// Without --add it only reads: it sends an ANNOUNCE to see whether the gateway speaks PCP.
// With --add it also requests a UDP mapping, renews it, and removes it. That changes your
// router while it runs, which is why it needs the flag.

import { parseArgs } from 'node:util';
import {
  PcpClient,
  NodeNetworkTransport,
  PortMappingError,
  systemClock,
  systemRandomSource,
  systemScheduler,
} from '../dist/index.js';

const USAGE = `Usage: node scripts/try-pcp.mjs <interface-address> <gateway-address> [options]

Options:
  --add                   also add, renew, and remove a mapping (changes router state)
  --keep                  with --add, leave the mapping in place (it expires on its own)
  --internal-port <n>     UDP port on this machine to map (default 54321)
  --external-port <n>     external port to suggest (default: let the gateway choose)
  --lifetime <seconds>    requested lifetime (default 120)
  --port <n>              gateway PCP port (default 5351)
`;

function fail(message) {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(2);
}

function intOption(values, name, fallback) {
  const raw = values[name];
  if (raw === undefined) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value)) {
    fail(`--${name} must be an integer, got ${raw}`);
  }
  return value;
}

function describeError(error) {
  if (error instanceof PortMappingError) {
    const parts = [`code=${error.code}`];
    if (error.natProtocol !== undefined) {
      parts.push(`protocol=${error.natProtocol}`);
    }
    if (error.protocolCode !== undefined) {
      parts.push(`protocolCode=${String(error.protocolCode)}`);
    }
    if (error.retryAfterSeconds !== undefined) {
      parts.push(`retryAfterSeconds=${String(error.retryAfterSeconds)}`);
    }
    const cause = error.cause instanceof Error ? ` (cause: ${error.cause.message})` : '';
    return `${error.message} [${parts.join(' ')}]${cause}`;
  }
  return error instanceof Error ? error.message : String(error);
}

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: {
    add: { type: 'boolean', default: false },
    keep: { type: 'boolean', default: false },
    'internal-port': { type: 'string' },
    'external-port': { type: 'string' },
    lifetime: { type: 'string' },
    port: { type: 'string' },
  },
});

if (positionals.length !== 2) {
  fail('Expected an interface address and a gateway address.');
}
const [interfaceAddress, gatewayAddress] = positionals;
const target = { interfaceAddress, gatewayAddress };

const gatewayPort = intOption(values, 'port', 5351);
const internalPort = intOption(values, 'internal-port', 54321);
const externalPort = intOption(values, 'external-port', undefined);
const lifetimeSeconds = intOption(values, 'lifetime', 120);

const client = new PcpClient({
  transport: new NodeNetworkTransport(),
  clock: systemClock,
  scheduler: systemScheduler,
  random: systemRandomSource,
  gatewayPort,
});

let mapping;
try {
  console.log(`Probing ${gatewayAddress}:${String(gatewayPort)} from ${interfaceAddress} ...`);
  const supported = await client.probe(target);
  console.log(supported ? 'The gateway answers PCP.' : 'No PCP answer from the gateway.');
  if (!supported) {
    process.exitCode = 1;
  } else {
    if (values.add) {
      const request = {
        internalPort,
        protocol: 'UDP',
        lifetimeSeconds,
        description: 'node-port-mapper try-pcp',
        ...(externalPort === undefined ? {} : { externalPort }),
      };
      console.log(
        `Adding mapping: UDP ${String(internalPort)} for ${String(lifetimeSeconds)} s ...`,
      );
      mapping = await client.addMapping(target, request);
      console.log(
        'Granted (keep the nonce, it is needed to renew or delete):',
        JSON.stringify(mapping, null, 2),
      );

      console.log('Renewing ...');
      mapping = await client.renewMapping(mapping);
      console.log(
        `Renewed: external port ${String(mapping.externalPort)}, expires ${new Date(mapping.expiresAtMs).toISOString()}`,
      );
    }
  }
} catch (error) {
  console.error(`Failed: ${describeError(error)}`);
  process.exitCode = 1;
} finally {
  if (mapping !== undefined && !values.keep) {
    try {
      console.log('Removing the mapping ...');
      await client.removeMapping(mapping);
      console.log('Removed.');
    } catch (error) {
      console.error(
        `Could not remove the mapping (it will expire on its own): ${describeError(error)}`,
      );
      process.exitCode = 1;
    }
  } else if (mapping !== undefined) {
    console.log('Leaving the mapping in place. It expires on its own.');
  }
}
