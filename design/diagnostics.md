# Diagnostics for broken gateways

Status: **Built.** The owner approved every decision, and the build followed the six steps in the build order. Where the build differs from the design, the section "Deviations from the design" at the end says so.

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
- Sending reports anywhere. The library never uploads a report. The optional reachability check (below) contacts an outside service only when the configuration enables it, and sends no report data.
- A command line tool inside `@azhrei/node-port-mapper`. Decided by the owner: it lives in `examples/`, see the last section.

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

The buffer is the default because it is cheap: a few hundred small datagrams and a couple of XML documents. Nothing is written to disk unless the application adds a `FileSink`, which is also what a user is asked to switch on when the buffer is not enough ("run it again with logging on"). The file sink rotates, see the next section.

### Rotating file output

Owner decision: rotation is required, and its rules live in the configuration file. `FileSink` takes the injected `FileApi` and writes JSON lines, **one set of files per gateway**, so a noisy gateway cannot push out the evidence about another.

Naming follows the rule the memento store already uses, which avoids renames and the Windows trouble with replacing files: `<baseName>.<gatewayKey>.<15-digit ms>.jsonl`. A file is never replaced and never renamed. `gatewayKey` is a short stable hash of the gateway address, so file names do not reveal the address. Entries recorded before any gateway is known go to a bucket named `unassigned`, which is not counted as a gateway.

When a **new file starts** (the trigger):

- the current file reaches `maxFileBytes`, or
- the current file is older than `maxFileAgeHours`.

When old files are **removed** (the retention rules the owner asked for: B files over A days, kept for C gateways):

| Rule                   | Setting              | Meaning                                                                                                                                 |
| ---------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| by time frame (A)      | `maxAgeDays`         | Files created longer ago than this are deleted. Age is the creation stamp in the name, so no file is read or inspected.                 |
| by number of files (B) | `maxFilesPerGateway` | Each gateway keeps at most this many files, newest first. The one being written counts.                                                 |
| by gateway (C)         | `maxGateways`        | Only this many gateways keep files. When a new gateway appears beyond the limit, the one written to least recently loses all its files. |

The file being written is never deleted. The sink needs to append to a file, which `FileApi` did not offer, so `FileApi` gained `appendText(path, data)` (built, with a node implementation using mode 0600). The sink never appends to a file left by an earlier run, it always starts a new one. Lines hold the entries as recorded, because the files stay on the machine. Reports built from the collector are the redacted form to share.

Pruning runs after a new file has been created, never before, and a delete that fails is retried at the next pruning, as in the memento store. The three rules apply together: a file goes if it breaks any of them. `maxFileBytes` and `maxFileAgeHours` are not in the owner's list. They are added because rotation needs a trigger, and are marked for review.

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

## Configuration file

Owner decision: buffer tuning, rotation rules, and the reachability service live in one configuration file. It is JSON, because Node reads it with no dependency. JSON has no comments, so the example tool ships a commented guide next to a sample file.

```json
{
  "version": 1,
  "buffer": { "maxEntries": 512, "maxBytes": 1048576, "maxBodyBytes": 16384, "maxPinned": 64 },
  "redaction": "pseudonymize",
  "fileSink": {
    "enabled": false,
    "directory": "diagnostics",
    "baseName": "node-port-mapper",
    "maxFileBytes": 1048576,
    "maxFileAgeHours": 24,
    "retention": { "maxAgeDays": 14, "maxFilesPerGateway": 10, "maxGateways": 4 }
  },
  "reachability": {
    "enabled": false,
    "service": "ifconfig.co",
    "services": {
      "ifconfig.co": {
        "kind": "echoip-port",
        "url": "https://ifconfig.co/port/",
        "minIntervalSeconds": 60
      }
    }
  }
}
```

The library does not look for the file. It offers `parseDiagnosticsConfig(value)`, which validates, fills defaults, and rejects unknown keys and out of range numbers with an error that names the key, and `loadDiagnosticsConfig(files, path)`, which reads the file through the injected `FileApi`. The application or tool decides where the file is. A missing file is the defaults. A bad file is an error, never silently ignored.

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

### What a report cannot show without a reachability check

A mapping the router accepted but does not forward is the most common complaint, and a log cannot show it. Only a connection from outside can. Without a check the report's `limits` says "forwarding was not verified".

### Optional reachability check (added after review)

The owner asked for a port checking service chosen in the configuration file. The owner preferred CanYouSeeMe.org but asked for a replacement if one has a published API. It has none (its public page shows only a form, with no API and no stated policy on automated use, as far as I could read), so the default is **ifconfig.co**, with its open source software as the fallback.

**Why ifconfig.co.** It is the public instance of the open source `echoip` program (BSD 3-Clause), and that program documents port testing: `GET /port/<n>` tests the port on the **address the request comes from**, and answers JSON with `ip`, `port`, and `reachable`, and in some versions a `status` such as `refused`. The `?ip=` option is documented as working everywhere except `/port`, so the service tests the caller only. That is what a host needs, and it cannot be used to probe anyone else. The public site states a limit for automated use, one request per minute, and says automated use is fine within it. I called `https://ifconfig.co/port/80` once while preparing this design and it returned `{"ip": ..., "port": 80, "reachable": false}` with no `status` field, so the checker must not require `status`. The public page itself does not describe the port endpoint, only the software's documentation does, which is a risk the owner should know about.

**Why the caller only is useful here.** The service tests the address the request arrives from, so the request must leave through the gateway being tested. The checker binds the request to the target interface address (`HttpRequest.localAddress`, which the transport already supports), and the report records the address the service saw next to the external address the gateway reported. If they differ, that itself is a finding (a second NAT, or a request that left by another route).

**Self-hosting (owner decision).** The public ifconfig.co is the default and is fine to depend on. Documentation will also tell technical users they can run their own `echoip` (`go install` or the Docker image, with `-p` to turn port testing on) and point the configuration `url` at it, which removes the one request a minute limit and the outside dependency. A self-hosted instance must be reachable from the internet to test anything, so it runs on a host outside the network being tested. The README section that describes reachability checks, and the commented guide that ships next to the sample configuration in `examples/`, carry this note when they are written.

**Other services considered.**

| Service              | Published API                                                           | Fit and problems                                                                                                                                           |
| -------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ifconfig.co / echoip | Yes, in the open source README. Self-hostable with the `-p` flag.       | Chosen. Tests the caller only. One request a minute for automated use.                                                                                     |
| portchecker.io       | Yes, `POST /api/query` (open source, GPL-3.0, self-hostable by Docker). | Takes a host and a list of ports. Its documentation page needs JavaScript, so I could not read the schema. Worth a later look. A good self-hosting choice. |
| networktools.dev     | Yes, `GET /v1/port-test?port=&ip=`, free tier 50 requests a day.        | Status values other than `OPEN` are not documented. The operator is not named. IPv6 is not mentioned.                                                      |
| portscan.com API     | Yes, documented.                                                        | Scans a fixed list of 32 ports or all ports of the caller, with no single port check. Does not fit.                                                        |
| CanYouSeeMe.org      | No.                                                                     | Rejected for that reason.                                                                                                                                  |

The checker is built so a different service is a configuration change when its format is one the code understands. Only the `echoip-port` kind is designed now. The kind for portchecker.io or networktools.dev is added only after someone reads its schema.

**The seam.**

- `ReachabilityChecker` is `check({ target, port, protocol, signal }) -> { reachable, seenAddress?, detail? }`. Nothing in the library calls it unless a checker is injected **and** the configuration enables it. The default is off, so the library sends nothing to an outside host unprompted.
- `EchoIpReachabilityChecker` is the implementation for the `echoip-port` kind. It sends one GET to `<url><port>` with `Accept: application/json` from the target interface address, and reads `reachable`, `ip`, and optionally `status`. An answer without those fields, or a non-200 status, is `INVALID_RESPONSE` and never reads as "unreachable".
- It spaces requests by `minIntervalSeconds` (default 60, the service limit), using the injected `Scheduler`, and treats HTTP 429 as a request to wait, not as a failure. Because of that limit, a scan checks only the ports the caller names, one at a time.
- The check needs something to answer the connection. A temporary listener must accept on the port while the check runs, so a second seam, `TcpListenerFactory`, is injected separately from `NetworkTransport`. That keeps every existing transport and fake unchanged. The listener closes in a `finally`, and the checker refuses a port that something else already holds.
- UDP cannot be checked this way. It is reported as `not checked`.
- The result goes into the `GatewayDiagnosis` as `reachability`. The report records which service was contacted and when, because a third party saw the public address and a port. It sends nothing from the report.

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

**Where the tool lives (owner decision): the `examples/` directory of this repository.** That adds a top level directory, so the `CLAUDE.md` directory structure rules were updated in the same round as this design. The directory is created when the tool is built. What it needs, so the package stays clean:

- It is a separate project with its own `package.json` and `tsconfig.json`, importing the library only through its public entry point, so it exercises the same exports an outside user gets.
- It is not in the published package: the `files` whitelist does not name it, and `scripts/verify-package.mjs` is extended to fail if anything under `examples/` appears in the tarball.
- `npm test` stays the library unit tests. The tool has its own small tests, run by the owner or on request, so the standing rule about running only `npm test` does not change.
- ESLint and Prettier cover it, with the example tsconfig. A new rule in `CLAUDE.md` says examples never import from `src/` directly.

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
  config.ts               DiagnosticsConfig, parseDiagnosticsConfig, loadDiagnosticsConfig
  reachability.ts         ReachabilityChecker, TcpListenerFactory, EchoIpReachabilityChecker
src/manager/gateway-locator.ts   optional locateAll
src/gateway/os-gateway-locator.ts  locateAll
test/
  ring-buffer-sink.test.ts, tracing-transport.test.ts, redaction.test.ts,
  identity.test.ts, report.test.ts, diagnose.test.ts, file-sink.test.ts,
  config.test.ts, reachability.test.ts
examples/                 the command line tool, built, see `examples/diagnostics-cli`
```

## Testing

- **Ring buffer:** drops oldest by count and by bytes, pinned entries survive, `dropped` counts exactly, a single oversized entry is cut and marked.
- **Tracing transport over the fake transport:** every send, receive, open, close, request, response, and failure appears in order with the injected clock times, sockets still close, and the wrapped transport behaves identically to the unwrapped one (the existing client tests run again through it).
- **Notes:** each rejection path in the clients writes a note, and no note is written when no collector is given.
- **Identity:** description XML with and without each field, malformed XML, `SERVER` header forms.
- **Redaction:** the strongest tests. Plant IPv4, IPv6, link local with zone, MAC, UDN, and serial values in headers, XML bodies, URLs, notes, and the hex of PCP and NAT-PMP datagrams, and assert none survives at `pseudonymize`, that equal inputs give equal placeholders, that kinds are kept, and that an unparseable datagram loses its hex.
- **File sink and rotation:** a new file starts at the size limit and at the age limit, names are unique and never reused (including when the clock does not advance), entries go to the right gateway's files, `unassigned` is not counted as a gateway, each of the three retention rules deletes exactly what it should and in combination, the newest file always survives, a failed delete is retried at the next pruning, and file names never contain the gateway address.
- **Configuration:** defaults for an empty object, every key's range, unknown keys, wrong types, wrong version, a missing file (defaults) and an unreadable one (error naming the file).
- **Reachability:** with a scripted HTTP service, reachable and unreachable answers with and without the `status` field, an answer missing its fields, a non-200 status, HTTP 429 waiting for the interval and trying again, requests spaced by `minIntervalSeconds` on the fake clock, the request bound to the interface address, a different `ip` in the answer recorded as a finding, timeout, abort, UDP reported as `not checked`, a port already in use refused, the listener always closed, and nothing sent when disabled or when no checker is injected.
- **Report and diagnose:** a scripted multi gateway fake (one that answers PCP, one UPnP only, one silent, one with a private external address) gives the expected diagnoses, hints, and no mappings created. `formatReport` is checked against a fixed expected text.

## Decisions for review

1. **Capture at the transport seam with a decorator,** plus optional notes in the clients. Recommended.
2. **Always on, in memory, bounded, with pinned entries.** Disk output only through an opt-in sink. Recommended.
3. **Reports are delivered by `getDiagnostics()` and a `diagnostic-report` event,** not attached to errors. Recommended.
4. **`pseudonymize` is the default redaction,** and unparseable datagrams lose their hex. Recommended.
5. **`locateAll()` is optional on the locator, and `diagnose` scans default routes by default.** Scanning all interfaces is explicit. Recommended.
6. **Device identity is included by default. Serial number, UDN, and MAC addresses are pseudonymized** unless the user asks otherwise. Approved by the owner: identity itself need not be kept in the clear.
7. **The CLI is outside the published package and lives in `examples/`.** Approved by the owner.
8. **The library sends nothing to an outside host by default.** The reachability check (decision 10) exists only when enabled in the configuration and injected. Approved by the owner as recommended.
9. **Buffer defaults:** 512 entries, 1 MiB, 16 KiB per body, 64 pinned, all in the configuration file. Approved by the owner as recommended.
10. **Reachability check through a configured service, `ifconfig.co` by default,** with a listener seam and a default of off. The owner preferred CanYouSeeMe.org but asked for a documented API instead if one exists. ifconfig.co (the open source `echoip`) documents port testing, tests the caller only, and states a limit for automated use. Approved by the owner's instruction to replace it. Built last.
11. **One configuration file in JSON** for buffer, redaction, file sink, and reachability, loaded through `FileApi`. Added for the owner's request.
12. **Rotation per gateway with three retention rules** (`maxAgeDays`, `maxFilesPerGateway`, `maxGateways`) plus `maxFileBytes` and `maxFileAgeHours` as triggers. The triggers are my addition and need review.

## Resolved questions

- Pseudonymize serial numbers, UDNs, and MACs by default: yes, identity need not be kept in the clear.
- Where the tool lives: `examples/`.
- Reachability service: configured in the configuration file with the buffer values. CanYouSeeMe.org has no published API, so the owner asked for a replacement and `ifconfig.co` is the default.
- File sink rotation: required, with rules by time frame, number of files, and gateway, all in the configuration file.

## Resolved: dependency on ifconfig.co

The owner accepts the public ifconfig.co as the default dependency, and asked that documentation also mention self-hosting `echoip` for technical users.

## Open questions

- Are `maxFileBytes` (default 1 MiB) and `maxFileAgeHours` (default 24) good triggers, and are 14 days, 10 files, and 4 gateways good retention defaults?
- Should `examples/` have its own CI job, or stay manual like the e2e suites?

## Deviations from the design

Found while building. None changes a decision the owner made.

- **No MAC vendor prefix.** The design said PCP and NAT-PMP devices would be identified by the vendor prefix of their MAC address when the operating system exposes it. That is not built. Node has no portable way to read the neighbour table, and each platform needs its own command and parser. PCP and NAT-PMP gateways are identified only by what the UPnP description says, when the same router also answers UPnP. This can be added later behind a seam like `CommandRunner`.
- **`ReachabilityChecker.check` signature.** It takes `{ target, externalPort, internalPort, protocol, signal }` and returns a `ReachabilityResult` (service, time, outcome, the address the service saw), not `{ reachable, seenAddress, detail }`. Both ports are needed because the mapping forwards the external port to the internal one, and the temporary listener must sit on the internal port.
- **File age uses the creation stamp** in the file name, not the newest entry in the file, so pruning never reads a file. `FileApi` gained `appendText`.
- **`DiagnosticReport.limits`** holds the buffer limits (`maxEntries`, `maxBytes`), not a list of what the report cannot show. The `redaction` field is an object with `mode`, what was replaced, and the placeholder addresses used inside datagram bytes. `target` and `metric` are not in the report. `GatewayDiagnosis.protocols` uses `{ natProtocol, answered, elapsedMs, error }`, and `externalKind` has more values (`documentation`, `unspecified`, `multicast`).
- **Redaction of datagram bytes** can only hold addresses, so a placeholder such as `private-1` is written as a synthetic address of the same kind (for example `10.0.0.1`), and the report's `binaryPlaceholders` says which placeholder each one stands for. Text bodies use the names.
- **`redactReport`** was added to the library, because the example tool's `report` command needs to redact a saved report and that must not live in the tool.
- **`createDiagnostics`** is its own small module, not part of the collector.
- **The example tool's `trace`** adds a two minute mapping, optionally checks it, and removes it. It does not wait for a renewal. `scan` and `probe` use the real network and are tested by hand.
- **The `maxPinned` limit** counts pinned entries across all gateways. Each gateway pins its first eight.
- **Lines in the file sink** are not redacted, because the files stay on the machine. Reports are the redacted form.
- **Text report bytes:** `formatReport` prints a datagram as quoted text with C style escapes (`\n`, `\r`, `\t`, `\0`, `\xNN`) when every byte is ASCII, and as hex otherwise (`renderBytes`). The JSON report always holds hex.
