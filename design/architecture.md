# Architecture overview

Status: planned. Nothing in this document is implemented yet. Each component below gets its own feature design document in this directory before it is built.

## Goals

A modern, modular TypeScript library for managing NAT port mappings across PCP, NAT-PMP, and UPnP. Strict dependency injection keeps every component testable. A Memento pattern allows recovery after a crash.

## Components

- **PortManager**: orchestrates probing, mapping, renewal, and recovery across network interfaces.
- **ProtocolClient**: standard interface implemented by `PCPClient`, `NATPMPClient`, and `UPnPClient`.
- **NetworkTransport**: abstract network layer (UDP and TCP) so unit tests can mock all I/O.
- **MappingMemento**: persistent state snapshot that lets a restarted process reconcile ownership of mappings it created before the crash.

## Component diagram

```mermaid
classDiagram
    class PortManager {
        probe()
        map()
        renew()
        recover()
    }
    class ProtocolClient {
        <<interface>>
    }
    class PCPClient
    class NATPMPClient
    class UPnPClient
    class NetworkTransport {
        <<interface>>
    }
    class NodeNetworkTransport
    class Clock {
        <<interface>>
    }
    class Scheduler {
        <<interface>>
    }
    class MappingMemento {
        instanceId
        timestamp
        mappings
    }

    PortManager --> ProtocolClient : selects and uses
    PortManager --> MappingMemento : saves and restores
    PCPClient ..|> ProtocolClient
    NATPMPClient ..|> ProtocolClient
    UPnPClient ..|> ProtocolClient
    NodeNetworkTransport ..|> NetworkTransport
    PCPClient --> NetworkTransport : injected
    NATPMPClient --> NetworkTransport : injected
    UPnPClient --> NetworkTransport : injected
    NATPMPClient --> Clock : injected
    NATPMPClient --> Scheduler : injected
```

## Planned feature documents

| Feature                                     | Document                       | Status                             |
| ------------------------------------------- | ------------------------------ | ---------------------------------- |
| Packaging and tooling                       | `packaging-and-tooling.md`     | Built                              |
| Core types, errors, transport, protocol API | `core-types-and-interfaces.md` | Built                              |
| CI workflow (and npm provenance)            | `ci-and-release.md`            | CI built, release workflow pending |
| Node network transport (dgram and http)     | `node-network-transport.md`    | Built                              |
| NAT-PMP client                              | `nat-pmp-client.md`            | Built                              |
| PCP client                                  | `pcp-client.md`                | Built                              |
| UPnP client                                 | `upnp-client.md`               | Built                              |
| PortManager and MappingMemento              | `port-manager.md`              | Built                              |
| Operating system gateway locator            | `os-gateway-locator.md`        | Built                              |
| UPnP IPv6 pinhole client                    | `upnp-ipv6-pinhole.md`         | Built                              |
| Diagnostics for broken gateways             | `diagnostics.md`               | Design for review                  |
