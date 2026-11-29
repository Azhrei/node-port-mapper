# PCP client

Status: **draft for owner review. No code has been written for this feature.**

This feature adds `PcpClient`, an implementation of `ProtocolClient` for the Port Control Protocol (RFC 6887) over the injected `NetworkTransport`. PCP is the successor to NAT-PMP. It adds IPv6, a per-mapping nonce, explicit client address checking, and result codes that describe much more precisely why a request failed.

## Goals

- `probe`, `addMapping`, `renewMapping`, and `removeMapping` for TCP and UDP mappings (the MAP opcode), over IPv4 and IPv6.
- Detect that the gateway lost its state (epoch time check) so the manager can recreate mappings.
- Map every PCP result code to the library error codes while keeping the raw code in `protocolCode`.
- Reuse `udpExchange`, `Scheduler`, `Clock`, and `FakeClock` from the NAT-PMP feature, extended with the jittered, capped retry schedule that PCP specifies.
- Keep everything needed to renew or delete a mapping later (the nonce) in the JSON-safe `PortMapping`, so a restarted process can still manage mappings it made before a crash.

## Non-goals

- The PEER opcode (mappings for outbound flows) and the options THIRD_PARTY, PREFER_FAILURE, and FILTER. None is needed to open an inbound port. A request that would need them is not offered.
- Multicast ANNOUNCE listening on port 5350. Gateway restarts are detected from the epoch time in ordinary replies, and the manager renews at half the lifetime anyway. Listening can be added later as an optimization.
- Link-local IPv6 gateways that need a zone identifier (for example `fe80::1%eth0`). Such addresses are rejected with `UNSUPPORTED_PROTOCOL` for now. Global and unique local IPv6 addresses work.
- Deleting every mapping of the client at once (protocol 0, port 0, lifetime 0). It is a useful recovery tool and may be added to `PortManager` later.

## Protocol summary (RFC 6887)

All integers are big-endian. The gateway listens on UDP port 5351. Version is 2. Addresses are always 16 bytes, with IPv4 written as an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`).

| Message         | Size     | Layout                                                                                                             |
| --------------- | -------- | ------------------------------------------------------------------------------------------------------------------ |
| Request header  | 24 bytes | version (1), R bit and opcode (1), reserved (2), requested lifetime (4), client IP address (16)                    |
| Response header | 24 bytes | version (1), R bit and opcode (1), reserved (1), result code (1), lifetime (4), epoch time (4), reserved (12)      |
| MAP data        | 36 bytes | nonce (12), protocol (1), reserved (3), internal port (2), suggested external port (2), suggested external IP (16) |
| MAP request     | 60 bytes | request header with opcode 1, then MAP data                                                                        |
| MAP response    | 60 bytes | response header with opcode 1 and the R bit set, then MAP data holding the assigned external port and IP           |
| ANNOUNCE        | 24 bytes | request header with opcode 0 and no data. The response has the same size                                           |

- **Protocol numbers** in MAP data are IANA numbers: 6 for TCP and 17 for UDP.
- **Nonce:** 96 random bits chosen by the client for each mapping. A renewal or delete must carry the same nonce, protocol, and internal port, or the gateway treats it as a different mapping.
- **Client IP address** must be the source address of the packet. If the gateway sees a different source (a NAT sits in between), it answers `ADDRESS_MISMATCH`.
- **Delete:** a MAP request with lifetime 0 and the same nonce, protocol, and internal port. The suggested external port and address are ignored.
- **Lifetime:** the gateway may grant less or more than requested. Clients renew at half the granted lifetime.
- **Packet limits:** a PCP packet is a multiple of 4 bytes and at most 1100 bytes.

### Result codes

| Code | Name                    | Library error code                                             |
| ---- | ----------------------- | -------------------------------------------------------------- |
| 0    | SUCCESS                 |                                                                |
| 1    | UNSUPP_VERSION          | `UNSUPPORTED_PROTOCOL`                                         |
| 2    | NOT_AUTHORIZED          | `PERMISSION_DENIED`                                            |
| 3    | MALFORMED_REQUEST       | `ROUTER_ERROR` (it means this client sent a bad packet)        |
| 4    | UNSUPP_OPCODE           | `UNSUPPORTED_PROTOCOL`                                         |
| 5    | UNSUPP_OPTION           | `UNSUPPORTED_PROTOCOL`                                         |
| 6    | MALFORMED_OPTION        | `ROUTER_ERROR`                                                 |
| 7    | NETWORK_FAILURE         | `ROUTER_ERROR`                                                 |
| 8    | NO_RESOURCES            | `QUOTA_EXCEEDED`                                               |
| 9    | UNSUPP_PROTOCOL         | `UNSUPPORTED_PROTOCOL`                                         |
| 10   | USER_EX_QUOTA           | `QUOTA_EXCEEDED`                                               |
| 11   | CANNOT_PROVIDE_EXTERNAL | `PORT_IN_USE`                                                  |
| 12   | ADDRESS_MISMATCH        | `ROUTER_ERROR` (message says a NAT sits in front of this host) |
| 13   | EXCESSIVE_REMOTE_PEERS  | `QUOTA_EXCEEDED`                                               |

A table of this shape lives in `result-codes.ts`, next to the one for NAT-PMP. An unknown code maps to `ROUTER_ERROR`.

### Retransmission

The RFC specifies an initial retransmission time (IRT) of 3 seconds, a doubling wait capped at 1024 seconds (MRT), and random jitter of plus or minus 10 percent on every wait, with no maximum count. This feature changes `RetryPolicy` and `udpExchange` in two ways, which also benefit later callers:

- `RetryPolicy` gains optional `maxDelayMs` (the cap) and `jitter` (a fraction, for example 0.1).
- `udpExchange` gains an optional `random` source used only for jitter. Without jitter nothing changes, so NAT-PMP is untouched.

Each wait is `min(initial * 2^i, maxDelayMs)` times `1 + jitter * (2u - 1)` for a random `u` in `[0, 1)`. The RFC compounds the jitter on the previous wait. Applying it independently to each wait has the same purpose, which is to avoid synchronized retries, and is simpler to test.

Defaults: mapping requests use 3 seconds initial, 5 attempts, jitter 0.1 (about 93 seconds in total). The RFC has no limit, but a caller needs an answer. `probe` uses a shorter schedule, 1 second initial and 3 attempts (about 7 seconds). A local gateway answers in milliseconds, so the RFC schedule is far too slow for discovery. Both are options on the client.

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
    }
    class PcpClient {
        natProtocol pcp
    }
    class RandomSource {
        <<interface>>
        bytes(length)
    }
    class NetworkTransport {
        <<interface>>
    }
    class Clock {
        <<interface>>
    }
    class Scheduler {
        <<interface>>
    }
    class PcpCodec {
        encodeAnnounce()
        encodeMapRequest(fields)
        decodeResponse(data)
    }
    class IpAddress {
        toPcpBytes(address)
        fromPcpBytes(bytes)
    }
    class ServerReset {
        detectPcpServerReset(previous, current)
        epochObservationOf(mapping)
    }

    PcpClient ..|> ProtocolClient
    PcpClient --> NetworkTransport : injected
    PcpClient --> Clock : injected
    PcpClient --> Scheduler : injected
    PcpClient --> RandomSource : injected for nonces and jitter
    PcpClient --> PcpCodec : uses
    PcpClient --> IpAddress : uses
    PcpClient --> ServerReset : uses
```

## Adding a mapping

```mermaid
sequenceDiagram
    participant Caller
    participant Client as PcpClient
    participant Socket as UdpSocket bound to interface address
    participant Gateway

    Caller->>Client: addMapping(target, request)
    Client->>Client: validate request and addresses and create a 12 byte nonce
    Client->>Socket: open on the interface address
    Client->>Socket: send MAP request with client IP and nonce
    Socket->>Gateway: UDP to port 5351
    loop retry with doubling and jitter until a matching reply
        Gateway-->>Socket: MAP response
        Socket-->>Client: datagram
        Client->>Client: check source and nonce and protocol and internal port
    end
    Client->>Client: result code 0 means success otherwise throw PortMappingError
    Client-->>Caller: PortMapping with nonce and epoch in protocolData
    Client->>Socket: close
```

## Behavior (`src/protocols/pcp/`)

### Matching replies

A reply is accepted only if all of these hold, otherwise it is ignored and the wait continues:

1. It comes from the gateway address and the configured gateway port.
2. It is at least 24 bytes, its length is a multiple of 4, and its version is 2. A version 0 reply is the NAT-PMP form of "unsupported version" and is handled as described under `probe`.
3. The R bit is set and the opcode equals the request opcode.
4. For MAP, it is at least 60 bytes and the nonce, protocol, and internal port equal the request. A short reply of the right opcode and nonce fails the call with `INVALID_RESPONSE` rather than waiting, as in NAT-PMP.

A non-zero result code in a reply that matches (an error reply may be only 24 bytes, and MAP data is echoed where present) fails the call through the table above.

### `probe`

Sends ANNOUNCE (opcode 0). It resolves:

- `true` for a version 2 reply with result code 0, and for any other version 2 reply except UNSUPP_VERSION (the gateway speaks PCP even if it refuses this request).
- `false` when the gateway answers with version 0 or with UNSUPP_VERSION (a NAT-PMP only gateway), when nothing answers within the probe schedule, when a reply is malformed, or when either address is not a valid IP address.
- It rejects only for abort or a local transport failure, as the `ProtocolClient` contract requires.

### `addMapping`

1. `validateMappingRequest`, then check that `interfaceAddress` and `gatewayAddress` are IP addresses of the same family. The mapping is for that interface address.
2. Create a 12 byte nonce from `RandomSource`.
3. Send the MAP request with the requested lifetime, the suggested external port (or 0 when none was requested), and the suggested external address `::` (any).
4. On success build the `PortMapping` as NAT-PMP does: `id` from `createMappingId` using the granted external port, `createdAtMs` is the time the reply arrived, `expiresAtMs` is `createdAtMs + lifetime * 1000`, `externalAddress` comes from the reply (omitted if it is the unspecified address), and the target is copied.
5. `protocolData` carries `nonce` (24 hex characters) and `gatewayEpochSeconds`, so a restarted process can renew or delete the mapping and can detect a gateway restart.

PCP returns the external address in the MAP response, so unlike NAT-PMP there is no extra request.

### `renewMapping` and `removeMapping`

Both reuse the nonce from `protocolData`. A mapping without a valid nonce, or one made by another protocol, is rejected with `INVALID_ARGUMENT`. A renewal asks for the granted external port and lifetime, and the result may have a different port if the gateway lost the old mapping. A delete uses lifetime 0 and succeeds if the gateway reports the mapping already gone (a successful reply).

### Gateway reset detection (`server-reset.ts`)

After a gateway reboot the epoch time restarts, and the gateway no longer holds the mapping. The client keeps C1 (local time of the previous reply) and S1 (its epoch). With the next reply at C2 and epoch S2, the RFC says state was lost if either condition holds:

- `(C2 - C1) + 2 < (S2 - S1) - (S2 - S1) / 16` (the gateway clock ran too fast)
- `(S2 - S1) + 2 < (C2 - C1) - (C2 - C1) / 8` (the gateway clock ran too slow, or the epoch went backwards)

The second condition is the same rule NAT-PMP uses. `detectPcpServerReset` implements both, and the existing `epochObservationOf` already reads `gatewayEpochSeconds` from `protocolData` and now accepts `pcp` as well as `nat-pmp`.

### Addresses (`ip-address.ts`)

Converts between text and the 16 byte wire form. IPv4 becomes `::ffff:a.b.c.d`, and the reverse conversion returns dotted form for IPv4-mapped addresses. IPv6 text is parsed by hand after `node:net` `isIPv6` accepts it (handling `::` and embedded dotted quads), and formatted in the compressed lowercase form. This module has no I/O and is tested exhaustively.

## New shared pieces

- **`RandomSource`** (`src/random/random-source.ts`): `bytes(length: number): Uint8Array`, with `systemRandomSource` using `globalThis.crypto.getRandomValues`. It is injected so tests can pin nonces and jitter. `FakeRandomSource` (in `test/doubles/`) returns scripted bytes.
- **`RetryPolicy` and `udpExchange`** changes described above, with `test/udp-exchange.test.ts` extended.

## Module layout

```
src/
  random/random-source.ts
  protocols/pcp/
    codec.ts            constants, encode and decode
    ip-address.ts       text and 16 byte conversion
    result-codes.ts     result code table and pcpError()
    server-reset.ts     detectPcpServerReset
    pcp-client.ts       PcpClient, PcpClientOptions
test/
  doubles/fake-random-source.ts
  doubles/pcp-packets.ts      hand-built packets, independent of the codec
  pcp-codec.test.ts
  pcp-ip-address.test.ts
  pcp-server-reset.test.ts
  pcp-client.test.ts
```

`src/index.ts` additionally exports `PcpClient`, `PcpClientOptions`, `RandomSource`, `systemRandomSource`, and `detectPcpServerReset`, and `REQUIRED_EXPORTS` in `scripts/package-rules.mjs` gains the runtime ones. `scripts/try-pcp.mjs` mirrors `try-nat-pmp.mjs` for real-world testing.

## Test plan

All with `npm test`, using `FakeNetworkTransport`, `FakeClock`, and `FakeRandomSource`:

- **Codec:** exact bytes for ANNOUNCE and for MAP requests (TCP, UDP, IPv4 as mapped, IPv6, zero and maximum lifetime, delete). Decode of successful and error replies, and rejection of wrong version, wrong length, bad multiple of 4, and unknown opcode.
- **Addresses:** IPv4 and IPv6 round trips, `::` handling in every position, IPv4-mapped output, uppercase input, invalid input.
- **Retry changes:** capped growth, jitter bounds with scripted randomness, and unchanged NAT-PMP behavior.
- **Client** against a scripted gateway: success with a different granted port and lifetime, each result code mapped, retries and timeout, ignored replies (wrong source, wrong nonce, wrong protocol, wrong internal port), short reply failing fast, renew and delete reusing the nonce, missing nonce rejected, probe true and false cases including a version 0 reply, IPv4 and IPv6 targets, mixed families rejected, abort, socket always closed.
- **Reset detection:** both conditions and their boundaries, and a local clock that went backwards.
- **Loopback integration:** `PcpClient` with `NodeNetworkTransport` against a fake gateway on `127.0.0.1`.

## Decisions for review

1. **Scope:** MAP and ANNOUNCE only. PEER and the three options are deferred. Recommended.
2. **IPv6 included,** except zone-qualified link-local addresses. Recommended, since IPv6 pinholes are the main reason to use PCP over NAT-PMP.
3. **Nonce stored in `protocolData`** as hex, so mappings survive a crash. Recommended.
4. **`RandomSource` seam** for nonces and jitter, instead of calling `crypto` directly. Recommended, for the same reason as `Clock` and `Scheduler`.
5. **Retry schedule:** RFC schedule capped at 5 attempts for requests, 1 second and 3 attempts for `probe`, with jitter applied to each wait independently. Recommended.
6. **`probe` uses ANNOUNCE,** and a version 0 reply means "not PCP". Recommended, because ANNOUNCE changes no state on the gateway.
7. **Multicast ANNOUNCE listening deferred.** Recommended.
8. **Result code mapping** as in the table, in particular MALFORMED_REQUEST and ADDRESS_MISMATCH becoming `ROUTER_ERROR` with explanatory messages instead of adding new library error codes. Recommended.
9. **`epochObservationOf` shared** by NAT-PMP and PCP, with a separate `detectPcpServerReset` because PCP checks a second condition. Recommended.

## Items to verify before coding

I wrote this from my knowledge of RFC 6887. The fetch of the RFC text needed an approval that went unanswered in this session, so check these against the RFC before writing the codec:

- The exact field layouts and sizes in the tables above, especially the reserved fields in the response header.
- Whether a delete must carry a zero suggested external port, or whether the field is ignored.
- The two epoch conditions and their constants in the section on client state loss.
- Whether an UNSUPP_VERSION reply is version 0 or version 2 for a PCP-capable gateway that does not support this client version, and what it carries.
- The initial retransmission and maximum values (3 seconds, 1024 seconds) and the jitter range.
- Whether the lifetime of an error reply has meaning the client should honor before retrying.

## References

- RFC 6887, Port Control Protocol (PCP).
- RFC 6886 for the NAT-PMP fallback, and `design/nat-pmp-client.md`.
- `design/core-types-and-interfaces.md` for `ProtocolClient`, `PortMapping`, and the error model.
