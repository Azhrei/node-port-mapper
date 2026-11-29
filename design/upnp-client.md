# UPnP client

Status: **Built.** Decisions 1 to 10 were approved as recommended, with decision 8 answered below. Checked against UDA 1.1, WANIPConnection v1 and v2, WANPPPConnection v1 and IGD v2 (see the verification section at the end).

This feature adds `UpnpClient`, an implementation of `ProtocolClient` for the UPnP Internet Gateway Device (IGD) protocols. Unlike NAT-PMP and PCP, UPnP is a stack: SSDP discovery over UDP, a device description fetched over HTTP, and SOAP control requests over HTTP. It is the most widely deployed of the three and the least uniform, because many routers deviate from the specification. Most of this design is about being strict about what is safe and tolerant about what routers actually do.

## Goals

- `probe`, `addMapping`, `renewMapping`, `removeMapping`, and `listMappings` over IPv4, for TCP and UDP.
- Discover the gateway given its address, with no dependency on multicast working.
- Support IGD version 1 (`WANIPConnection:1` and `WANPPPConnection:1`) and version 2 (`WANIPConnection:2`, which adds `AddAnyPortMapping`).
- Work around the common router quirks (permanent leases only, same internal and external port required, port conflicts) instead of failing on them.
- Parse XML with no runtime dependency, safely, since the input comes from the network.
- Refuse to talk to any host other than the gateway, so a hostile description cannot redirect control requests.

## Non-goals

- IPv6 firewall pinholes (`WANIPv6FirewallControl`). That is a separate service with different actions and is left for a later feature.
- Event subscriptions (GENA). Renewal is by polling, and the manager owns the schedule.
- Discovering other devices or choosing among several gateways. The target names the gateway.
- A general SOAP or UPnP library. Only the pieces IGD needs are built.

## Protocol summary

**1. Discovery (SSDP).** The client sends an `M-SEARCH` request as a UDP datagram:

```
M-SEARCH * HTTP/1.1
HOST: 239.255.255.250:1900
MAN: "ssdp:discover"
MX: 1
ST: urn:schemas-upnp-org:device:InternetGatewayDevice:1
USER-AGENT: node/22 UPnP/1.1 node-port-mapper/1.0

```

The same request is also sent by unicast, with `HOST: <gatewayAddress>:1900` and **no `MX` header** (UDA 1.1 section 1.3.2 says a unicast search carries none). Multicast searches use TTL 2 and MX from 1 to 5, and 1 is used since the target is a single known gateway. Only one `ST` is needed: a device answers a search for any version up to the one it implements, and the response echoes the version asked for, so a search for version 1 also finds a version 2 device. Responses are accepted when `ST` begins with `urn:schemas-upnp-org:device:InternetGatewayDevice:` (any version). `USER-AGENT` is optional and follows the `OS/version UPnP/1.1 product/version` form.

Gateways answer with a unicast `HTTP/1.1 200 OK` whose `LOCATION` header gives the URL of the device description, plus `ST` and `USN`. A unicast reply can take a second or more, so the first wait is 1 second.

**2. Description.** A `GET` of the `LOCATION` URL returns XML describing a tree: an `InternetGatewayDevice` containing a `WANDevice`, containing a `WANConnectionDevice`, containing services. The interesting service types are `urn:schemas-upnp-org:service:WANIPConnection:2`, `WANIPConnection:1`, and `WANPPPConnection:1` (IGD version 2 devices may still use the PPP service, which was not revised for version 2), each with a `controlURL`. A `controlURL` may be relative. UDA 1.1 deprecates `URLBase` and forbids it in 1.1 devices, but a control point must still honor it from 1.0 devices, so a relative URL is resolved against `URLBase` when present and otherwise against the `LOCATION` URL, following RFC 3986 section 5. A `serviceList` may be missing or empty, which means no usable service.

**3. Control (SOAP).** A `POST` to the control URL with these headers: `HOST`, `CONTENT-LENGTH`, `CONTENT-TYPE: text/xml; charset="utf-8"` (exactly, since a device must answer anything else with 415), and `SOAPACTION: "urn:schemas-upnp-org:service:WANIPConnection:2#AddPortMapping"` with the double quotes. The service version in the header and in the body namespace must match, must be one the device offers, and must be at least the version that defined the action, so `AddAnyPortMapping` is only sent to a version 2 service. The body is an `s:Envelope` with `s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"` and an `s:Body` holding a single `u:<Action xmlns:u="<service type>">` whose arguments are **unprefixed child elements in the exact order of the service description** (every in argument must be present). Values are XML escaped.

A success returns HTTP 200 with a `u:<Action>Response` element holding the out arguments. A failure returns HTTP 500 with an `s:Fault` whose `faultcode` is `s:Client`, whose `faultstring` is `UPnPError`, and whose `detail` holds `<UPnPError xmlns="urn:schemas-upnp-org:control-1-0">` with an `errorCode` and an `errorDescription`. Prefixes may differ from the examples, so the parser matches local names, and unknown elements and attributes are ignored.

The actions used:

| Action                        | Used for                                                      |
| ----------------------------- | ------------------------------------------------------------- |
| `GetExternalIPAddress`        | the gateway external IPv4 address                             |
| `AddPortMapping`              | create or renew a mapping (the same call does both)           |
| `AddAnyPortMapping` (v2 only) | create a mapping and let the gateway choose the external port |
| `DeletePortMapping`           | remove a mapping                                              |
| `GetGenericPortMappingEntry`  | enumerate mappings by index, for `listMappings`               |
| `GetSpecificPortMappingEntry` | read one mapping, for tests and diagnostics                   |

`AddPortMapping` takes, in this order, `NewRemoteHost` (empty for any), `NewExternalPort`, `NewProtocol` (`TCP` or `UDP`), `NewInternalPort`, `NewInternalClient` (the interface address), `NewEnabled` (1), `NewPortMappingDescription`, and `NewLeaseDuration` in seconds. `AddAnyPortMapping` takes the same arguments and returns `NewReservedPort`. `DeletePortMapping` takes `NewRemoteHost`, `NewExternalPort`, `NewProtocol`. `GetGenericPortMappingEntry` takes `NewPortMappingIndex` and returns the entry, with the lease duration being the time remaining. `WANPPPConnection:1` defines the same actions as `WANIPConnection:1`.

**Lease semantics differ by version.** In version 1, 0 means a static mapping and some routers accept only that. In version 2 a lease must be from 1 to 604800 seconds, 0 is treated as 604800, static mappings cannot be created, and 3600 is the recommended value. So the client always sends a lease from 1 to 604800 and never 0, except as the one-time workaround for error 725.

### UPnP error codes

| Code          | Name                                        | Handling                                                                                        |
| ------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 401           | Invalid Action                              | `UNSUPPORTED_PROTOCOL`                                                                          |
| 402           | Invalid Args                                | `ROUTER_ERROR` (it means this client sent a bad request)                                        |
| 501           | Action Failed                               | `ROUTER_ERROR`                                                                                  |
| 600, 601, 605 | Argument invalid, out of range, or too long | `ROUTER_ERROR` (601 also means an unsupported protocol value)                                   |
| 603           | Out Of Memory                               | `ROUTER_ERROR`, noted as possibly temporary                                                     |
| 606           | Action Not Authorized                       | `PERMISSION_DENIED`                                                                             |
| 713           | Specified Array Index Invalid               | end of the list for `listMappings`                                                              |
| 714           | No Such Entry In Array                      | `removeMapping` treats it as success                                                            |
| 715           | Wildcard Not Permitted In Src IP            | `ROUTER_ERROR`                                                                                  |
| 716           | Wildcard Not Permitted In Ext Port          | `ROUTER_ERROR`                                                                                  |
| 718           | Conflict In Mapping Entry                   | `PORT_IN_USE`, or try another external port when none was demanded                              |
| 724           | Same Port Values Required                   | retry once with the external port equal to the internal port (never sent by version 2 services) |
| 725           | Only Permanent Leases Supported             | retry once with lease 0 and record `leaseMode` as permanent (never sent by version 2 services)  |
| 726           | Remote Host Only Supports Wildcard          | `ROUTER_ERROR` (never sent by version 2 services)                                               |
| 727           | External Port Only Supports Wildcard        | `ROUTER_ERROR` (never sent by version 2 services)                                               |
| 728           | No Port Maps Available                      | `QUOTA_EXCEEDED`                                                                                |
| 729           | Conflict With Other Mechanism               | `PORT_IN_USE`                                                                                   |
| 732           | Wildcard Not Permitted In Int Port          | `ROUTER_ERROR`                                                                                  |
| 733           | Inconsistent Parameters                     | `ROUTER_ERROR` (only `DeletePortMappingRange` returns it, which is not used)                    |

Version 2 control points are required to understand 724 to 727 for legacy gateways even though version 2 services must not send them. 718 is returned by `AddPortMapping` only, and `AddAnyPortMapping` answers a conflict by choosing another port. Any other code maps to `ROUTER_ERROR`, with the code in `protocolCode` as a string or number.

## Component diagram

```mermaid
classDiagram
    class ProtocolClient {
        <<interface>>
        natProtocol
        probe(target, options)
        addMapping(target, request, options)
        renewMapping(mapping, options)
        removeMapping(mapping, options)
        listMappings(target, options)
    }
    class UpnpClient {
        natProtocol upnp
    }
    class NetworkTransport {
        <<interface>>
    }
    class Scheduler {
        <<interface>>
    }
    class Clock {
        <<interface>>
    }
    class RandomSource {
        <<interface>>
    }
    class Ssdp {
        encodeMSearch(searchTarget)
        decodeResponse(data)
    }
    class DeviceDescription {
        findWanService(xml, locationUrl)
    }
    class Soap {
        buildEnvelope(service, action, args)
        parseResponse(status, body)
    }
    class MiniXml {
        parse(text)
    }
    class ControlEndpoint {
        controlUrl
        serviceType
    }

    UpnpClient ..|> ProtocolClient
    UpnpClient --> NetworkTransport : injected
    UpnpClient --> Scheduler : injected
    UpnpClient --> Clock : injected
    UpnpClient --> RandomSource : injected for fallback ports
    UpnpClient --> Ssdp : uses
    UpnpClient --> DeviceDescription : uses
    UpnpClient --> Soap : uses
    DeviceDescription --> MiniXml : uses
    Soap --> MiniXml : uses
    UpnpClient --> ControlEndpoint : caches per gateway
```

## Discovery and the control endpoint

```mermaid
sequenceDiagram
    participant Caller
    participant Client as UpnpClient
    participant Udp as UdpSocket
    participant Gateway
    participant Http as HTTP via transport

    Caller->>Client: probe(target)
    Client->>Udp: open on the interface address with multicast sending enabled
    loop retry until an answer from the gateway
        Client->>Udp: M-SEARCH without MX to the gateway address port 1900
        Client->>Udp: M-SEARCH with MX 1 to 239.255.255.250 port 1900
        Gateway-->>Udp: 200 OK with LOCATION and ST
    end
    Client->>Client: LOCATION host must equal the gateway address
    Client->>Http: GET LOCATION
    Http->>Gateway: request
    Gateway-->>Client: description XML
    Client->>Client: pick the best WAN connection service and check the control URL host
    Client-->>Caller: true and the endpoint is cached for this gateway
```

`probe` sends the search both ways in each round:

- **Unicast** to `gatewayAddress:1900`, with `HOST` set to that address and no `MX`. This form is defined in UDA 1.1, so a 1.0 router may ignore it, and the port cannot be learned beforehand (`SEARCHPORT.UPNP.ORG` is only known after discovery), so 1900 is used. Most routers answer, and no multicast support is needed.
- **Multicast** to `239.255.255.250:1900` with MX 1 and a TTL of 2, for routers that only answer multicast searches. Sending multicast from a socket bound to one interface needs the interface selected explicitly. The transport contract gains one optional field for that (see below).

Responses are accepted only from the gateway address, and only if `ST` names an `InternetGatewayDevice` type of any version. Datagrams from other sources are ignored, so another UPnP device on the network cannot be mistaken for the gateway.

### Transport change

`UdpSocketOptions` gains an optional `multicastTtl`. When it is present, the Node transport calls `setMulticastInterface(localAddress)` and `setMulticastTTL(multicastTtl)` after binding. No group membership is joined, because the answers are unicast to the socket. UPnP specifies a TTL of 2 for SSDP. If the multicast setup fails (for example no multicast route on the interface), discovery falls back to a plain socket and unicast only, rather than failing. `FakeNetworkTransport` records socket options, so tests can assert it. `design/core-types-and-interfaces.md` and `design/node-network-transport.md` are updated to match.

## Behavior (`src/protocols/upnp/`)

### Safety rules

- The `LOCATION` URL and the resolved `controlURL` (after applying `URLBase` and RFC 3986 resolution) must be `http:` URLs whose host equals the gateway address. Anything else fails with `INVALID_RESPONSE`. The port may differ, since routers use arbitrary ports.
- The description is limited by the transport's 1 MiB cap. XML depth is limited to 32 levels.
- Redirects are never followed (the transport does not follow them).

### `probe`

Runs discovery as above, fetches the description, and looks for a WAN connection service. It resolves `true` when found and `false` when nothing answers, the description has no usable service, or the answer fails a safety rule. It rejects only for abort or a local transport failure. The endpoint is cached in memory per gateway address, so `addMapping` after a successful `probe` does not repeat discovery.

Service preference is `WANIPConnection:2`, then `WANIPConnection:1`, then `WANPPPConnection:1`. When a router lists several connection devices, the first one that offers the best type wins.

### `addMapping`

1. `validateMappingRequest`, and check that both addresses are IPv4. UPnP IGD is IPv4 only.
2. Get the endpoint from the cache, or run discovery. A failed discovery fails the call with `UNSUPPORTED_PROTOCOL`.
3. Choose the action and external port:
   - the caller requested an external port: `AddPortMapping` with that port. A conflict (718) is `PORT_IN_USE`.
   - none requested and the service is version 2: `AddAnyPortMapping` with the internal port as the preferred external port (a wildcard 0 is not supported by all gateways and 716 rejects it), and the granted port is `NewReservedPort`. A missing or 0 reserved port fails with `INVALID_RESPONSE`.
   - none requested and the service is version 1: `AddPortMapping` with the external port equal to the internal port. On a conflict (718), up to three more attempts with random ports from 49152 to 65535, chosen with `RandomSource`.
4. Workarounds, each tried at most once per call: 724 retries with the external port equal to the internal port, and 725 retries with lease 0.
5. Best-effort `GetExternalIPAddress`, with every failure swallowed, as in NAT-PMP. An empty or `0.0.0.0` answer is left out.
6. Build the `PortMapping`: `id` from `createMappingId`, `createdAtMs` is when the reply arrived, `expiresAtMs` is `createdAtMs + lifetime * 1000` using the requested lifetime clamped to 1 to 604800 (UPnP does not return a granted one). `protocolData` carries `controlUrl`, `serviceType`, and `leaseMode` (`timed` or `permanent`).

This only arises with a version 1 router, since version 2 forbids permanent mappings. When the router only supports permanent leases, the mapping never expires on its own. The mapping still reports the requested lifetime and the manager renews it on schedule, which is harmless because adding the same mapping again is idempotent. The remaining danger is a crash that leaves a permanent mapping behind, which is exactly what the memento is for.

### `renewMapping` and `removeMapping`

Renewal repeats `AddPortMapping` with the mapping's own values, using the endpoint stored in `protocolData` and falling back to rediscovery when the cached one fails. Removal is `DeletePortMapping`, and a 714 (no such entry) is success. If the control URL no longer works (HTTP 404 or a connection error), the cache entry is dropped and the call is retried once after rediscovery.

### `listMappings`

Calls `GetGenericPortMappingEntry` with indexes 0, 1, 2, and so on until the router answers 713 or the limit of 256 entries is reached. Only entries whose internal client equals the target interface address are returned, converted to `PortMapping` values with `description` set. The lease duration in an entry is the time remaining, so `expiresAtMs` is the current time plus it, and 0 means a static mapping (`leaseMode` permanent). A static mapping is returned with `lifetimeSeconds` 0 and `expiresAtMs` equal to `Number.MAX_SAFE_INTEGER`, so it never looks expired. A 606 means the gateway restricts what this client may read, and fails the call with `PERMISSION_DENIED`. This is the tool for finding mappings left by a crashed process.

## New shared pieces

- **`MiniXml`** (`xml.ts`): a small, strict parser producing a tree of `{ name, attributes, children, text }`. It ignores namespace prefixes (matching on local names), decodes the five predefined entities, numeric character references, and CDATA, and **rejects** any DOCTYPE or entity declaration, which removes entity expansion attacks. It enforces a depth limit and throws `INVALID_RESPONSE` on malformed input. It is not a general XML parser and says so.
- **`Ssdp`** (`ssdp.ts`): builds the `M-SEARCH` text and parses the HTTP-style response headers.
- **`Soap`** (`soap.ts`): builds the envelope with correct escaping of values, and parses either a response or a fault into a result.
- **`RandomSource`**: introduced by the PCP design. If UPnP is built first, it is introduced here. The same file is used either way.

## Module layout

```
src/protocols/upnp/
  xml.ts
  ssdp.ts
  device-description.ts
  soap.ts
  error-codes.ts       the table above and upnpError()
  upnp-client.ts       UpnpClient, UpnpClientOptions
test/
  doubles/upnp-fixtures.ts   description XML for several router shapes, SOAP replies and faults
  upnp-xml.test.ts
  upnp-ssdp.test.ts
  upnp-description.test.ts
  upnp-soap.test.ts
  upnp-client.test.ts
scripts/try-upnp.mjs
```

`UpnpClientOptions` has `transport`, `clock`, `scheduler`, `random`, `ssdpPort` (default 1900), `probeRetry` (default 1 second initial and 3 attempts), and `httpTimeoutMs` (default 5000 per request).

## Test plan

All with `npm test`, using the fake transport, `FakeClock`, and `FakeRandomSource`:

- **XML:** nested elements, attributes, entities, numeric references, CDATA, namespaces and prefixes, whitespace, comments, and processing instructions. DOCTYPE and entity declarations rejected, depth and unterminated input rejected, mismatched tags rejected.
- **SSDP:** exact `M-SEARCH` bytes for the unicast form (no `MX`, `HOST` is the gateway) and the multicast form, response parsing with mixed header case, missing `LOCATION`, wrong `ST`, and non-200 status.
- **Description:** fixtures for a version 1 router, a version 2 router, a router with only `WANPPPConnection`, several connection devices, a `URLBase`, a relative and an absolute `controlURL`, a control URL pointing at another host (rejected), and a description with no WAN service.
- **SOAP:** exact envelope bytes and header values, escaping of descriptions containing `<`, `&`, and quotes, success parsing, fault parsing, and HTTP 500 with a body that is not a fault.
- **Client:** discovery with unicast only, multicast only, and wrong-source answers ignored. Each row of the error table. The 718, 724, and 725 workarounds including that each runs only once. `AddAnyPortMapping` for version 2. Random fallback ports with a scripted `RandomSource`. Best-effort external address. Cache reuse, invalidation on 404, and rediscovery. `listMappings` pagination, stop at 713, the 256 cap, and filtering by interface address. Removing a mapping that is already gone. Abort at each stage and sockets always closed.
- **Types:** `UpnpClient` satisfies `ProtocolClient` and has `listMappings`.
- **Loopback integration:** a fake gateway on `127.0.0.1` with a UDP SSDP responder and an HTTP server serving the description and SOAP control, driven through `NodeNetworkTransport`.

## Decisions for review

1. **Unicast (no MX) and multicast (MX 1, TTL 2) search in each round,** from one socket, with a single `ST` for IGD version 1, accepting only answers from the gateway address. Recommended. The alternative of multicast only fails on many networks, and unicast only misses some routers.
2. **Add `multicastTtl` to `UdpSocketOptions`** to select the multicast interface. Recommended.
3. **Strict host check** for `LOCATION` and `controlURL`. Recommended, because a description is attacker-influenced data on a shared LAN.
4. **Own minimal XML parser** with no runtime dependency, rejecting DOCTYPE. Recommended. The alternative is adding a dependency such as `fast-xml-parser`, which would be the project's first runtime dependency.
5. **Per-gateway endpoint cache** in the client, in memory only. Recommended. It makes `UpnpClient` the one stateful client, which is called out in its documentation.
6. **Workaround policy** for 718, 724, and 725 as in the table, each at most once, and `leaseMode` recorded in `protocolData`. Recommended.
7. **`listMappings` filters to the target interface address** and is capped at 256 entries. Recommended.
8. **IGD only, IPv4 only in this build.** IPv6 pinholes are an additive later feature, designed for below. Approved, and the owner asked for the extension to need no rewrite of existing code or specifications.
9. **Description text:** mappings are created with the caller's `description`, or `node-port-mapper` when none is given, so orphans are recognizable in a router page. Recommended.
10. **Lease handling:** always request a lease of 1 to 604800 seconds, never 0 except for the 725 workaround, because version 2 rewrites 0 to 604800. Recommended.

## IPv6 pinhole extension (not built)

Effort: moderate, about one more client class and its tests, and it needs the `WANIPv6FirewallControl:1` specification, which has not been supplied yet. IPv6 has no NAT, so the feature opens a firewall pinhole to a host that already has a global address, using `AddPinhole`, `UpdatePinhole`, `DeletePinhole`, `GetOutboundPinholeTimeout`, and `CheckPinholeWorking` on a separate service of the IGD version 2 device. The action details above are from memory of the standard and are not to be relied on until the specification is checked.

Nothing built so far needs to change:

- `xml.ts`, `ssdp.ts`, `soap.ts`, and `error-codes.ts` are reused as they are, with the pinhole error codes added to the table.
- `selectService` already takes a preferred service type list, so it can select the firewall service.
- `ProtocolClient` is unchanged. A pinhole is a `PortMapping` with `natProtocol` `upnp`, the host global address as `externalAddress`, a distinct id prefix, and the pinhole `UniqueID` and a `kind` of `pinhole` in `protocolData`. `protocolData` is already an open record, and the memento stores it untouched.
- The endpoint cache key gains the address family, which is internal to `UpnpClient`.
- `PortManager` selects by gateway family, so an IPv6 target would route to the pinhole client without a change to the renewal logic.

The one open question is whether it is a second class (`UpnpPinholeClient`) or a mode of `UpnpClient`. A second class is recommended, so each stays small. It gets its own design document when the specification arrives.

## Verification against the specifications

The owner supplied UDA 1.1, WANIPConnection v1 and v2, WANPPPConnection v1, and IGD v2, and this design was checked against them. Confirmed as written: the `M-SEARCH` request shape, the device and service type strings, the device tree (IGD, WANDevice, WANConnectionDevice, then the connection services), the action names and argument names including `AddAnyPortMapping` with `NewReservedPort`, the SOAP envelope namespaces and `SOAPACTION` quoting, the fault structure, the meaning of error codes 713, 714, 715, 716, 718, 724 to 729, 732, and 733, and that `AddPortMapping` overwrites a mapping with the same internal client.

Corrected by the check:

- A unicast search has no `MX` header and uses the gateway as `HOST`, and the multicast search uses MX 1 to 5 and TTL 2. One `ST` for IGD version 1 is enough.
- Leases: version 2 requires 1 to 604800 seconds and turns 0 into 604800, so the client never sends 0 except for the 725 workaround, which only a version 1 router can trigger.
- `URLBase` is deprecated but must still be honored when present, and relative URLs follow RFC 3986.
- `AddAnyPortMapping` gets the internal port as the preferred external port, and a 0 or missing `NewReservedPort` is an invalid response.
- Arguments must be sent in the order of the service description and values must be XML escaped.
- The lease in a `GetGenericPortMappingEntry` reply is the time remaining, and an unauthenticated control point may be limited (606).
- Error codes 600, 601, 603, and 605 were added to the table, and 724 to 727 are noted as legacy only.

Still open: how real routers behave. The workarounds and the unicast search in particular depend on them, and the owner's real-world tests with `scripts/try-upnp.mjs` are the final check.

## References

- UPnP Device Architecture 1.1, and the Internet Gateway Device v1 and v2 specifications (UPnP Forum, now the Open Connectivity Foundation).
- `design/core-types-and-interfaces.md` for `ProtocolClient`, `PortMapping`, and the error model.
- `design/node-network-transport.md` for the HTTP and UDP behavior this relies on.
