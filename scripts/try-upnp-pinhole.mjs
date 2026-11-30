// Manual real-world test for the UPnP IPv6 pinhole client. Not part of the published package.
//
//   npm run build
//   node scripts/try-upnp-pinhole.mjs [<interface-address> <gateway-address>] [options]
//
// Without addresses it asks the operating system for the IPv6 default route. Without --add it
// only reads: it discovers the gateway and prints the firewall status. With --add it also
// opens a TCP pinhole to this host, checks it, renews it, and deletes it. That changes your
// router while it runs, which is why it needs the flag.

import { parseArgs } from 'node:util';
import {
  NodeNetworkTransport,
  OsGatewayLocator,
  PortMappingError,
  UpnpPinholeClient,
  systemClock,
  systemScheduler,
} from '../dist/index.js';

const USAGE = `Usage: node scripts/try-upnp-pinhole.mjs [<interface-address> <gateway-address>] [options]

Options:
  --add                   also add, check, renew, and remove a pinhole (changes router state)
  --keep                  with --add, leave the pinhole in place (it expires on its own)
  --internal-port <n>     TCP port on this machine to open (default 54321)
  --lifetime <seconds>    pinhole lifetime, 1 to 86400 (default 3600)
  -h, --help              show this text`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    add: { type: 'boolean', default: false },
    keep: { type: 'boolean', default: false },
    'internal-port': { type: 'string', default: '54321' },
    lifetime: { type: 'string', default: '3600' },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (values.help || (positionals.length !== 0 && positionals.length !== 2)) {
  console.log(USAGE);
  process.exit(values.help ? 0 : 2);
}

try {
  const target =
    positionals.length === 2
      ? { interfaceAddress: positionals[0], gatewayAddress: positionals[1] }
      : await new OsGatewayLocator({ family: 6 }).locate();
  console.log(`interface ${target.interfaceAddress}, gateway ${target.gatewayAddress}`);

  const client = new UpnpPinholeClient({
    transport: new NodeNetworkTransport(),
    clock: systemClock,
    scheduler: systemScheduler,
  });

  const supported = await client.probe(target);
  console.log(`pinholes usable: ${String(supported)}`);
  if (!supported) {
    console.log(JSON.stringify(await client.getFirewallStatus(target).catch((e) => String(e))));
    process.exit(1);
  }
  console.log('firewall status:', await client.getFirewallStatus(target));

  if (values.add) {
    let mapping = await client.addMapping(target, {
      internalPort: Number(values['internal-port']),
      protocol: 'TCP',
      lifetimeSeconds: Number(values.lifetime),
      description: 'node-port-mapper try script',
    });
    console.log('added:', mapping);
    console.log('working (no traffic yet is normal):', await client.checkPinholeWorking(mapping));
    mapping = await client.renewMapping(mapping);
    console.log('renewed, expires at', new Date(mapping.expiresAtMs).toISOString());
    if (values.keep) {
      console.log('left in place');
    } else {
      await client.removeMapping(mapping);
      console.log('removed');
    }
  }
} catch (error) {
  if (error instanceof PortMappingError) {
    console.error(`${error.code}: ${error.message}`);
    process.exit(1);
  }
  throw error;
}
