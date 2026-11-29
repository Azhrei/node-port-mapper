# PCP client

Status: **built.** All ten decisions below were accepted as recommended. The design was checked against the text of RFC 6887 (see the verification section at the end).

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
- Link-local IPv6 gateways that need a zone identifier (for example `fe80::1%eth0`), and IPv6 source addresses without global reachability. The RFC says link-local and unique local addresses SHOULD NOT be used as the source of a PCP request, so such addresses are rejected with `UNSUPPORTED_PROTOCOL` for now. Global IPv6 addresses and all IPv4 addresses work.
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
- **Delete:** a MAP request with lifetime 0 and the same nonce, protocol, and internal port. The suggested external port and address MUST be sent as zero (the all-zeros address of the family) and are ignored by the gateway, which copies them into the reply. Deleting a mapping that does not exist succeeds, and deleting one that was not made by a MAP request (a static or outbound mapping) fails with NOT_AUTHORIZED.
- **Lifetime:** the gateway may grant less or more than requested, and a static mapping reports 2^32-1 seconds. The client treats an absurd value as 24 hours (RFC section 15), so the stored lifetime is capped at 86400 seconds. On an error reply, the lifetime field says how long the same error should be expected to persist (30 seconds for short errors and 30 minutes for long ones is the recommendation), and the client SHOULD NOT repeat the same request within that time. The renewal timing is in `design/port-manager.md`.
- **Nonce and ownership:** a request for a mapping that exists but carries a different nonce is rejected with NOT_AUTHORIZED, and the error lifetime is the time the existing mapping has left. A client that loses its nonce can therefore neither renew nor delete its own mapping until it expires, which is why the nonce is kept in `protocolData` and in the memento. A client MUST use a different nonce for each server, and may use one per mapping, which is what this design does. Retransmissions use the same nonce.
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

A table of this shape lives in `result-codes.ts`, next to the one for NAT-PMP. An unknown code maps to `ROUTER_ERROR`. The error lifetime of the reply is exposed as `retryAfterSeconds` (see decision 10), and NOT_AUTHORIZED caused by a nonce mismatch is described in the message.

### Retransmission

The RFC specifies an initial retransmission time (IRT) of 3 seconds, a doubling wait capped at 1024 seconds (MRT), and random jitter of plus or minus 10 percent on every wait, with no maximum count. This feature changes `RetryPolicy` and `udpExchange` in two ways, which also benefit later callers:

- `RetryPolicy` gained optional `maxDelayMs` (the cap) and `jitter` (a fraction, for example 0.1).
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
2. It is at least 24 bytes, at most 1100 bytes, its length is a multiple of 4, and its version is 2. The one exception is an UNSUPP_VERSION reply (result code 1 with the R bit set), which is accepted whatever its version or length, because a NAT-PMP only gateway answers a PCP request with an 8 byte version 0 reply (RFC section 9 and Appendix A). It is handled as described under `probe` and otherwise fails the call with `UNSUPPORTED_PROTOCOL`.
3. The R bit is set and the opcode equals the request opcode.
4. For MAP, it is at least 60 bytes and the nonce, protocol, and internal port equal the request. This holds for error replies too, because a server answers an error with a full copy of the request (RFC section 8.2), so an error reply shorter than that is ignored. A reply of the right opcode that is too short for its type fails the call with `INVALID_RESPONSE` rather than waiting, as in NAT-PMP.

A non-zero result code in a reply that matches fails the call through the table above.

### `probe`

Sends ANNOUNCE (opcode 0). It resolves:

- `true` for a version 2 reply with result code 0, and for any other version 2 reply (the gateway speaks PCP even if it refuses this request). ANNOUNCE changes no state on the gateway and a successful reply has lifetime 0 (RFC section 14.1).
- `false` when the gateway answers with UNSUPP_VERSION, which for version 0 means a NAT-PMP only gateway and for any other version means one that cannot speak version 2, when nothing answers within the probe schedule, when a reply is malformed, or when either address is not a valid IP address.
- It rejects only for abort or a local transport failure, as the `ProtocolClient` contract requires.

### `addMapping`

1. `validateMappingRequest`, then check that `interfaceAddress` and `gatewayAddress` are IP addresses of the same family. The mapping is for that interface address.
2. Create a 12 byte nonce from `RandomSource`.
3. Send the MAP request with the requested lifetime, the suggested external port (or 0 when none was requested), and the suggested external address set to the all-zeros address of the family (`::` for IPv6 and `::ffff:0.0.0.0` for IPv4, RFC 6887 section 5).
4. On success build the `PortMapping` as NAT-PMP does: `id` from `createMappingId` using the granted external port, `createdAtMs` is the time the reply arrived, `expiresAtMs` is `createdAtMs + lifetime * 1000` with the lifetime capped at 86400 seconds, `externalAddress` comes from the reply (omitted if it is the unspecified address), and the target is copied.
5. `protocolData` carries `nonce` (24 hex characters) and `gatewayEpochSeconds`, so a restarted process can renew or delete the mapping and can detect a gateway restart.

PCP returns the external address in the MAP response, so unlike NAT-PMP there is no extra request.

### `renewMapping` and `removeMapping`

Both reuse the nonce from `protocolData`. A mapping without a valid nonce, or one made by another protocol, is rejected with `INVALID_ARGUMENT`. A renewal asks for the granted external address and port in the suggested fields, so a gateway that lost state can recreate the mapping unchanged (RFC section 11.2.1), and for the granted lifetime. The result may have a different port, because the client must assume its suggestion may never be granted. A delete uses lifetime 0 and zero in the suggested fields, and succeeds when the gateway reports the mapping already gone, which it does with a SUCCESS reply.

### Gateway reset detection (`server-reset.ts`)

After a gateway reboot the epoch time restarts, and the gateway no longer holds the mapping. The client keeps `prev_client_time` and `prev_server_time` from the previous reply. With the next reply, it computes `client_delta` and `server_delta` as the elapsed local and server seconds. RFC 6887 section 8.5 treats the epoch as invalid, meaning state may have been lost, if any of these holds, using integer arithmetic:

- the server epoch is less than the previous one by more than one second (up to one second backwards is tolerated for packet reordering)
- `client_delta + 2 < server_delta - server_delta / 16` (the server clock ran fast)
- `server_delta + 2 < client_delta - client_delta / 16` (the server clock ran slow)

The first reply from a server is always valid. This is **not** the same rule as NAT-PMP, which uses a tolerance of one eighth (`7/8`) and has no fast-clock condition, so `detectPcpServerReset` is a separate function from `detectGatewayReset`. A local clock that went backwards is treated as no time elapsed. `epochObservationOf` already reads `gatewayEpochSeconds` from `protocolData` and now accepts `pcp` as well as `nat-pmp`.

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
6. **`probe` uses ANNOUNCE,** and an UNSUPP_VERSION reply (version 0 from a NAT-PMP only gateway) means "not PCP". Recommended, because ANNOUNCE changes no state on the gateway.
7. **Multicast ANNOUNCE listening deferred.** Recommended.
8. **Result code mapping** as in the table, in particular MALFORMED_REQUEST and ADDRESS_MISMATCH becoming `ROUTER_ERROR` with explanatory messages instead of adding new library error codes. Recommended.
9. **`epochObservationOf` shared** by NAT-PMP and PCP, with a separate `detectPcpServerReset` because PCP uses a different tolerance (one sixteenth, in both directions) and also checks for the epoch going backwards. Recommended.
10. **Optional `retryAfterSeconds` on `PortMappingError`,** set from the lifetime of an error reply, so the PortManager can hold off repeating a failed request (RFC section 7.3). This is a small addition to the core types. Recommended.

## Verification against RFC 6887

The text of RFC 6887 was supplied by the owner and this design was checked against it. Confirmed as written: the 24 byte request and response headers and their field order, the 36 byte MAP data and 60 byte MAP packets, version 2, the 1100 byte limit and multiple of 4 rule, IPv4-mapped addresses, result codes 0 to 13 with their meanings, UDP port 5351 for requests and 5350 and the multicast addresses `224.0.0.1` and `ff02::1` for restart announcements, IRT 3 seconds and MRT 1024 seconds with MRC and MRD of 0, a jitter of plus or minus 0.1 that compounds on the previous wait, and ANNOUNCE having no payload and lifetime 0.

Corrected by the check:

- The reset rule has a `/16` tolerance in both directions and a separate check for the epoch going backwards by more than one second. The earlier draft used `/8` for the second condition, which is the NAT-PMP rule.
- A delete must send zeros in the suggested external port and address (they are ignored and echoed).
- UNSUPP_VERSION replies are accepted whatever their version and length, and a version 0 one means a NAT-PMP only server.
- Error replies echo the full request, so the nonce check applies to them as well.
- A nonce mismatch gives NOT_AUTHORIZED, which makes keeping the nonce essential.
- The client caps an absurd lifetime at 24 hours, and the error lifetime is a request not to retry for that long.
- IPv6 sources that are link-local or unique local are discouraged (section 8.4), so they are refused.

Still open: nothing about the wire format. Behavior of real gateways (several are known to answer ANNOUNCE with odd lifetimes or to ignore the suggested external address) can only be checked by the owner with `scripts/try-pcp.mjs`.

## References

- RFC 6887, Port Control Protocol (PCP).
- RFC 6886 for the NAT-PMP fallback, and `design/nat-pmp-client.md`.
- `design/core-types-and-interfaces.md` for `ProtocolClient`, `PortMapping`, and the error model.
