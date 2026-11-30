# UPnP IPv6 pinhole client

Status: **Built.** The owner supplied the `WANIPv6FirewallControl:1` service specification and the IGD:2 device template and asked for the client directly, so the decisions below were implemented as recommended and stay open for change. The behaviour was checked against both documents, see the verification section. It has not been run against a real router.

IPv6 has no NAT, so there is nothing to map. A host with a global address is reachable unless the gateway firewall drops the traffic. `WANIPv6FirewallControl:1` lets a control point ask the gateway to allow inbound traffic to one host and port for a limited time. That allowance is a **pinhole**. This feature adds a client that creates, renews, and removes pinholes, and makes `PortManager` use it when the target is IPv6.

## Goals

- `UpnpPinholeClient`, a `ProtocolClient`, that manages pinholes with `AddPinhole`, `UpdatePinhole`, and `DeletePinhole`.
- Reuse discovery, SOAP, and the error table of the UPnP client. The refactor that makes this possible changes no behaviour of `UpnpClient`.
- `PortManager` works unchanged: an IPv4 target goes to `UpnpClient`, an IPv6 target to `UpnpPinholeClient`, through one `natProtocol` of `upnp`.
- Safe by default: never a wildcarded internal client, only the host global address, leases clamped to the range the service allows.

## Non-goals

- Pinholes for another host than the one the target names. `InternalClient` is always the target interface address.
- Wildcarded remote host or remote port restrictions. The request type has no remote fields, so every pinhole uses the wildcards (empty `RemoteHost`, `RemotePort` 0).
- Listing pinholes. The service has no such action, see limits.
- `DeviceProtection` authentication for the higher access levels. An unauthenticated control point is what this client is.
- IPv6 port control protocol (PCP) behaviour. The PCP client is separate.

## Concepts

- **Pinhole:** a firewall rule identified by a `UniqueID` (`ui2`, 0 to 65535) that the gateway returns from `AddPinhole`.
- **Firewall status:** `GetFirewallStatus` returns `FirewallEnabled` and `InboundPinholeAllowed`. Pinholes work only when both are true. If the second turns false the gateway deletes every pinhole.
- **Mapping:** a pinhole is a `PortMapping` with `natProtocol` `upnp`. `externalPort` equals `internalPort` because nothing is translated. `externalAddress` is the host global address. `protocolData` holds `kind` = `pinhole`, `uniqueId`, `controlUrl`, and `serviceType`.

## Component diagram

```mermaid
classDiagram
    class ProtocolClient {
        <<interface>>
        probe(target)
        addMapping(target, request)
        renewMapping(mapping)
        removeMapping(mapping)
    }
    class UpnpClient {
        IPv4 port mappings
    }
    class UpnpPinholeClient {
        IPv6 pinholes
        getFirewallStatus(target)
        checkPinholeWorking(mapping)
    }
    class UpnpFamilyClient {
        natProtocol is upnp
        routes by address family
    }
    class UpnpGatewayAccess {
        discover()
        withEndpoint()
        callAction()
        translateError()
    }
    ProtocolClient <|.. UpnpClient
    ProtocolClient <|.. UpnpPinholeClient
    ProtocolClient <|.. UpnpFamilyClient
    UpnpFamilyClient --> UpnpClient : IPv4 targets
    UpnpFamilyClient --> UpnpPinholeClient : IPv6 targets
    UpnpClient --> UpnpGatewayAccess : owns one
    UpnpPinholeClient --> UpnpGatewayAccess : owns one
    UpnpGatewayAccess --> NetworkTransport : injected
```

## The shared access class

`UpnpGatewayAccess` takes over everything in `UpnpClient` that is not about port mapping: the `M-SEARCH`, the description fetch and service selection, the endpoint cache and its stale-endpoint retry, the SOAP call, the safety checks on URLs, and the translation of faults and HTTP failures into `PortMappingError`. It is configured with the service types to look for and the address family. Each client owns one, so the endpoint cache is per client and per family by construction. No behaviour of `UpnpClient` changes, and all its existing tests keep passing.

For IPv6 the access class differs in three ways:

1. **No multicast.** The search is a unicast `M-SEARCH` to the gateway. An IPv6 multicast search needs a scope on the socket that the transport does not offer, and the locator already told us where the gateway is.
2. **Zones.** An IPv6 gateway address may carry a zone, as in `fe80::1%eth0`, because a link local address means nothing without one. The zone is kept for the socket address and passed to the HTTP transport as the new `HttpRequest.zoneId` field, which `node-http` applies to the host it connects to. It is removed for the `HOST` header, the URL, and every comparison, because URLs cannot carry a zone.
3. **URL safety.** The v4 rule is "the host of every URL equals the gateway". For IPv6 a router often advertises its global address in `LOCATION` while the locator found its link local address. So a URL is also accepted when its host is a global unicast address in the same /64 as the interface address. That is still on the local link, and anything else is refused as before.

## Behaviour of `UpnpPinholeClient`

| Operation       | Actions                                                         | Notes                                                                                                                                                                                                                                                         |
| --------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `probe`         | search, description, `GetFirewallStatus`                        | True only when the firewall service exists and both `FirewallEnabled` and `InboundPinholeAllowed` are true. A disabled firewall needs no pinhole, so it is not an error but it is not "supported" either. IPv4 targets resolve false.                         |
| `addMapping`    | `AddPinhole`                                                    | `RemoteHost` empty, `RemotePort` 0, `InternalClient` the interface address, protocol 6 or 17, lease clamped to 1 to 86400. A requested `externalPort` other than the internal port is `INVALID_ARGUMENT`. The reply `UniqueID` is range checked (0 to 65535). |
| `renewMapping`  | `UpdatePinhole`                                                 | Error 704 (no such entry) means the gateway lost the pinhole, so the client adds it again with the same values and returns the mapping with the new `UniqueID`. The id of the mapping does not change.                                                        |
| `removeMapping` | `DeletePinhole`                                                 | 704 counts as success.                                                                                                                                                                                                                                        |
| extra           | `GetFirewallStatus`, `CheckPinholeWorking`, `GetPinholePackets` | `getFirewallStatus(target)` and `checkPinholeWorking(mapping)` are public methods outside `ProtocolClient`. 709 (no traffic received) is the answer `false` and not an error.                                                                                 |

`AddPinhole` with the same remote host, remote port, internal client, internal port, and protocol as an existing pinhole extends it and returns its `UniqueID`, so a repeated add is safe and the client needs no duplicate check.

The id of the mapping is the usual `createMappingId` of `upnp`, the gateway address, the protocol, and the port. An IPv6 gateway address cannot equal an IPv4 one, so ids of pinholes and port mappings never collide.

### Lease range

The service allows 1 to 86400 seconds and recommends at least 3600. The client clamps to the range. A caller that asks for longer gets 86400, which `PortManager` handles like any shorter grant, because the `PortMapping` records the granted lifetime. A shorter request than 3600 is passed as asked, since the caller knows their need.

### Errors

Codes 701 to 709 are added to the UPnP error table:

| Code | Name                                  | Maps to                |
| ---- | ------------------------------------- | ---------------------- |
| 701  | pinhole space exhausted               | `QUOTA_EXCEEDED`       |
| 702  | firewall disabled                     | `UNSUPPORTED_PROTOCOL` |
| 703  | inbound pinhole not allowed           | `UNSUPPORTED_PROTOCOL` |
| 704  | no such entry                         | `ROUTER_ERROR`         |
| 705  | protocol not supported                | `ROUTER_ERROR`         |
| 706  | internal port wildcarding not allowed | `ROUTER_ERROR`         |
| 707  | protocol wildcarding not allowed      | `ROUTER_ERROR`         |
| 708  | wildcard not permitted in source IP   | `ROUTER_ERROR`         |
| 709  | no traffic received                   | `ROUTER_ERROR`         |

606 (not authorized) already maps to `PERMISSION_DENIED`. It is what an unauthenticated control point gets for an internal port below 1024 or an internal client that is not its own address, so the client cannot work around it and reports it. Code 700 is reserved and falls through to the generic `ROUTER_ERROR`.

### Sequence

```mermaid
sequenceDiagram
    participant M as PortManager
    participant F as UpnpFamilyClient
    participant P as UpnpPinholeClient
    participant G as Gateway
    M->>F: probe(target)
    F->>P: probe(target)
    P->>G: M-SEARCH by unicast
    G-->>P: LOCATION
    P->>G: GET description
    G-->>P: device tree
    P->>G: GetFirewallStatus
    G-->>P: enabled and allowed
    P-->>M: true
    M->>F: addMapping(request)
    F->>P: addMapping(request)
    P->>G: AddPinhole
    G-->>P: UniqueID
    P-->>M: PortMapping with kind pinhole
    M->>F: renewMapping(mapping)
    F->>P: renewMapping(mapping)
    P->>G: UpdatePinhole
    G-->>P: ok
```

## Limits the client cannot remove

- **No list action.** A pinhole left behind by a crashed process cannot be found by asking the gateway. `PortManager` recovery with a memento still renews or deletes the ones it recorded. Pinholes expire on their own within 86400 seconds.
- **`UniqueID` is only 16 bits and the gateway may reuse it.** After a gateway restart a stored `UniqueID` could belong to another control point. The service offers no way to check ownership, so `UpdatePinhole` and `DeletePinhole` by a stale id could touch someone else rule. The client keeps the lease short by default (a `PortManager` renews well before expiry) to keep this window small. The risk is documented in the README.
- **`GetPinholePackets` and `CheckPinholeWorking` depend on traffic.** A pinhole nobody used reports no packets and may answer 709, which is not a fault.
- **Privacy addresses.** The locator picks the first global address of the interface, which may be a temporary address that changes. Applications that need a stable address pass the target themselves.

## Files

```
src/network/transport.ts            HttpRequest gains zoneId
src/network/node-http.ts            applies zoneId to the connection host
src/protocols/upnp/
  upnp-gateway-access.ts            UpnpGatewayAccess, ActionFault, HttpFailure (moved from upnp-client.ts)
  upnp-client.ts                    now uses UpnpGatewayAccess, behaviour unchanged
  upnp-pinhole-client.ts            UpnpPinholeClient
  upnp-family-client.ts             UpnpFamilyClient
  device-description.ts             FIREWALL_SERVICE_TYPES
  error-codes.ts                    701 to 709
src/manager/default-clients.ts      builds UpnpFamilyClient in place of UpnpClient
test/
  upnp-pinhole-client.test.ts, upnp-family-client.test.ts, upnp-gateway-access.test.ts
  doubles/upnp-fixtures.ts          pinhole device description and SOAP helpers
scripts/try-upnp-pinhole.mjs        read only by default, add and delete with --add
```

## Decisions

1. **A second class, `UpnpPinholeClient`,** not a mode of `UpnpClient`, as the UPnP design recommended. Recommended.
2. **Extract `UpnpGatewayAccess`** so both classes share discovery and SOAP without copying. This is a refactor with no behaviour change. Recommended.
3. **`UpnpFamilyClient` routes by target family** under the single `natProtocol` of `upnp`, so `PortManager` and the memento need no change and there is no new protocol name. `createDefaultClients` builds it. Recommended.
4. **Unicast search only for IPv6.** Recommended.
5. **`HttpRequest.zoneId`** for link local gateways. Recommended.
6. **Probe is true only when pinholes can actually be added** (firewall enabled and inbound pinholes allowed). Recommended.
7. **Renewal recreates a lost pinhole** (704) with the same values, because the caller asked for the pinhole to exist and the result is indistinguishable for traffic. Recommended.
8. **A mapping that the gateway granted with a shorter lease is reported as granted,** as with the other protocols.

## Verification against the specifications

The service description XML, the action and argument names and order, the data types, the state variable ranges, the error codes, and the IGD:2 device tree (the firewall service sits in a `WANConnectionDevice`, one instance for each IPv6 enabled IGD, service id `WANIPv6Firewall1`) were taken from the supplied `WANIPv6FirewallControl:1` and IGD:2 documents. The access table of IGD:2 sets the unauthenticated limits that error 606 reports. Real routers have not been tried.
