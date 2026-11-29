# NAT-PMP client

Status: **draft for owner review. No code has been written for this feature.**

`NatPmpClient` is the first real `ProtocolClient`. It implements NAT-PMP ([RFC 6886](https://www.rfc-editor.org/rfc/rfc6886)) on top of the injected `NetworkTransport`, `Clock`, and a new injected `Scheduler`. It is the simplest of the three protocols, so it also proves out the shared pieces PCP will reuse: the UDP request and retry helper and the test doubles.

## Goals

- Probe a gateway, create, renew, and remove UDP and TCP mappings, and read the gateway external address.
- Follow the RFC retry schedule and response validation rules.
- Be fully unit-testable with no sockets and no real time.
- Translate every gateway result code into the unified `PortMappingError` codes from `core-types-and-interfaces.md`.

## Non-goals

- **Finding the gateway address.** Callers pass a `GatewayTarget`. Discovery is a separate concern.
- **Listening for multicast announcements** (public address changes, sent to 224.0.0.1 port 5350). That needs multicast support in `UdpSocketOptions`, which can be added later without breaking anything.
- **Deciding what to do after a gateway reset.** This feature supplies the detection helper. The recovery policy belongs to `PortManager`.
- **The real network transport.** Tests here use fakes. A loopback fake gateway for owner-run end-to-end tests belongs to the Node transport feature.

## Protocol summary

NAT-PMP is binary over UDP. The client sends to the gateway on port 5351 and every packet starts with a version byte (always 0) and an opcode byte. Opcodes 0 to 127 are requests and a response adds 128 to the request opcode. Numbers are big-endian.

| Packet                   | Size | Layout (byte offsets)                                                                                                                             |
| ------------------------ | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public address request   | 2    | 0 version (0), 1 opcode (0)                                                                                                                       |
| Public address response  | 12   | 0 version, 1 opcode (128), 2-3 result code, 4-7 epoch seconds, 8-11 IPv4 address                                                                  |
| Map request (UDP or TCP) | 12   | 0 version, 1 opcode (1 UDP, 2 TCP), 2-3 reserved (0), 4-5 internal port, 6-7 suggested external port, 8-11 lifetime seconds                       |
| Map response             | 16   | 0 version, 1 opcode (129 UDP, 130 TCP), 2-3 result code, 4-7 epoch seconds, 8-9 internal port, 10-11 mapped external port, 12-15 lifetime seconds |

Semantics that shape the client:

- **One mapping per internal port.** A gateway keeps at most one mapping per client address, transport protocol, and internal port. A new request for the same internal port changes that mapping instead of adding a second one.
- **The external port is a suggestion.** A suggested port of 0 means no preference. The gateway may grant a different port, and it may grant a shorter lifetime than requested. Both are success.
- **Delete** is a map request with lifetime 0 and suggested external port 0. Deleting a mapping that does not exist succeeds. (An internal port of 0 deletes all of the client mappings for that protocol. This client does not expose that.)
- **Renewal** is the same map request again. The RFC recommends renewing at half the lifetime. A renewal that the gateway answers with a different external port means the old mapping was lost.
- **Epoch.** Every response carries the gateway seconds-since-start-of-epoch counter. If it goes backwards, or advances more slowly than real time, the gateway has rebooted and lost its mappings.
- **Result codes:** 0 success, 1 unsupported version, 2 not authorized or refused, 3 network failure, 4 out of resources, 5 unsupported opcode.
- **Retries:** send, wait 250 ms, resend and wait 500 ms, doubling each time, for up to 9 attempts. The last wait is 64 seconds, so the full schedule is about 128 seconds.
- **IPv4 only.** NAT-PMP has no IPv6 form.

## Component diagram

```mermaid
classDiagram
    class ProtocolClient {
        <<interface>>
    }
    class NatPmpClient {
        +natProtocol nat-pmp
        +probe(target, options) Promise~boolean~
        +addMapping(target, request, options) Promise~PortMapping~
        +renewMapping(mapping, options) Promise~PortMapping~
        +removeMapping(mapping, options) Promise~void~
        +getExternalAddress(target, options) Promise~string~
    }
    class NatPmpClientOptions {
        +transport NetworkTransport
        +clock Clock
        +scheduler Scheduler
        +gatewayPort number optional
        +retry RetryPolicy optional
        +probeRetry RetryPolicy optional
    }
    class Codec {
        <<module>>
        +encodePublicAddressRequest() Uint8Array
        +encodeMapRequest(fields) Uint8Array
        +decodeResponse(data) NatPmpResponse
    }
    class UdpExchange {
        <<module>>
        +udpExchange(params) Promise~T~
    }
    class RetryPolicy {
        +initialDelayMs number
        +maxAttempts number
    }
    class Scheduler {
        <<interface>>
        +setTimeout(callback, delayMs) function
    }
    class GatewayReset {
        <<module>>
        +detectGatewayReset(previous, current) boolean
    }
    class NetworkTransport {
        <<interface>>
    }
    class Clock {
        <<interface>>
    }

    NatPmpClient ..|> ProtocolClient
    NatPmpClient --> NatPmpClientOptions : configured by
    NatPmpClient --> Codec : encodes and decodes
    NatPmpClient --> UdpExchange : sends and retries
    NatPmpClient --> GatewayReset : records epoch for
    NatPmpClientOptions --> NetworkTransport
    NatPmpClientOptions --> Clock
    NatPmpClientOptions --> Scheduler
    NatPmpClientOptions --> RetryPolicy
    UdpExchange --> RetryPolicy
    UdpExchange --> Scheduler
```

## Adding a mapping

```mermaid
sequenceDiagram
    participant Caller
    participant Client as NatPmpClient
    participant Transport as NetworkTransport
    participant Socket as UdpSocket
    participant Gateway

    Caller->>Client: addMapping(target, request)
    Client->>Client: validate request and check both addresses are IPv4
    Client->>Transport: openUdpSocket(interface address)
    Transport-->>Client: socket
    loop up to 9 attempts, wait doubles from 250 ms
        Client->>Socket: send map request to gateway port 5351
        Socket->>Gateway: map request
        alt reply accepted before the wait ends
            Gateway-->>Socket: map response
            Socket-->>Client: datagram
        else wait ends with no accepted reply
            Client->>Client: next attempt
        end
    end
    Client->>Client: result code 0 means success, otherwise throw PortMappingError
    Client->>Socket: public address request using the short probe schedule
    Socket-->>Client: external address, or nothing and it is left out
    Client->>Socket: close
    Client-->>Caller: PortMapping
```

## New shared pieces

### `Scheduler` (`src/time/scheduler.ts`)

```ts
export interface Scheduler {
  /** Runs the callback once after delayMs. Returns a function that cancels it. */
  setTimeout(callback: () => void, delayMs: number): () => void;
}
export const systemScheduler: Scheduler; // wraps the global setTimeout and clearTimeout
```

Retries need timers, so they are injected like everything else. `FakeClock` in `test/doubles/` will implement both `Clock` and `Scheduler`: advancing it fires due timers in order, and an `advanceMsAsync(ms)` variant also lets pending promise continuations run, so a test can step through a 250, 500, 1000 ms retry sequence deterministically.

### `udpExchange` (`src/network/udp-exchange.ts`)

```ts
export interface RetryPolicy {
  readonly initialDelayMs: number; // wait after the first send, doubled after each attempt
  readonly maxAttempts: number;
}

export interface UdpExchangeParams<T> {
  readonly socket: UdpSocket;
  readonly request: Uint8Array;
  readonly port: number;
  readonly address: string;
  readonly retry: RetryPolicy;
  readonly scheduler: Scheduler;
  readonly signal?: AbortSignal;
  /** Called for each inbound datagram. Return a value if it answers the request, or undefined to ignore it. May throw PortMappingError to fail the exchange. */
  readonly accept: (message: UdpMessage) => T | undefined;
}

export function udpExchange<T>(params: UdpExchangeParams<T>): Promise<T>;
```

Behavior: subscribes to the socket before the first send so no reply is missed, then sends and waits `initialDelayMs`, resends and waits double, and so on. It resolves with the first value `accept` returns. It rejects with `NETWORK_TIMEOUT` after the last wait, `NETWORK_ERROR` if a send fails (original error as `cause`), `ABORTED` if the signal fires (and without sending at all if it is already aborted), or whatever `PortMappingError` `accept` throws. It always unsubscribes and cancels its timer before settling. `RetryPolicy` will gain optional fields (jitter, a delay cap) when PCP is designed, since PCP uses a similar doubling schedule with different parameters. Adding optional fields breaks nothing.

## `NatPmpClient` behavior (`src/protocols/nat-pmp/`)

```ts
export interface NatPmpClientOptions {
  readonly transport: NetworkTransport;
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  readonly gatewayPort?: number; // default 5351, overridable so tests and local gateways can use another port
  readonly retry?: RetryPolicy; // default { initialDelayMs: 250, maxAttempts: 9 }
  readonly probeRetry?: RetryPolicy; // default { initialDelayMs: 250, maxAttempts: 4 }, about 3.75 seconds in total
}
```

Each operation opens its own UDP socket bound to `target.interfaceAddress` on an ephemeral port and closes it in a `finally`. The client keeps no state between calls.

An inbound datagram is **accepted** only if it comes from the gateway address and gateway port, has version 0, and has the opcode expected for the request (and, for a successful map response, the internal port that was requested). Anything else is ignored and the wait continues. A datagram that passes those checks but has the wrong length for its type is a broken gateway, and it fails the call with `INVALID_RESPONSE` (decision 4). A response with a non-zero result code is accepted at any length of 8 bytes or more, since error responses may carry no body.

| Method               | What it does                                                                                                                                                                                                                                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `probe`              | Sends a public address request using `probeRetry`. Resolves `true` for a valid reply with any result code except 1, `false` for no reply, result code 1, or a non-IPv4 address. Rejects only for abort or a local transport failure.                                                                               |
| `addMapping`         | Validates the request with `validateMappingRequest`, requires IPv4 addresses (else `UNSUPPORTED_PROTOCOL`), sends a map request with the suggested external port (or 0) and the requested lifetime, and builds the `PortMapping` from the granted values. Then makes a best-effort public address request (below). |
| `renewMapping`       | Sends the same map request using the mapping's internal port, granted external port as the suggestion, and granted lifetime. Returns a new `PortMapping` with a fresh `createdAtMs`, `expiresAtMs`, and epoch. If the gateway grants a different external port, the returned mapping simply has that port.         |
| `removeMapping`      | Sends a map request with lifetime 0 and external port 0 for the mapping's internal port. Resolves on result code 0, which includes mappings that were already gone.                                                                                                                                                |
| `getExternalAddress` | Public method on `NatPmpClient` only, not on `ProtocolClient`. Sends a public address request using `retry` and returns the IPv4 address string.                                                                                                                                                                   |
| `listMappings`       | Not implemented. NAT-PMP cannot enumerate mappings, so the optional method is absent.                                                                                                                                                                                                                              |

The `PortMapping` that `addMapping` and `renewMapping` return has:

- `natProtocol: 'nat-pmp'`, `target`, `protocol`, `internalPort`, the granted `externalPort` and `lifetimeSeconds`, and `id` from `createMappingId`.
- `createdAtMs` from `Clock` when the accepted reply arrives, and `expiresAtMs` as `createdAtMs + lifetimeSeconds * 1000`. The receive time can be later than when the gateway started the lease by the retry delay, which is harmless because `PortManager` renews at half the lifetime.
- `externalAddress` when the best-effort public address request succeeded. That request uses `probeRetry`, because the gateway has just answered. If it fails for any reason, including an abort, the error is swallowed and the field is left out, because throwing after the mapping already exists would leak it. The caller still receives the mapping and can remove it.
- `protocolData: { gatewayEpochSeconds: '<decimal string>' }` from the reply.
- `description` is ignored, since NAT-PMP has no label field.

### Result code mapping

| NAT-PMP code | Meaning                  | `PortMappingErrorCode` |
| ------------ | ------------------------ | ---------------------- |
| 1            | Unsupported version      | `UNSUPPORTED_PROTOCOL` |
| 2            | Not authorized / refused | `PERMISSION_DENIED`    |
| 3            | Network failure          | `ROUTER_ERROR`         |
| 4            | Out of resources         | `QUOTA_EXCEEDED`       |
| 5            | Unsupported opcode       | `UNSUPPORTED_PROTOCOL` |
| other        | Unknown                  | `ROUTER_ERROR`         |

Every error carries `natProtocol: 'nat-pmp'` and the raw number in `protocolCode`. `PORT_IN_USE` is never produced, because a NAT-PMP gateway answers a taken port by granting a different one.

### Gateway reset detection (`gateway-reset.ts`)

```ts
export interface EpochObservation {
  readonly epochSeconds: number; // from the gateway
  readonly observedAtMs: number; // local Clock time when it was received
}

export function epochObservationOf(mapping: PortMapping): EpochObservation | undefined;
export function detectGatewayReset(previous: EpochObservation, current: EpochObservation): boolean;
```

`detectGatewayReset` returns true when the epoch went backwards, or advanced noticeably less than the local clock did over the same interval, following RFC 6886 section 3.6. `epochObservationOf` reads `protocolData.gatewayEpochSeconds` and `createdAtMs` back from a stored mapping, so `PortManager` can compare any two observations of the same gateway, including across a restart. The exact tolerance constants must be taken from the RFC text (see "Items to verify").

## Module layout

```text
src/
  time/scheduler.ts                  Scheduler, systemScheduler
  network/udp-exchange.ts            RetryPolicy, udpExchange
  protocols/nat-pmp/
    codec.ts                         packet encode and decode
    result-codes.ts                  result code to PortMappingError
    gateway-reset.ts                 EpochObservation, detectGatewayReset
    nat-pmp-client.ts                NatPmpClient, NatPmpClientOptions
test/
  doubles/fake-clock.ts              also implements Scheduler
  nat-pmp-codec.test.ts
  udp-exchange.test.ts
  nat-pmp-client.test.ts
  gateway-reset.test.ts
```

`src/index.ts` additionally exports `NatPmpClient`, `NatPmpClientOptions`, `RetryPolicy`, `Scheduler`, `systemScheduler`, `EpochObservation`, `detectGatewayReset`, and `epochObservationOf`. `udpExchange` stays internal until a second consumer needs it public.

## Test plan

All with `npm test`, using `FakeNetworkTransport`, `FakeUdpSocket`, and `FakeClock`:

- **Codec:** each request encodes to the exact bytes in the table above (UDP and TCP, port 0, maximum lifetime). Each response decodes from hand-built bytes. Wrong length, wrong version, and unknown opcode are rejected, and error responses of 8 bytes decode.
- **`udpExchange`:** sends at 0, 250, 750, 1750 ms for the 250 ms schedule. A matching reply resolves immediately and stops the retries. An ignored datagram does not stop the wait. Exhaustion rejects with `NETWORK_TIMEOUT` after the exact total time. A failing send rejects with `NETWORK_ERROR` and the cause. An abort rejects with `ABORTED` and sends nothing if already aborted. The listener and timer are always released.
- **`NatPmpClient`** against a scripted gateway on the fake socket: successful add with a different granted port and lifetime, refusal for each result code with the right error code, retries and timeout, ignored replies from the wrong address, wrong port, wrong opcode, and mismatched internal port, malformed reply failing with `INVALID_RESPONSE`, `probe` true and false cases and its shorter schedule, `renewMapping` request contents and a changed-port result, `removeMapping` request bytes and its success on an already-gone mapping, best-effort address handling including failure and abort, IPv6 rejection, the socket always closed, and the socket bound to the interface address.
- **Reset detection:** backwards epoch, normal progress, slow progress, and the tolerance boundaries.
- **Types:** `expectTypeOf` checks that `NatPmpClient` satisfies `ProtocolClient` and has no `listMappings`.

Owner-run end-to-end tests against a loopback fake gateway are not part of this feature.

## Changes to other documents on approval

- `core-types-and-interfaces.md`: the Clock section says timers arrive with `PortManager`. It will instead say the `Scheduler` arrives with the NAT-PMP client. It will also state that `createdAtMs` is when the current lease was granted and is refreshed on renewal.
- `architecture.md`: add `Clock` and `Scheduler` to the component diagram, and mark this feature built.
- `README.md`: add a `NatPmpClient` usage example.

## Decisions for review

1. **Socket lifetime.** One socket per operation, opened and closed inside the call, which keeps the client stateless and makes response correlation safe. The alternative is a long-lived socket per interface. Recommended: per operation.
2. **Probe schedule.** Four attempts, about 3.75 seconds, configurable, instead of the RFC full schedule of about 128 seconds, which is too slow for discovery across several protocols. Recommended.
3. **External address in `addMapping`.** Best-effort extra request, with errors swallowed, plus a public `getExternalAddress` method on `NatPmpClient` only. The alternatives are to leave `externalAddress` out entirely or to fail when it cannot be read. Recommended: best-effort.
4. **Malformed but matching replies** fail with `INVALID_RESPONSE` immediately, instead of being ignored until timeout. Recommended, so a broken gateway is reported as such rather than as a silent timeout.
5. **Ship `detectGatewayReset` and `epochObservationOf` here,** with the recovery policy left to `PortManager`. Recommended, since the epoch is NAT-PMP specific.
6. **Inject a `Scheduler`** instead of using Vitest fake timers or global timers. Recommended, for consistency with strict dependency injection and no global patching.
7. **`createdAtMs` is the time the reply was received** and is refreshed by `renewMapping`. Recommended.
8. **Renewal reuses the granted external port and lifetime** from the mapping, since the original requested lifetime is not stored. Recommended.
9. **IPv6:** `probe` resolves `false` and every other call rejects with `UNSUPPORTED_PROTOCOL`. Recommended.
10. **Multicast announcements deferred** to a later feature. Recommended.

## Items to verify before coding

I could not retrieve the RFC text in this session (the page fetch needed an approval nobody answered), so these details come from my knowledge of RFC 6886, cross-checked against search snippets for the retry schedule (250 ms, doubling, 9 attempts), the result codes, port 5351, delete semantics, and the 224.0.0.1 announcement address. Check these against the RFC itself before writing the codec and reset helper:

- The exact layout of the unsupported-version response, including erratum 3618 against section 3.5.
- The exact reset-detection formula and tolerances in section 3.6.
- Whether error responses to map requests always carry the full 16 bytes.

## References

- RFC 6886, NAT Port Mapping Protocol: https://www.rfc-editor.org/rfc/rfc6886
- RFC 6886 errata: https://www.rfc-editor.org/errata/rfc6886
