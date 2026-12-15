# Diagnostics for broken gateways

Status: **Design for review. Nothing is built.**

Some routers implement PCP, NAT-PMP, or UPnP badly. Today a failure reaches the application as a `PortMappingError` with a code and a message, and the evidence needed to understand it (the bytes on the wire, the device that answered, what happened earlier in the session) is gone. This feature adds a way to capture that evidence cheaply, turn it into a report a user can share, and scan the gateways of a multihomed host. A command line tool built on the library is described at the end, but it is **not part of the published package**.

## Goals

- Capture every protocol exchange at one point, with no change to the protocol clients' logic.
- Keep the capture always on, in memory, bounded, so the evidence of an intermittent or stateful failure exists when the failure happens.
- Identify the device that answered (manufacturer, model, firmware where the protocol reveals it).
- Produce a report as JSON and as readable text, with redaction so a user can share it.
- Let the application, or a tool, learn about every candidate gateway of a host, not only the first.
- Keep the library free of command line, file, and console code. Output goes through injected seams.

## Non-goals

- Packet capture. The library sees only what its own sockets send and receive. Packets dropped by the host firewall or by Wi-Fi multicast filtering are invisible, and the report says so.
- Proving that a mapping forwards traffic. That needs a host outside the network (see "What a report cannot show").
- Automatic fixes or per-router workarounds. Diagnostics tell us what to fix, a later feature fixes it.
- Sending reports anywhere. The library never uploads anything.
- A command line tool inside `@azhrei/node-port-mapper`. Decided by the owner, see the last section.

## Concepts

- **Trace entry:** one recorded event with a sequence number, a wall clock time, a kind, and data.
- **Sink:** where entries go. `DiagnosticSink` is a one method interface. The ring buffer is the default sink.
- **Ring buffer:** a bounded in-memory sink that drops its oldest entries first, with a small set of **pinned** entries that are never dropped.
- **Wire entry:** raw bytes or an HTTP message as the transport saw it.
- **Note:** an entry written by library code to say why it did something, such as why it rejected a response or fell back to another protocol.
- **Device identity:** who answered, as far as the protocol says.
- **Report:** a snapshot of the buffer, the identities, the network context, and the library version, after redaction.

## Capture design

### One choke point

Every byte already passes through the `NetworkTransport` seam. A decorator, `TracingTransport`, wraps any transport and records what crosses it. The protocol clients are not touched for wire capture, and the decorator works the same over the real transport and the fake one in tests.

```mermaid
classDiagram
    class NetworkTransport {
        <<interface>>
        openUdpSocket(options)
        httpRequest(request)
    }
    class TracingTransport {
        openUdpSocket(options)
        httpRequest(request)
    }
    class DiagnosticSink {
        <<interface>>
        record(entry)
    }
    class RingBufferSink {
        record(entry)
        pin(entry)
        snapshot() TraceEntry list
    }
    class FileSink {
        record(entry)
    }
    class DiagnosticsCollector {
        sink
        note(source, message, data)
        setIdentity(identity)
        report(options) DiagnosticReport
    }
    NetworkTransport <|.. TracingTransport
    TracingTransport --> NetworkTransport : wraps
    TracingTransport --> DiagnosticSink : records to
    DiagnosticSink <|.. RingBufferSink
    DiagnosticSink <|.. FileSink
    DiagnosticsCollector --> RingBufferSink : owns
    DiagnosticsCollector ..> DiagnosticSink : fans out
```

`TracingTransport` takes the sink and a `Clock`. Sockets it returns are wrapped so `send` and every received message are recorded, and the socket is recorded when it opens and closes. HTTP requests record the request and the response, or the failure.

### Entries

```ts
export type TraceEntry =
  | { seq; atMs; kind: 'udp-open'; localAddress? }
  | { seq; atMs; kind: 'udp-send'; address; port; bytesHex; truncated }
  | { seq; atMs; kind: 'udp-receive'; address; port; bytesHex; truncated }
  | { seq; atMs; kind: 'udp-close' }
  | { seq; atMs; kind: 'http-request'; method; url; zoneId?; headers; body?; truncated }
  | { seq; atMs; kind: 'http-response'; status; headers; body; truncated; elapsedMs }
  | { seq; atMs; kind: 'http-error'; code; message; elapsedMs }
  | { seq; atMs; kind: 'note'; source; message; data? };
```

`seq` is a counter and gives the true order, because the `Clock` seam offers wall time only and wall time can step. `atMs` comes from the injected clock, so tests are exact. Bodies and datagrams longer than 16 KiB are cut and marked `truncated`.

### Notes: the decisions, not just the bytes

Wire capture alone cannot say why a client rejected a reply. Protocol clients and `PortManager` gain an optional `diagnostics?: DiagnosticsCollector` in their options. Where code makes a decision a person would ask about, it calls `note`:

- a response ignored (wrong source, wrong nonce, wrong opcode) and which check failed;
- a URL refused by the safety rules (`isSafeUrl`), with the URL and the gateway it was compared with;
- a fallback from one protocol to the next, and the error that caused it;
- a renewal schedule decision, a hold-down from `retryAfterSeconds`, a gateway reset detection;
- a lease granted shorter than requested, or a port other than the one suggested.

This is the only change inside existing classes. It is a handful of one line calls, behind an optional option, so behaviour does not change when it is absent.

### The ring buffer

| Setting        | Default | Meaning                                                    |
| -------------- | ------- | ---------------------------------------------------------- |
| `maxEntries`   | 512     | Oldest entries are dropped beyond this.                    |
| `maxBytes`     | 1 MiB   | Approximate size of the entries, oldest dropped beyond it. |
| `maxBodyBytes` | 16 KiB  | Longer bodies and datagrams are cut.                       |

Pinned entries are kept outside the limit: the first exchange with each gateway, its device description, and the identity record. They happen once at the start of a session and are exactly what would otherwise be evicted by a long run of renewals. The pinned set is capped at 64 entries.

The buffer is the default because it is cheap: a few hundred small datagrams and a couple of XML documents. Nothing is written to disk unless the application adds a `FileSink`. `FileSink` takes the injected `FileApi`, appends JSON lines, and exists for the case where a user is asked to "run it again with verbose logging on" because the buffer is not enough.

### Why always on

A retry only helps when the failure repeats. Many do not: a renewal that fails twelve hours in, an epoch reset after a router reboot, a response that is only malformed when the router is busy. The cause also often sits in an earlier exchange that succeeded (the add that the router recorded wrongly), which a retry of the failing step would not contain. A bounded buffer costs almost nothing and makes the evidence exist. The opt-in file sink covers the cases where it is not enough.

## Device identity

| Protocol | What identifies the device                                                                                                                                                   |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| UPnP     | `SERVER` header of the search reply, and from the device description: `manufacturer`, `modelName`, `modelNumber`, `modelDescription`, `friendlyName`, `UDN`, `serialNumber`. |
| PCP      | Nothing in the protocol. The report records the gateway address and, when the operating system exposes it, the MAC vendor prefix.                                            |
| NAT-PMP  | Nothing in the protocol. Same as PCP.                                                                                                                                        |

Per the owner's decision, **device identity is included in reports by default**. Model and firmware information is the point of the report. UPnP has no standard firmware field. Firmware usually appears in `modelNumber`, in `friendlyName`, or in the `SERVER` header, so the report records those fields as given and does not try to guess which holds the version. `serialNumber`, `UDN`, and MAC addresses can identify one household, so they are pseudonymized like addresses (see Redaction) unless the user asks to keep them. This is the one place the owner may want a different rule, see decision 6.

The identity is read from the description document the UPnP client already fetches, using the existing `xml.ts` parser. `UpnpGatewayAccess` hands it to the collector when it caches an endpoint.

## Redaction

A report contains internal and external addresses, device identifiers, and possibly mapping descriptions the application chose. Redaction levels:

- `none`: everything as captured. For the owner and for local debugging.
- `pseudonymize` (default for `report()`): each distinct address, MAC, UDN, serial, and mapping description is replaced by a stable placeholder in the same report, so the same address is always the same placeholder, and the _kind_ of address survives. A private address becomes `private-1`, a CGNAT address `cgnat-1`, a global address `global-1`, a link local address `link-local-1`. That keeps the facts a maintainer needs (is the external address private, does the gateway sit in the same /64) without the identifiers.

Where the replacement is applied:

- Decoded fields and text bodies (HTTP headers, XML, notes): plain string replacement, whole word, after parsing out the addresses.
- Raw hex of PCP and NAT-PMP datagrams: the codecs know where the address fields are, so those byte ranges are overwritten with a placeholder address of the same family. If a datagram cannot be parsed, its raw hex is **omitted** and only the length is kept, because hex we cannot redact might leak an address.

This is the riskiest part of the design: a redactor that misses something gives a false sense of safety. Mitigations: the default is the strict level, `report()` returns a `redaction` summary listing what was replaced, and tests plant known addresses in every kind of entry and assert none survive.

## The report

```ts
export interface DiagnosticReport {
  readonly version: 1;
  readonly createdAtMs: number;
  readonly library: { name: string; version: string };
  readonly runtime: { node: string; platform: string };
  readonly redaction: 'none' | 'pseudonymize';
  readonly target?: GatewayTarget;
  readonly gateways: readonly GatewayDiagnosis[];
  readonly entries: readonly TraceEntry[];
  readonly dropped: number; // entries the ring buffer evicted
  readonly limits: readonly string[]; // what this report cannot show
}

export interface GatewayDiagnosis {
  readonly gatewayAddress: string;
  readonly interfaceName?: string;
  readonly interfaceAddress: string;
  readonly metric?: number;
  readonly protocols: readonly { natProtocol; probe: 'yes' | 'no' | 'error'; error?; elapsedMs }[];
  readonly identity?: DeviceIdentity;
  readonly externalAddress?: string;
  readonly externalAddressKind?:
    'global' | 'private' | 'cgnat' | 'link-local' | 'loopback' | 'other';
  readonly hints: readonly string[]; // for example: external address is private, double NAT suspected
}
```

`limits` always lists what the report cannot show, so a reader does not mistake silence for health: host firewall drops, multicast filtering, whether data actually flows through a mapping, and entries evicted from the buffer.

A text form, `formatReport(report)`, gives the same information for people. It is a pure function. JSON is what a maintainer works from.

## Delivery

- `PortManager.getDiagnostics(options?)` returns the report.
- A new `diagnostic-report` event fires on `error`, `mapping-lost`, and `gateway-reset` when a collector is configured, with the report attached at the default redaction level. It does not ride on `Error` objects, which applications log and forward.
- `createDiagnostics(options)` builds a collector with a ring buffer and returns the collector and a ready wrapped transport. An application passes the wrapped transport to `PortManager` and the collector to its options.

## Multihomed hosts

Today `GatewayLocator.locate()` returns the best default route by metric. That stays the default, because it is what the operating system itself uses for outgoing traffic.

- `GatewayLocator` gains an optional `locateAll?(options?): Promise<readonly GatewayTarget[]>`. `OsGatewayLocator` implements it by returning every default route that has a usable interface address, lowest metric first. `StaticGatewayLocator` returns its one target.
- `diagnose({ locator, clients, transport, clock, scheduler, random, ... })` is a library function. It calls `locateAll`, probes each candidate with each protocol client in parallel per candidate, asks each responding gateway for its external address, classifies it, and returns a `DiagnosticReport` with one `GatewayDiagnosis` per candidate. It sends nothing except probes and the external address query, and it creates no mappings.
- Interfaces **without** a default route are not scanned by default. An isolated second LAN can host a UPnP gateway found by multicast search, but sending discovery packets to every interface (VPNs, virtual machine bridges) is surprising behaviour. `diagnose` accepts `interfaces: 'default-routes' | 'all'` and the tool exposes it as an explicit option. With `all` the scan sends the multicast search from each interface that has an address and reports any UPnP device that answers.
- A gateway that answers a protocol is not proof of external routing. In a double NAT the inner router answers and the outer one does not. The classification of the external address (private or CGNAT means a second NAT) produces the hint. Whether the outside world can connect needs the reachability test below.

### What a report cannot show

A mapping the router accepted but does not forward is the most common complaint, and a log cannot show it. Only a connection attempt from outside can. The library will not run an outside service. The report's `limits` says "forwarding was not verified", and a later feature (or the tool) may accept the address of a connect-back service the user trusts. This is listed under open questions.

## The command line tool (outside the package)

Decided by the owner: **the CLI is not part of `@azhrei/node-port-mapper`.** It may later be offered as an example of using the library. This design therefore describes it as a separate consumer and adds nothing to the published package for it:

- The package `files` list, `bin`, and `REQUIRED_EXPORTS` are untouched by the tool. `scripts/verify-package.mjs` already fails if a bin or tool file sneaks into the tarball.
- The tool uses only public exports, so it doubles as a check that the public API is enough. Anything the tool needs that is not exported is a gap in the library, to be fixed in the library.
- Everything that matters is in the library (`diagnose`, `createDiagnostics`, `formatReport`, `locateAll`). The tool is argument parsing, file writing, and printing.

Proposed commands, for when the tool is built:

| Command  | Does                                                                                                                                       |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `probe`  | Probe the default gateway with each protocol, print the result and device identity.                                                        |
| `scan`   | Like `probe` for every candidate gateway. `--all-interfaces` adds the multicast search per interface.                                      |
| `trace`  | Add, renew, and remove a short lived mapping with full tracing, then write the report. Changes router state, so it needs an explicit flag. |
| `report` | Read a saved JSON report and print or re-redact it.                                                                                        |

Options common to all: `--json`, `--redact none|pseudonymize`, `--out <file>`, `--family 4|6`, `--interface <name>`. Exit codes: 0 success, 1 a protocol failure was found and reported, 2 usage error, 3 internal error.

A `map --hold` mode (a foreground process that keeps mappings renewed, prints events as JSON lines, and removes everything when stdin closes) was discussed and is **deferred**. It would solve the "parent died" problem without a daemon, but it is a product decision, not a diagnostics one, and should wait until someone needs it.

**Where the tool lives is open** (decision 7): a separate repository, or an `examples/` directory in this repository. The second needs the directory structure rules in `CLAUDE.md` updated, so nothing is created until the owner decides.

## Files

```
src/diagnostics/
  trace-entry.ts          TraceEntry, DiagnosticSink
  ring-buffer-sink.ts     RingBufferSink
  file-sink.ts            FileSink (uses FileApi)
  tracing-transport.ts    TracingTransport
  collector.ts            DiagnosticsCollector, createDiagnostics
  identity.ts             DeviceIdentity, identityFromDescription
  redaction.ts            Redactor, classifyAddress
  report.ts               DiagnosticReport, buildReport, formatReport
  diagnose.ts             diagnose (multi gateway scan)
src/manager/gateway-locator.ts   optional locateAll
src/gateway/os-gateway-locator.ts  locateAll
test/
  ring-buffer-sink.test.ts, tracing-transport.test.ts, redaction.test.ts,
  identity.test.ts, report.test.ts, diagnose.test.ts, file-sink.test.ts
```

## Testing

- **Ring buffer:** drops oldest by count and by bytes, pinned entries survive, `dropped` counts exactly, a single oversized entry is cut and marked.
- **Tracing transport over the fake transport:** every send, receive, open, close, request, response, and failure appears in order with the injected clock times, sockets still close, and the wrapped transport behaves identically to the unwrapped one (the existing client tests run again through it).
- **Notes:** each rejection path in the clients writes a note, and no note is written when no collector is given.
- **Identity:** description XML with and without each field, malformed XML, `SERVER` header forms.
- **Redaction:** the strongest tests. Plant IPv4, IPv6, link local with zone, MAC, UDN, and serial values in headers, XML bodies, URLs, notes, and the hex of PCP and NAT-PMP datagrams, and assert none survives at `pseudonymize`, that equal inputs give equal placeholders, that kinds are kept, and that an unparseable datagram loses its hex.
- **Report and diagnose:** a scripted multi gateway fake (one that answers PCP, one UPnP only, one silent, one with a private external address) gives the expected diagnoses, hints, and no mappings created. `formatReport` is checked against a fixed expected text.

## Decisions for review

1. **Capture at the transport seam with a decorator,** plus optional notes in the clients. Recommended.
2. **Always on, in memory, bounded, with pinned entries.** Disk output only through an opt-in sink. Recommended.
3. **Reports are delivered by `getDiagnostics()` and a `diagnostic-report` event,** not attached to errors. Recommended.
4. **`pseudonymize` is the default redaction,** and unparseable datagrams lose their hex. Recommended.
5. **`locateAll()` is optional on the locator, and `diagnose` scans default routes by default.** Scanning all interfaces is explicit. Recommended.
6. **Device identity is included by default (owner decision).** Model, manufacturer, and descriptive fields are kept as given. **Serial number, UDN, and MAC addresses are pseudonymized** unless the user asks otherwise. Recommended, but this refines the owner's "yes" and needs confirmation.
7. **The CLI is outside the published package (owner decision).** Its location, a separate repository or `examples/`, is open.
8. **The library does not run a reachability test.** The report states that forwarding was not verified. Recommended.
9. **Buffer defaults:** 512 entries, 1 MiB, 16 KiB per body, 64 pinned. Recommended, easy to tune.

## Open questions

- Is pseudonymizing serial numbers, UDNs, and MACs by default acceptable, or should identity be fully clear by default (decision 6)?
- Where should the tool live (decision 7)?
- Is a connect-back reachability check worth designing later, and if so is there a service the project would trust?
- Should `FileSink` rotate files, or is a single file the user deletes enough?
