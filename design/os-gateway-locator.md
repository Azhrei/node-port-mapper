# Operating system gateway locator

Status: **Built.** The owner asked for it directly (together with the IPv6 pinhole client), so the decisions below were implemented as recommended and stay open for change. Parsers were written from documented output formats and sample captures in the tests. They have not been run against a real macOS or Windows machine by the author, see the verification section.

`PortManager` needs a `GatewayTarget`: the local interface address and the gateway address. Node has no API for the default route, so this feature reads it from the operating system. It implements the existing `GatewayLocator` interface, so `PortManager` does not change.

## Goals

- `OsGatewayLocator.locate()` returns the target for the default route on Linux, macOS, and Windows, for IPv4 or IPv6.
- All access to the operating system goes through injected seams, so every parser and every failure path is tested with canned text and no real OS.
- Parsing is pure functions, one per source, easy to test with captured output.
- A failure says what was missing, using a new error code.

## Non-goals

- Watching for route changes. `locate()` reads the table once per call. An application that roams calls it again and restarts the manager.
- Policy routes, VPN split routes, or per destination routes. Only the default route (destination zero, prefix length zero) is read.
- Choosing between several uplinks beyond the lowest metric. An application that wants a specific interface passes the `interfaceName` option or uses `StaticGatewayLocator`.
- Android, the BSDs other than macOS, and Windows before 10. Other platforms get a clear `GATEWAY_NOT_FOUND` error.

## Concepts

- **Default route:** the route with destination all zeros and prefix length zero that has a gateway. The one with the lowest metric wins, ties go to the first listed.
- **Candidate:** a default route reduced to `{interfaceName, interfaceIndex, interfaceAddress, gatewayAddress, metric}` with whichever fields the source provides.
- **Source:** where a platform reads its routes. Linux reads `/proc/net/route` and `/proc/net/ipv6_route` through `FileApi`. macOS runs `netstat -rn -f inet` or `inet6`. Windows runs `route print -4` or `-6`.
- **Interface table:** the result of `os.networkInterfaces()`, injected as a function so tests supply their own.

## Component diagram

```mermaid
classDiagram
    class GatewayLocator {
        <<interface>>
        locate(options) GatewayTarget
    }
    class OsGatewayLocator {
        locate(options) GatewayTarget
    }
    class CommandRunner {
        <<interface>>
        run(command, args, options) string
    }
    class FileApi {
        <<interface>>
        readText(path)
    }
    class InterfaceTable {
        <<interface>>
        read() InterfaceInfo list
    }
    class RouteParsers {
        parseLinuxRoutes(text)
        parseLinuxIPv6Routes(text)
        parseMacosRoutes(text, family)
        parseWindowsRoutes(text, family)
    }
    class InterfaceAddressPicker {
        pickAddress(candidate, interfaces, family)
    }
    GatewayLocator <|.. OsGatewayLocator
    OsGatewayLocator --> CommandRunner : injected
    OsGatewayLocator --> FileApi : injected
    OsGatewayLocator --> InterfaceTable : injected
    OsGatewayLocator ..> RouteParsers : uses
    OsGatewayLocator ..> InterfaceAddressPicker : uses
```

## Seams

```ts
/** Runs a program and resolves its standard output. Rejects when it cannot run or exits non zero. */
export interface CommandRunner {
  run(
    command: string,
    args: readonly string[],
    options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<string>;
}

/** One address of one interface, in the shape of `os.networkInterfaces()`. */
export interface InterfaceAddress {
  readonly address: string;
  readonly family: 'IPv4' | 'IPv6';
  readonly internal: boolean;
  readonly netmask?: string;
  /** Interface index for link local IPv6 addresses. */
  readonly scopeid?: number;
}

export type InterfaceTable = () => Readonly<
  Record<string, readonly InterfaceAddress[] | undefined>
>;
```

`nodeCommandRunner` uses `execFile` (no shell, so no quoting problems) with a 5 second default timeout and a 1 MiB output cap. `nodeInterfaceTable` wraps `os.networkInterfaces()`. The locator also takes `platform` (default `process.platform`) so tests choose the platform.

## Options

```ts
export interface OsGatewayLocatorOptions {
  readonly platform?: NodeJS.Platform;
  readonly runner?: CommandRunner;
  readonly files?: FileApi;
  readonly interfaces?: InterfaceTable;
  /** 4 or 6. Defaults to 4. */
  readonly family?: 4 | 6;
  /** Only consider default routes on this interface. */
  readonly interfaceName?: string;
  /** Byte order of `/proc/net/route` addresses. Defaults to `os.endianness()`. */
  readonly endianness?: 'LE' | 'BE';
}
```

## Reading the default route

### Linux

`/proc/net/route` is a table with a header line. Columns are tab separated: `Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT`. Addresses are 32 bit hex in host byte order, so `0100A8C0` is `192.168.0.1` on a little endian host. The parser takes an `endianness` argument, and the locator passes its `endianness` option, which defaults to `os.endianness()`. A default route has destination `00000000`, mask `00000000`, and flags with `RTF_UP` (0x1) and `RTF_GATEWAY` (0x2) set.

`/proc/net/ipv6_route` has no header. Fields are space separated: destination (32 hex digits), destination prefix length (2 hex), source, source prefix length, next hop (32 hex digits, network order), metric (hex), reference count, use count, flags (hex), interface name. A default route has an all zero destination, prefix length `00`, and `RTF_UP` and `RTF_GATEWAY` set. Next hops are almost always link local (`fe80::`), which the locator returns with the interface name as the zone, `fe80::1%eth0`.

### macOS

`netstat -rn -f inet` prints lines such as `default  192.168.1.1  UGScg  en0`. The parser takes lines whose destination is `default`, whose gateway parses as an address of the right family (this skips `link#4` gateways), and whose flags include `U` and `G` and not `I` (interface scoped duplicates). For `inet6` the gateway looks like `fe80::1%en0`. The zone is kept. Netstat does not show metrics, so macOS candidates keep listing order.

### Windows

`route print -4` and `-6` print localized headings but numeric rows, so the parser ignores everything that does not look like a row. IPv4 rows are `0.0.0.0  0.0.0.0  192.168.1.1  192.168.1.50  25`: destination, mask, gateway, interface address, metric. The interface address is read straight from the row. A gateway of `On-link` is skipped. IPv6 rows are `12  281 ::/0  fe80::1`: interface index, metric, destination, gateway. The interface index is matched against the `scopeid` of the link local addresses in the interface table to find the interface name.

## Choosing the interface address

1. IPv4: take the interface's non loopback IPv4 addresses. If several, prefer the one whose subnet (from `netmask`) contains the gateway. Otherwise the first.
2. IPv6: take the interface's global unicast addresses (`2000::/3`). Unique local (`fc00::/7`) and link local addresses are not used because a pinhole needs a routable address, and PCP and UPnP IPv6 are not supported with them. The first is used. Node does not say which address is a temporary privacy address, so the author recommends that the application pass `interfaceName` or a `StaticGatewayLocator` when it must pick a stable one. This is recorded as a known limit.
3. On Windows IPv4 the row's own interface address is used and the table is not consulted.

If a candidate interface has no usable address the next candidate is tried. When none qualifies, `locate()` rejects.

## Errors

A new code, `GATEWAY_NOT_FOUND`, means the operating system gave no default route or no usable address on its interface. It also covers an unsupported platform and a command that could not run (the cause is attached). An aborted signal gives `ABORTED`. No other code is used.

## Sequence

```mermaid
sequenceDiagram
    participant App as PortManager
    participant Loc as OsGatewayLocator
    participant Src as FileApi or CommandRunner
    participant Ifs as InterfaceTable
    App->>Loc: locate()
    Loc->>Src: read the routing table
    Src-->>Loc: text
    Loc->>Loc: parse and sort candidates by metric
    Loc->>Ifs: read()
    Ifs-->>Loc: interfaces
    Loc->>Loc: first candidate with a usable address
    Loc-->>App: GatewayTarget
```

## Files

```
src/gateway/
  command-runner.ts        CommandRunner, nodeCommandRunner
  interface-table.ts       InterfaceAddress, InterfaceTable, nodeInterfaceTable, pickInterfaceAddress
  route-parsers.ts         RouteCandidate, parseLinuxRoutes, parseLinuxIPv6Routes, parseMacosRoutes, parseWindowsRoutes
  os-gateway-locator.ts    OsGatewayLocator
test/
  route-parsers.test.ts, interface-table.test.ts, os-gateway-locator.test.ts, command-runner.test.ts
scripts/try-gateway-locator.mjs   prints what the locator finds on this machine
```

## Decisions

1. **Read `/proc` on Linux instead of running `ip route`.** No process, no dependence on iproute2 being installed, no localization. Recommended.
2. **Run `netstat` on macOS and `route print` on Windows,** both present on a default install. Recommended.
3. **Pure parsers, tested with captured text.** Recommended.
4. **New error code `GATEWAY_NOT_FOUND`** rather than reusing `NETWORK_ERROR`, so an application can tell "no network" from "no router". Recommended.
5. **IPv6 gateway keeps its zone** (`fe80::1%eth0`) because a link local address means nothing without it. Consumers that build URLs must handle the zone (see the pinhole design). Recommended.
6. **Default family 4,** because the three existing protocol clients are IPv4. Recommended.

## Verification status

- Parsers are covered by tests built from real output formats documented by the operating systems and from sample captures. The Linux IPv4 path was also run against the real `/proc/net/route` of the build machine through `scripts/try-gateway-locator.mjs`.
- macOS and Windows output has not been run on real machines by the author. The owner is asked to run `node scripts/try-gateway-locator.mjs` on each and report mismatches. Output differences are the most likely source of bugs here.
