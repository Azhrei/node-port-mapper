# Node network transport

Status: **built.** All eight decisions below were accepted as recommended.

This feature adds the real implementation of `NetworkTransport` on top of `node:dgram` and `node:http`, so the protocol clients can talk to an actual gateway. It also adds a manual try-it script so real-world testing of NAT-PMP can start as soon as it is built.

## Goals

- A `NodeNetworkTransport` class that implements `NetworkTransport` exactly as defined in `core-types-and-interfaces.md`.
- Bind UDP sockets to a specific interface address, so a host with several interfaces sends from the right one.
- Never crash the process: every socket or request failure becomes a rejected promise or a quiet state change, never an unhandled `error` event.
- Map every failure to a `PortMappingError` with a stable code, keeping the original error as `cause`.
- Leave nothing running: no keep-alive connections and no open sockets after a call completes, so a Node process can exit.
- Be testable without a real network, and also testable against loopback sockets.

## Non-goals

- Finding the default gateway address or the local interface address. Node has no portable API for the gateway. This is a separate decision, deferred to the `PortManager` design (see decision 6).
- Multicast, which UPnP discovery (SSDP) and NAT-PMP or PCP announcements need. Sending multicast was added to `UdpSocketOptions` as `multicastTtl` by the UPnP design. Joining a group is still not supported, because nothing needs it.
- HTTPS, redirects, cookies, proxies, and connection reuse. UPnP control uses plain HTTP on the local network.
- Running owner-side tests against a real router in CI.

## Component diagram

```mermaid
classDiagram
    class NetworkTransport {
        <<interface>>
        openUdpSocket(options)
        httpRequest(request)
    }
    class NodeNetworkTransport {
        openUdpSocket(options)
        httpRequest(request)
    }
    class NodeNetworkApi {
        <<interface>>
        createSocket(type)
        request(url, options, onResponse)
    }
    class Scheduler {
        <<interface>>
    }
    class NodeUdpSocket {
        send(data, port, address)
        onMessage(listener)
        close()
    }
    class UdpSocket {
        <<interface>>
    }

    NodeNetworkTransport ..|> NetworkTransport
    NodeUdpSocket ..|> UdpSocket
    NodeNetworkTransport --> NodeNetworkApi : injected with real Node modules as the default
    NodeNetworkTransport --> NodeUdpSocket : creates
    NodeNetworkTransport --> Scheduler : injected for HTTP timeouts
```

`NodeNetworkApi` is a thin seam over the two Node modules. HTTP timeouts use the injected `Scheduler` that the NAT-PMP client introduced, so timeout tests need no real waiting and no global timer patching. By default it is the real `createSocket` from `node:dgram` and `request` from `node:http`. Unit tests pass fakes, so the translation logic (error mapping, aborts, timeouts, size limits) is tested without any real I/O.

## Behavior

### UDP: `openUdpSocket`

1. The socket type is `udp6` if `localAddress` is an IPv6 address, otherwise `udp4`. A value that is not an IP address rejects with `INVALID_ARGUMENT` before anything is opened.
2. The socket binds to `localAddress` and `localPort ?? 0`. If `multicastTtl` is set (an integer from 1 to 255, otherwise `INVALID_ARGUMENT`), the socket then calls `setMulticastInterface(localAddress)` and `setMulticastTTL(multicastTtl)`. No group is joined. The promise resolves after the `listening` event and rejects with `NETWORK_ERROR` (cause kept) if binding or the multicast setup fails. A failed setup closes the socket.
3. A permanent `error` listener is attached at once. An error after binding is remembered as the socket failure. The next `send` rejects with it, and listeners are not called. The process does not crash.
4. `send(data, port, address)` copies nothing and resolves when the OS accepts the datagram. It rejects with `NETWORK_ERROR` if the socket is closed or failed, or if the send fails.
5. `onMessage` registers a listener for the `message` event. Each datagram is delivered as a `UdpMessage` with a copy of the bytes (Node reuses buffers), the source address, and the source port. The returned function removes the listener.
6. `close()` is idempotent. It removes all listeners and closes the socket. A listener that throws is caught and ignored, so one bad consumer cannot break others or the socket.

### HTTP: `httpRequest`

1. Only `http:` URLs are accepted. Anything else rejects with `INVALID_ARGUMENT`. A malformed URL does too.
2. The request uses `agent: false` and a `Connection: close` header, so no keep-alive socket keeps the process alive. `localAddress` is passed through to bind the source interface.
3. The body is sent as UTF-8 with an exact `Content-Length`. Headers from the caller win over these defaults.
4. Redirects are not followed. A 3xx is returned as a normal response.
5. Any status code resolves, including 4xx and 5xx. UPnP reports SOAP faults as HTTP 500 with a useful body, so the protocol client must see them.
6. The response body is decoded as UTF-8 and limited to 1 MiB. A larger response destroys the request and rejects with `INVALID_RESPONSE`.
7. Response header names are lowercased. A header that arrives several times is joined with `, `.
8. Failures map as follows:

| Situation                                         | Code               |
| ------------------------------------------------- | ------------------ |
| `signal` aborted (before or during the request)   | `ABORTED`          |
| No complete response within `timeoutMs`           | `NETWORK_TIMEOUT`  |
| Connection refused, reset, unreachable, DNS, etc. | `NETWORK_ERROR`    |
| Body over the size limit                          | `INVALID_RESPONSE` |

`timeoutMs` is a new optional field on `HttpRequest` with a default of 10000 ms in the transport. It covers the whole request, including reading the body. Because the contract changed, `core-types-and-interfaces.md` is updated to match. There are no consumers to keep compatible.

### Closing and cleanup

Every path (success, failure, abort, timeout) removes its listeners, clears its timer, and destroys the request or closes the socket. Tests assert that no timers, listeners, or sockets remain.

## Module layout

```
src/network/
  node-transport.ts        NodeNetworkTransport, NodeNetworkTransportOptions
  node-udp-socket.ts       NodeUdpSocket (internal)
  node-http.ts             sendHttpRequest (internal)
  node-api.ts              NodeNetworkApi and the default implementation (internal)
test/
  node-udp-socket.test.ts           with a fake dgram
  node-http.test.ts                 with a fake http and FakeClock
  node-transport.loopback.test.ts   real sockets and servers on 127.0.0.1
test/doubles/
  fake-node-api.ts
scripts/
  try-nat-pmp.mjs          manual real-world test (see below)
```

`src/index.ts` additionally exports `NodeNetworkTransport` and `NodeNetworkTransportOptions`. The options are `api`, `scheduler`, and `httpTimeoutMs`. The runtime export is added to `REQUIRED_EXPORTS` in `scripts/package-rules.mjs`.

## Test plan

All with `npm test`:

- **Fake-API unit tests:** the socket type for IPv4 and IPv6, bind failure rejecting and closing, send success and failure, send after close, an `error` event after binding not crashing and failing the next send, datagram copying, listener removal, a throwing listener being isolated, idempotent close, header lowercasing and joining, size limit, abort before and during a request, timeout (using the `FakeClock` as the scheduler), non-http scheme rejection, and cleanup after every outcome.
- **Loopback tests:** a real UDP echo on `127.0.0.1` and a real HTTP server on `127.0.0.1`, covering a round trip, a 500 response with a body, a hung server hitting the timeout, and an abort. These use only the loopback interface and need no external network. If a CI environment turns out not to allow loopback sockets, they can be moved behind the owner-run suite.
- **Integration with `NatPmpClient`:** a loopback fake NAT-PMP gateway (a UDP socket on `127.0.0.1` with `gatewayPort` set to a free port) answering probe, add, renew, and remove through the real transport. This proves the whole stack short of a real router.
- **Types:** `NodeNetworkTransport` satisfies `NetworkTransport`.

## Build notes

- A bind failure closes the socket and keeps a no-op `error` listener, so a second error cannot crash the process.
- The HTTP code treats `close` before `end` as `NETWORK_ERROR`, and a request destroyed after settling is harmless because its `error` listener stays attached.
- Caller header names keep their exact spelling. The defaults (`Connection: close` and `Content-Length`) are skipped when the caller supplies the same header in any case, because some routers are picky about header case.
- The loopback tests all pass in the build environment, including a full NAT-PMP probe, add, renew, and remove through the real transport against a loopback fake gateway.

## Real-world testing

Run `npm run build` first. `scripts/try-nat-pmp.mjs` is a small command line program for you to run on your network. It is not published (the `files` whitelist excludes `scripts/`). It uses the built `dist/`:

```
node scripts/try-nat-pmp.mjs <interface-address> <gateway-address> [--port N] [--add] [--keep]
              [--internal-port N] [--external-port N] [--lifetime SECONDS]
```

- Without `--add` it is read only: it probes the gateway and prints the external address.
- With `--add` it requests a mapping for a high UDP port, prints what the gateway granted, renews it, and removes it (unless `--keep` is given). This changes your router state while it runs, which is why it needs the flag.
- Errors are printed with their code, `natProtocol`, and `protocolCode`.

The gateway address is passed in by hand until the `PortManager` design settles discovery.

## Decisions (accepted)

1. **Seam over Node modules.** Inject a small `NodeNetworkApi` with the real modules as defaults, instead of mocking `node:dgram` with Vitest module mocks. Recommended, for consistency with strict dependency injection.
2. **Add `timeoutMs` to `HttpRequest`** with a 10 second default, instead of relying only on the caller to pass a signal. Recommended.
3. **Return every HTTP status** as a response and leave interpretation to the protocol client. Recommended, because UPnP faults arrive as HTTP 500.
4. **HTTP only, no redirects, no keep-alive,** 1 MiB body limit. Recommended for a local network control protocol.
5. **Loopback tests inside `npm test`,** since they touch only `127.0.0.1`, with a fallback of moving them to the owner-run suite if your environment forbids them. Recommended.
6. **Gateway and interface discovery is not part of this feature.** It is decided in the `PortManager` design, which will weigh reading the OS routing table through an injected command runner against asking the caller to supply addresses. Recommended, because the right answer differs across Linux, macOS, and Windows and deserves its own review.
7. **Ship the try-it script** `scripts/try-nat-pmp.mjs` with this feature so real-world testing can begin right away. It is read only unless `--add` is passed. Recommended.
8. **IPv6 sockets are supported by the transport** even though NAT-PMP is IPv4 only, because PCP needs them. Recommended.

## References

- Node.js documentation for `node:dgram` and `node:http`.
- `design/core-types-and-interfaces.md` for the `NetworkTransport` contract.
- `design/nat-pmp-client.md` for the first consumer.
