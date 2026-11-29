# Core types, errors, and interfaces

Status: **approved by the owner and built.** All eight decisions below were approved as recommended.

This is the foundation every later feature builds on: the data types that describe a mapping, the error model, the injected network and clock abstractions, and the `ProtocolClient` contract that `NATPMPClient`, `PCPClient`, and `UPnPClient` will implement. Getting these right first keeps the three protocol clients and `PortManager` consistent.

## Goals

- One protocol-neutral vocabulary for gateways, mapping requests, and mappings.
- All I/O and time behind injected interfaces so every later component is unit-testable with no real sockets or timers.
- A single error type with stable codes that callers can branch on, regardless of which protocol failed.
- Mapping data that is plain JSON-safe values, so `MappingMemento` can persist it without custom serialization.

## Non-goals

- The real, working transport (since built, see `node-network-transport.md`): the code that uses `node:dgram` and `node:http` to actually send packets. This feature defines only the `NetworkTransport` interface and fakes for tests. That keeps everything here fully provable with `npm test`, because unit tests with fakes cannot show that real sockets work. The real transport is the one piece that talks to a real network, so it is verified by integration and end-to-end tests that the owner runs locally (this project does not run those tests in the build session). It is therefore its own feature, listed in `architecture.md`.
- Wire formats, retry schedules, and result-code translation. Each belongs to its protocol feature.
- `PortManager` behavior and the `MappingMemento` store. These are a separate feature, though `PortMapping` is designed to be stored by it.

## Component diagram

```mermaid
classDiagram
    class GatewayTarget {
        +interfaceAddress string
        +gatewayAddress string
    }
    class MappingRequest {
        +internalPort number
        +externalPort number optional
        +protocol TransportProtocol
        +lifetimeSeconds number
        +description string optional
    }
    class PortMapping {
        +id string
        +natProtocol NatProtocol
        +target GatewayTarget
        +protocol TransportProtocol
        +internalPort number
        +externalPort number
        +externalAddress string optional
        +lifetimeSeconds number
        +createdAtMs number
        +expiresAtMs number
        +description string optional
        +protocolData map optional
    }
    class CallOptions {
        +signal AbortSignal optional
    }
    class ProtocolClient {
        <<interface>>
        +natProtocol NatProtocol
        +probe(target, options) Promise~boolean~
        +addMapping(target, request, options) Promise~PortMapping~
        +renewMapping(mapping, options) Promise~PortMapping~
        +removeMapping(mapping, options) Promise~void~
        +listMappings(target, options) Promise~PortMapping list~
    }
    class NetworkTransport {
        <<interface>>
        +openUdpSocket(options) Promise~UdpSocket~
        +httpRequest(request) Promise~HttpResponse~
    }
    class UdpSocket {
        <<interface>>
        +send(data, port, address) Promise~void~
        +onMessage(listener) function
        +close() void
    }
    class Clock {
        <<interface>>
        +nowMs() number
    }
    class PortMappingError {
        +code PortMappingErrorCode
        +natProtocol NatProtocol optional
        +protocolCode number or string optional
        +retryAfterSeconds number optional
        +cause unknown optional
    }

    ProtocolClient ..> GatewayTarget : takes
    ProtocolClient ..> MappingRequest : takes
    ProtocolClient ..> PortMapping : returns
    ProtocolClient ..> CallOptions : takes
    ProtocolClient ..> PortMappingError : throws
    ProtocolClient --> NetworkTransport : injected
    ProtocolClient --> Clock : injected
    PortMapping --> GatewayTarget
    NetworkTransport ..> UdpSocket : opens
```

## Types (`src/types/`)

All fields are `readonly`. All values are strings, numbers, booleans, or plain objects of those, so `JSON.stringify` and `JSON.parse` round-trip a `PortMapping` exactly.

```ts
export type TransportProtocol = 'TCP' | 'UDP';
export type NatProtocol = 'pcp' | 'nat-pmp' | 'upnp';

/** The local interface and the gateway reached through it. */
export interface GatewayTarget {
  readonly interfaceAddress: string; // local IPv4 or IPv6 address, also the internal client address
  readonly gatewayAddress: string;
}

export interface MappingRequest {
  readonly internalPort: number; // 1 to 65535
  readonly externalPort?: number; // 1 to 65535, omitted means gateway picks
  readonly protocol: TransportProtocol;
  readonly lifetimeSeconds: number; // positive integer up to 4294967295
  readonly description?: string; // used where the protocol has a label (UPnP)
}

export interface PortMapping {
  readonly id: string;
  readonly natProtocol: NatProtocol;
  readonly target: GatewayTarget;
  readonly protocol: TransportProtocol;
  readonly internalPort: number;
  readonly externalPort: number; // what the gateway actually granted
  readonly externalAddress?: string; // when the gateway reports it
  readonly lifetimeSeconds: number; // what the gateway actually granted
  readonly createdAtMs: number; // epoch milliseconds from Clock
  readonly expiresAtMs: number; // createdAtMs + lifetimeSeconds * 1000
  readonly description?: string;
  readonly protocolData?: Readonly<Record<string, string>>; // protocol state, for example the PCP nonce
}
```

Notes on the shape:

- **Units are in the names** (`lifetimeSeconds`, `createdAtMs`) so no field needs a comment to be read correctly.
- **`externalPort` is optional on the request**, not a magic `0`. Clients translate to the wire value. A gateway may grant a different port or lifetime than requested, so `PortMapping` always holds the granted values.
- **`id` is derived, not random**: `natProtocol`, gateway address, transport protocol, and external port identify a mapping on a gateway. A deterministic id lets crash recovery match a stored mapping to what the gateway reports. A pure `createMappingId()` function builds it.
- **`protocolData`** carries state a protocol needs to renew or delete later that the neutral fields cannot express. PCP needs its 96-bit mapping nonce, stored as a hex string. NAT-PMP and UPnP leave it empty.
- **`target` is stored on the mapping**, so `renewMapping` and `removeMapping` need only the mapping.
- **Lifetime 0 is not accepted** on a request. PCP and NAT-PMP use it to mean delete, and a UPnP lease of 0 is a permanent mapping that would leak after a crash. Removal goes through `removeMapping`, and leases are always renewed by `PortManager`.

### Request validation

`validateMappingRequest(request)` is a shared pure function that every client calls first. It throws `PortMappingError` with code `INVALID_ARGUMENT` for out-of-range or non-integer ports and lifetimes, so the three clients cannot disagree about what is valid.

## Interfaces

### `ProtocolClient` (`src/protocols/protocol-client.ts`)

```ts
export interface CallOptions {
  readonly signal?: AbortSignal;
}

export interface ProtocolClient {
  readonly natProtocol: NatProtocol;

  /** Resolves true if the gateway answers this protocol, false if it does not. */
  probe(target: GatewayTarget, options?: CallOptions): Promise<boolean>;

  addMapping(
    target: GatewayTarget,
    request: MappingRequest,
    options?: CallOptions,
  ): Promise<PortMapping>;

  /** Extends the lease. Returns the updated mapping, which may have a different granted lifetime. */
  renewMapping(mapping: PortMapping, options?: CallOptions): Promise<PortMapping>;

  removeMapping(mapping: PortMapping, options?: CallOptions): Promise<void>;

  /** Only protocols that can enumerate implement this. UPnP can. PCP and NAT-PMP cannot. */
  listMappings?(target: GatewayTarget, options?: CallOptions): Promise<readonly PortMapping[]>;
}
```

Behavior contract:

- `probe` resolves `false` when the gateway does not answer or answers with an unsupported version. It rejects only for abort, invalid input, or a local transport failure, so a probe across several protocols never aborts early because one gateway is silent.
- `addMapping` and `renewMapping` reject with a `PortMappingError` on any gateway-reported failure. They never resolve with a failed mapping.
- `removeMapping` resolves when the mapping is gone. Removing a mapping that is already gone is success, since the caller wanted it removed.
- `renewMapping` is separate from `addMapping` because the wire operations differ: PCP must resend the original nonce, and UPnP re-adds the same entry.
- Retry and timeout schedules are internal to each client (RFC 6886 and RFC 6887 define them). The only caller control is `signal`.

Changes from the placeholder interface, which is being discarded: `removeMapping` now returns `void` and throws instead of returning a `boolean`, `renewMapping` and `natProtocol` are new, the inline parameter object is now the named `MappingRequest`, and `lifetime` is named `lifetimeSeconds`.

### `NetworkTransport` and `UdpSocket` (`src/network/transport.ts`)

```ts
export interface UdpMessage {
  readonly data: Uint8Array;
  readonly address: string;
  readonly port: number;
}

export interface UdpSocketOptions {
  readonly localAddress: string; // bind to this interface address
  readonly localPort?: number; // omitted means ephemeral
  readonly multicastTtl?: number; // 1 to 255. When set, outgoing multicast uses localAddress and this TTL
}

export interface UdpSocket {
  send(data: Uint8Array, port: number, address: string): Promise<void>;
  /** Returns a function that removes the listener. */
  onMessage(listener: (message: UdpMessage) => void): () => void;
  close(): void;
}

export interface HttpRequest {
  readonly method: 'GET' | 'POST';
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly localAddress?: string; // source interface for multihomed hosts
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number; // limit for the whole request, the transport supplies a default
}

export interface HttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface NetworkTransport {
  openUdpSocket(options: UdpSocketOptions): Promise<UdpSocket>;
  httpRequest(request: HttpRequest): Promise<HttpResponse>;
}
```

Why this differs from the placeholder:

- The placeholder had one global `onUdpMessage` callback and no way to bind to an interface. PCP and NAT-PMP must send from the specific interface address (PCP puts that address inside the packet), and a host can have several interfaces. A socket per interface is opened through `openUdpSocket`, and its owner closes it.
- The placeholder used the DOM `fetch` types (`RequestInit`, `Response`). Those are not in the ES2022 lib this project uses, and `fetch` cannot bind to a local interface address. Plain data types are easier to fake and let the real implementation use `node:http` with `localAddress`.
- `Uint8Array` is used instead of `Buffer`. A `Buffer` is a `Uint8Array`, so the Node implementation passes straight through.
- Multicast group membership (for gateway announcements) is not included. It can be added to `UdpSocketOptions` later without breaking anything, and UPnP discovery works with unicast replies to a bound socket.

A request-and-response helper (send, wait for a matching reply, retry on the protocol schedule) will be shared by NAT-PMP and PCP. It belongs in the NAT-PMP feature, where it first has a caller.

### `Clock` (`src/time/clock.ts`)

```ts
export interface Clock {
  nowMs(): number;
}
```

`createdAtMs` and `expiresAtMs` come from an injected `Clock`, so renewal and expiry logic can be tested with a fake that the test advances by hand. A `systemClock` default (`Date.now()`) is exported. Timers are abstracted by a `Scheduler` (`setTimeout(callback, delayMs)` returning a cancel function, with a `systemScheduler` default), which arrived with the NAT-PMP client. `createdAtMs` is when the current lease was granted and is refreshed on renewal.

## Errors (`src/errors/`)

One class, `PortMappingError`, with a stable `code`:

| Code                   | Meaning                                                                            |
| ---------------------- | ---------------------------------------------------------------------------------- |
| `INVALID_ARGUMENT`     | The caller passed an out-of-range port, lifetime, or address                       |
| `ABORTED`              | The `AbortSignal` fired. `cause` is the signal reason                              |
| `NETWORK_TIMEOUT`      | No usable reply within the protocol retry schedule                                 |
| `NETWORK_ERROR`        | A local socket or HTTP failure (unreachable, refused, reset)                       |
| `INVALID_RESPONSE`     | The gateway replied with something malformed, mismatched, or from the wrong source |
| `UNSUPPORTED_PROTOCOL` | The gateway does not support this protocol or version                              |
| `PERMISSION_DENIED`    | The gateway refused the request as unauthorized                                    |
| `PORT_IN_USE`          | The requested external port is held by another mapping                             |
| `QUOTA_EXCEEDED`       | The gateway is out of resources or the client hit its mapping limit                |
| `ROUTER_ERROR`         | Any other failure the gateway reported. The raw code is in `protocolCode`          |

```ts
export interface PortMappingErrorOptions {
  readonly cause?: unknown;
  readonly natProtocol?: NatProtocol;
  readonly protocolCode?: number | string; // raw PCP, NAT-PMP, or UPnP code, for diagnostics
  readonly retryAfterSeconds?: number; // how long the gateway says the failure will persist (PCP error lifetime), a hold-down for retries
}

export class PortMappingError extends Error {
  readonly code: PortMappingErrorCode;
  readonly natProtocol?: NatProtocol;
  readonly protocolCode?: number | string;
  readonly retryAfterSeconds?: number;
  constructor(code: PortMappingErrorCode, message: string, options?: PortMappingErrorOptions);
}
```

Changes from the placeholder: `cause` goes through `super(message, { cause })` so it is the standard `Error.cause`, not a shadowing property. The raw protocol code is kept next to the unified code, so nothing is lost when mapping many protocol codes to few. Each protocol feature owns its own table mapping wire codes to these codes.

The code set becomes a `const` object plus a union type rather than a TypeScript `enum`. This avoids enum runtime quirks and works under `verbatimModuleSyntax` and type-stripping tools.

## Module layout

```text
src/
  index.ts                     public exports only
  types/
    gateway.ts                 GatewayTarget
    mapping.ts                 TransportProtocol, NatProtocol, MappingRequest, PortMapping
    mapping-id.ts              createMappingId
    validation.ts              validateMappingRequest
  errors/
    port-mapping-error.ts      PortMappingError, PortMappingErrorCode
  network/
    transport.ts               NetworkTransport, UdpSocket, HttpRequest, HttpResponse
  protocols/
    protocol-client.ts         ProtocolClient, CallOptions
  time/
    clock.ts                   Clock, systemClock
test/
  doubles/
    fake-udp-socket.ts         records sends, lets a test push inbound messages
    fake-network-transport.ts  hands out fake sockets, scripted HTTP responses
    fake-clock.ts              manually advanced clock
  *.test.ts
```

Relative imports use the `.js` extension, per `NodeNext`. Everything a consumer needs is re-exported from `src/index.ts`. Test doubles live in `test/` and are not published.

## Test plan

Run with `npm test` (unit only):

- `PortMappingError`: sets `name`, `code`, `natProtocol`, `protocolCode`, `retryAfterSeconds`; `cause` is the standard `Error.cause`; passes `instanceof Error` and `instanceof PortMappingError`.
- `createMappingId`: deterministic, differs when any identifying field differs, same for equal inputs.
- `validateMappingRequest`: accepts boundary values (ports 1 and 65535, lifetime 1 and 4294967295). Rejects port 0, 65536, fractions, `NaN`, lifetime 0, negative, and over 32 bits. Always throws `INVALID_ARGUMENT`.
- `PortMapping` JSON round trip: `JSON.parse(JSON.stringify(m))` deep-equals `m`.
- Type-level checks with Vitest `expectTypeOf` that the interfaces have the intended shape, so an accidental signature change fails a test.
- The test doubles themselves: the fake socket records sends and delivers pushed messages to listeners and honors the unsubscribe function, the fake clock advances only when told, and the fake transport returns scripted HTTP responses in order. They are test infrastructure for every later feature, so they are worth testing once.
- The existing `packaging.test.ts` keeps guarding the publishing metadata.

## Decisions (all approved as recommended)

1. **Single `NetworkTransport` facade with `openUdpSocket` and `httpRequest`**, as above, versus separate UDP and HTTP injection points. Recommended: the facade, since it keeps one constructor argument per client and matches the architecture document.
2. **Plain-data HTTP types instead of `fetch` types.** Recommended, for local-interface binding and no DOM lib.
3. **Derived `id`** instead of a random UUID. Recommended, for crash recovery matching.
4. **`const` object plus union instead of `enum`** for error codes. Recommended.
5. **`INVALID_ARGUMENT` as a `PortMappingError` code** instead of throwing `RangeError` and `TypeError`. Recommended so callers catch one type, but the alternative is more conventional for pure programmer errors.
6. **Lifetime 0 rejected** on requests. Recommended, to prevent permanent UPnP leases.
7. **Should the test doubles be published** under a subpath such as `@azhrei/node-port-mapper/testing`, so library consumers can unit test code that uses `PortManager`? Recommended: not yet. Decide when `PortManager` exists and its consumer-facing shape is known.
8. **IPv6.** All addresses are strings and nothing here blocks IPv6, but PCP and NAT-PMP behavior over IPv6 differs (PCP supports it, NAT-PMP is IPv4 only). Recommended: keep the types address-family neutral, and let each protocol feature state what it supports.

## Implementation notes

Details settled while building that the design above did not spell out:

- `PortMappingError` declares `natProtocol`, `protocolCode`, and `retryAfterSeconds` with `declare`. Plain optional class fields are created as `undefined` under ES2022 class-field semantics, which would break the `exactOptionalPropertyTypes` meaning of absent. With `declare` they exist only when given.
- `createMappingId` takes a `MappingIdParts` object and produces `natProtocol/gatewayAddress/protocol/externalPort`, for example `pcp/192.168.1.1/TCP/8080`. The gateway address is lower-cased so IPv6 case differences do not change the id. This format is persisted by `MappingMemento`, so changing it needs a migration.
- The `expectTypeOf` checks do nothing at runtime. They are enforced by `npm run typecheck`, which covers `test/`, so run that alongside `npm test`.
- `FakeUdpSocket` rejects sends after `close()`, and `FakeNetworkTransport` rejects an HTTP request that has no scripted response. Both are deliberate so later tests notice use-after-close and missing scripts.

## Out of scope and next features

The remaining features are tracked in `architecture.md`: a CI workflow, the Node transport implementation, NAT-PMP, PCP, UPnP, and `PortManager` with `MappingMemento`.
