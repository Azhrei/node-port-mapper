# PortManager and MappingMemento

Status: **Built.** The owner asked for it to be built directly after the PCP and UPnP clients, so the decisions below were implemented as recommended and stay open for change. The renewal schedule was checked against RFC 6887 (see the verification section at the end).

This feature adds the top of the library: `PortManager` picks the best protocol a gateway supports, creates mappings, keeps them alive by renewing them, notices when the gateway lost them, and survives a crash of the host process through the Memento pattern. The three protocol clients below it only perform single operations. Everything with a lifetime lives here.

## Goals

- One object an application uses: `start`, `addMapping`, `removeMapping`, `stop`, and a stream of events.
- Probe PCP, NAT-PMP, and UPnP, and prefer them in that order, with fallback when the chosen protocol cannot do a request.
- Renew every mapping before it expires, recover from a gateway restart, and tell the application when a mapping changed or was lost.
- A `MappingMemento` that can be saved and later restored so a restarted process either keeps (adopts) or cleans up (releases) the mappings its predecessor created.
- Strict dependency injection throughout, so every timing and failure path is testable with `FakeClock` and fake clients.

## Non-goals

- Finding the default gateway and the local interface address from the operating system. Node has no portable API for it. This design adds a `GatewayLocator` seam and a locator that returns a configured target. An operating system locator (parsing `ip route`, `route`, or `netstat` output through an injected command runner) is its own feature, now built, see `design/os-gateway-locator.md`.
- Managing several gateways or several interfaces at once. One `PortManager` serves one target. An application with several interfaces creates several managers.
- Listening for PCP multicast announcements or UPnP events.
- Cross-process coordination. Two processes managing mappings on the same host are separate instances with separate mementos.

## Concepts

- **Target:** the `GatewayTarget` (interface address and gateway address) the manager works against, supplied by a `GatewayLocator`.
- **Selected protocol:** the highest priority protocol whose `probe` resolved true. The remaining protocols that probed true are kept as fallbacks.
- **Managed mapping:** a `PortMapping` the manager created or adopted, together with its renewal timer and state.
- **Memento:** a plain JSON snapshot of the managed mappings, plus the data needed to find them again. The manager is the originator, a `MementoStore` is the caretaker, and the snapshot is opaque to the store.

## Component diagram

```mermaid
classDiagram
    class PortManager {
        start(options)
        addMapping(request, options)
        removeMapping(id, options)
        getMappings()
        createMemento()
        recover(memento, policy)
        subscribe(listener)
        stop(options)
    }
    class ProtocolClient {
        <<interface>>
        probe(target, options)
        addMapping(target, request, options)
        renewMapping(mapping, options)
        removeMapping(mapping, options)
        hasGatewayReset(previous, current)
    }
    class PcpClient
    class NatPmpClient
    class UpnpClient
    class GatewayLocator {
        <<interface>>
        locate()
    }
    class MappingMemento {
        version
        instanceId
        createdAtMs
        mappings
    }
    class MementoStore {
        <<interface>>
        load()
        save(memento)
        clear()
    }
    class InMemoryMementoStore
    class JsonFileMementoStore
    class Clock {
        <<interface>>
    }
    class Scheduler {
        <<interface>>
    }
    class RandomSource {
        <<interface>>
    }

    PortManager --> ProtocolClient : selects and uses
    PortManager --> GatewayLocator : injected
    PortManager --> MementoStore : injected and optional
    PortManager --> Clock : injected
    PortManager --> Scheduler : injected
    PortManager --> RandomSource : injected for the instance id and renewal jitter
    PortManager ..> MappingMemento : creates and restores
    PcpClient ..|> ProtocolClient
    NatPmpClient ..|> ProtocolClient
    UpnpClient ..|> ProtocolClient
    InMemoryMementoStore ..|> MementoStore
    JsonFileMementoStore ..|> MementoStore
    MementoStore ..> MappingMemento : stores
```

## Public API (`src/manager/`)

```ts
interface PortManagerOptions {
  readonly transport: NetworkTransport;
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  readonly random: RandomSource;
  readonly locator: GatewayLocator;
  readonly store?: MementoStore;
  readonly protocols?: readonly NatProtocol[]; // default ['pcp', 'nat-pmp', 'upnp']
  readonly clients?: readonly ProtocolClient[]; // replaces the defaults, for tests
  readonly minRenewGapSeconds?: number; // default 4, the smallest gap between renewal attempts
}

class PortManager {
  constructor(options: PortManagerOptions);
  start(options?: StartOptions): Promise<StartResult>;
  addMapping(request: MappingRequest, options?: CallOptions): Promise<PortMapping>;
  removeMapping(id: string, options?: CallOptions): Promise<void>;
  getMappings(): readonly PortMapping[];
  createMemento(): MappingMemento;
  recover(memento: MappingMemento, policy: 'adopt' | 'release'): Promise<RecoveryReport>;
  subscribe(listener: (event: PortManagerEvent) => void): () => void;
  stop(options?: { removeMappings?: boolean }): Promise<void>;
}
```

`protocols` is the priority order as well as the set: `['upnp', 'pcp']` prefers UPnP and never probes NAT-PMP. `StartOptions` has `signal` and `recovery: { policy? }`. `StartResult` has `target`, `selected`, `answered`, and `recovery` when it ran. `recover` takes an optional third `CallOptions` argument and returns `{ policy, results }`, where each result has the mapping `id`, an `outcome` of `adopted`, `released`, `skipped`, or `failed`, and the `error` for the last two.

`start` asks the locator for the target, probes the enabled protocols, and selects one. Its result lists which protocols answered and which was selected, and it rejects with `UNSUPPORTED_PROTOCOL` when none answered. `start` does not recover anything by itself unless `StartOptions.recovery` is given (see recovery).

### Events

A single `subscribe` function returns an unsubscribe function, like `onMessage` on `UdpSocket`. The listener receives a discriminated union, which is easier to type and test than an emitter:

| Event type          | Meaning                                                                                                                                                                                 |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `protocol-selected` | `start` chose a protocol, with the list of protocols that answered                                                                                                                      |
| `mapping-added`     | a mapping was created or adopted                                                                                                                                                        |
| `mapping-renewed`   | a renewal succeeded                                                                                                                                                                     |
| `mapping-changed`   | a renewal succeeded but the external port or address is not what it was                                                                                                                 |
| `mapping-removed`   | a mapping was removed on request                                                                                                                                                        |
| `mapping-lost`      | renewal failed until the lease ran out, and the mapping was dropped                                                                                                                     |
| `gateway-reset`     | the gateway restarted (with its `natProtocol`), so every mapping is being recreated now                                                                                                 |
| `error`             | a background failure that has no caller (an `Error`, with the `mappingId` when there is one), for example a failed renewal attempt, a failed save, or a mapping `stop` could not remove |

`mapping-changed` carries both `previous` and `mapping`. A renewal that moves a mapping to another external port changes its `id` (the id contains the external port), so `getMappings()` and later events show the new id. The manager keeps a link from every earlier id to the current one, so the id returned by `addMapping` stays valid: `getMapping(id)` returns the current grant, and `removeMapping(id)` removes the mapping. Removing, losing, or stopping a mapping drops every link to it, and a mapping that moves back to an id it had drops that link. `mapping-changed` is how an application learns that it must use a different external port. Listener exceptions are caught and ignored so one bad subscriber cannot stop renewals.

## Protocol selection

`start` runs the probes of all enabled protocols concurrently, which is safe because each client opens its own socket per operation. It then waits for the results in priority order, PCP then NAT-PMP then UPnP, and picks the first that is true. The total wait is the longest of the failures ahead of the winner, never the sum, and a fast PCP answer ends the wait at once. Probes behind the winner keep running. `StartResult.answered` lists the protocols that had answered when the winner was known, and the fallback list used by `addMapping` waits for the rest, counting a probe that fails as no answer. `stop` and a later `start` abort probes that are still running.

```mermaid
sequenceDiagram
    participant App
    participant Manager as PortManager
    participant Locator as GatewayLocator
    participant Pcp as PcpClient
    participant Pmp as NatPmpClient
    participant Upnp as UpnpClient

    App->>Manager: start()
    Manager->>Locator: locate()
    Locator-->>Manager: target
    par probe every enabled protocol
        Manager->>Pcp: probe(target)
        Manager->>Pmp: probe(target)
        Manager->>Upnp: probe(target)
    end
    Pcp-->>Manager: false
    Pmp-->>Manager: true
    Manager->>Manager: select NAT-PMP and keep UPnP as a fallback if it answered
    Manager-->>App: StartResult and event protocol-selected
```

A probe that rejects (abort or local transport failure) fails `start`, matching the `ProtocolClient` contract. The application can call `start` again after a network change to reselect, and doing so keeps existing mappings and renews them with the clients that created them (each `PortMapping` records its own `natProtocol`).

At request time, `addMapping` tries the selected protocol first. If it rejects with `UNSUPPORTED_PROTOCOL` (for example the gateway refuses TCP or the opcode), the next protocol that probed true is tried. Any other failure is returned to the caller unchanged, because a timeout or a quota error would not be fixed by another protocol and silently switching hides real problems.

## Mapping lifecycle

```mermaid
stateDiagram-v2
    [*] --> Requesting
    Requesting --> Active : gateway granted
    Requesting --> [*] : request failed
    Active --> Renewing : timer in the renewal window
    Renewing --> Active : renewed
    Renewing --> Renewing : renewal failed and retried
    Renewing --> Lost : lease ran out
    Active --> Removing : removeMapping or stop
    Renewing --> Removing : removeMapping or stop
    Removing --> [*] : gone
    Lost --> [*] : event mapping-lost
```

### Renewal

- After a mapping is granted, one timer is set with the injected `Scheduler` for the first renewal attempt, using the schedule of RFC 6887 section 11.2.1 for every protocol. Attempt `k` (counting from 0) is made at a random point between `1 - 2^-(k+1)` and `1 - 2^-(k+1) + 2^-(k+3)` of the granted lifetime, counted from `createdAtMs`. That is between 1/2 and 5/8 for the first attempt, then 3/4 to 13/16, then 7/8 to 29/32, and so on, so the attempts close in on expiry. The random point comes from `RandomSource`. Attempts are never closer than `minRenewGapSeconds` (4 by default), and no attempt is made at or after `expiresAtMs`. The first attempt at half the lifetime is also what RFC 6886 recommends for NAT-PMP, and it suits UPnP leases.
- A renewal calls the owning client's `renewMapping`. On success the stored mapping is replaced, the timer is set again, `mapping-renewed` is emitted, and `mapping-changed` is emitted too if the external port or address differs.
- A failed renewal does not end the mapping. It is retried on the next point of the schedule above, with an `error` event per failure, until `expiresAtMs`. When the failure is a `PortMappingError` with `retryAfterSeconds` (an error reply that says how long it will persist, from PCP), the next attempt is not made before that time. After that the mapping is `Lost`: it is dropped and `mapping-lost` is emitted. If the application still wants it, it calls `addMapping` again.
- Removing a mapping, or stopping the manager, cancels its timer and aborts a renewal in flight through a per-mapping `AbortController`.

### Gateway restart

NAT-PMP and PCP replies carry the gateway epoch time. Each client gains an optional `hasGatewayReset(previous, current)` method on `ProtocolClient` (NAT-PMP delegates to `detectGatewayReset` and PCP to `detectPcpServerReset`). After every successful renewal the manager asks whether the new mapping shows a reset compared with the old one. If so it emits `gateway-reset` and renews every other managed mapping of that gateway immediately, instead of waiting for their timers, because they are probably gone. A renewal of a mapping the gateway forgot simply creates it again, so no special recreate call is needed. UPnP has no epoch, so a restart there is noticed only when a renewal fails or comes back different.

### Concurrency

JavaScript runs state changes between awaits without interruption, so the manager needs no lock for them. What it does need is order. Each mapping has at most one operation in flight (`inFlight`): a renewal never starts while another is running, and a removal aborts the renewal, waits for it to settle, and only then calls the client. The result of a renewal is applied only if the mapping is still managed, is not being removed, and the manager has not been stopped. Memento saves go through an internal `AsyncQueue` so they never interleave, and each one writes the latest state. A caller waiting on `addMapping` does not block timers, since only the saves are serialized.

### Duplicate requests

A second `addMapping` for a protocol and internal port that is already managed rejects with `INVALID_ARGUMENT`. NAT-PMP and PCP both define one mapping per client, protocol, and internal port, and silently changing a mapping from under the application's first caller is worse than asking it to remove first.

## Memento

```ts
interface MappingMemento {
  readonly version: 1;
  readonly instanceId: string; // 128 random bits as hex, from RandomSource
  readonly createdAtMs: number; // when the snapshot was taken
  readonly mappings: readonly PortMapping[];
  readonly links: Readonly<Record<string, string>>; // earlier id to current id
}

interface MementoStore {
  load(): Promise<MappingMemento | undefined>;
  save(memento: MappingMemento): Promise<void>;
  clear(): Promise<void>;
}
```

- `PortMapping` is already JSON-safe, and the protocol-specific data needed to manage a mapping later (the PCP nonce, the UPnP control URL, the gateway epochs) is already in `protocolData`. The memento adds nothing protocol specific.
- `createMemento()` is synchronous and returns a deep copy, so the caller can hold or serialize it freely.
- `parseMemento(value: unknown): MappingMemento` validates everything read from outside (version, types, port ranges, protocol values, string lengths) and throws `INVALID_ARGUMENT` with a precise message. A store always passes loaded data through it, because a file on disk is untrusted and may be corrupt or from another version.
- With a store configured, the manager saves after every change to the managed set (add, remove, renew, lost). Saves are queued so they never interleave and each writes the latest state. A failing save emits `error` and does not fail the operation that caused it.
- `InMemoryMementoStore` holds one snapshot and is the test double and a simple default.
- `JsonFileMementoStore` keeps snapshots as `<baseName>.<timestamp>.json` files in a directory, through an injected `FileApi` seam (`readText`, `writeText`, `remove`, `list`, and `makeDirectory`). The timestamp is milliseconds, zero padded to 15 digits, and is never earlier than the newest existing file plus one, so the newest name is always the latest save even if the clock goes backwards. A save writes the new file and flushes it, and only then deletes the older ones. A file that cannot be deleted is removed by a later save. Nothing is renamed or overwritten, so a crash mid-write cannot damage the previous snapshot, and no platform has to replace a file that another program holds open. `load` uses the newest file that parses and falls back to an older one when the newest is damaged. When files exist but none parses it rejects, and it never deletes a file. `nodeFileApi` is the default, built on `node:fs/promises` with mode 0600, and tests use `FakeFileApi` and, for the real implementation, a temporary directory. An empty or missing directory means no memento.

### Recovery

After a crash the previous process's mappings are still on the gateway until their leases run out, and permanent UPnP leases never run out. `recover(memento, policy)` deals with them:

- **`adopt`:** keep them. Each mapping is renewed through its own client. A renewal that succeeds becomes a managed mapping again, usually with the same external port, so the application keeps its address across the restart. A mapping that fails is reported.
- **`release`:** remove them. Each mapping is deleted through its own client. This leaves the gateway clean when the application does not want the old ports.

Both return a `RecoveryReport` listing, per mapping, whether it succeeded and the error if not, and never reject for an individual mapping. A memento for a different gateway than the current target is skipped and reported, because the stored `target` of each mapping is compared with the current one. `StartOptions.recovery` runs this at the end of `start` using the store's `load()`, with the policy the application chose. The default is `adopt`, because it keeps service continuous, and `release` is one option away. A snapshot that cannot be loaded (for example a corrupt file) is reported as an `error` event and `start` carries on without recovery. The corrupt file is not deleted by the load, but the next save replaces it. `recover` skips a mapping that is already managed or whose protocol and internal port are in use, fails a mapping whose protocol is not enabled, and saves the resulting set at the end, so a released mapping is not adopted by a later start.

For UPnP, `listMappings` can find orphans that have no memento (for example the file was lost). That is an application level tool and is not part of automatic recovery, since it would delete mappings the manager did not create.

### Stopping

`stop()` cancels all timers, aborts renewals and `addMapping` calls in flight, and cancels probes that are still running. By default it removes every managed mapping from the gateway and clears the store, which is the polite shutdown. A mapping the gateway refuses to remove is reported as an `error` event and stays in the stored snapshot, so the next process can deal with it, and `stop` still resolves. `stop({ removeMappings: false })` leaves the mappings in place and leaves the final memento saved, so the next process can adopt them. Afterwards the manager holds no mappings, and `start` can be called again.

## Module layout

```
src/manager/
  port-manager.ts         PortManager, PortManagerOptions, events, StartResult
  protocol-selection.ts   the concurrent probe and ordering
  renewal.ts              nextRenewalAtMs, the RFC 6887 schedule as a pure function
  default-clients.ts      createDefaultClients
  memento.ts              MappingMemento, parseMemento
  memento-store.ts        MementoStore, InMemoryMementoStore
  json-file-memento-store.ts   JsonFileMementoStore, FileApi
  gateway-locator.ts      GatewayLocator, StaticGatewayLocator
  async-queue.ts          the serializing queue for saves (internal)
test/doubles/
  fake-protocol-client.ts    scripted probe, add, renew, remove results with call records
  fake-file-api.ts
test/
  port-manager.test.ts, protocol-selection.test.ts, renewal.test.ts, memento.test.ts,
  memento-store.test.ts (in-memory and file store with the fake), json-file-memento-store.fs.test.ts,
  async-queue.test.ts, gateway-locator.test.ts, default-clients.test.ts, has-gateway-reset.test.ts
```

`ProtocolClient` gains the optional `hasGatewayReset` method, and `createDefaultClients(deps)` builds the three real clients from the shared dependencies. Its `upnp` entry is a `UpnpFamilyClient`, so IPv6 targets get firewall pinholes (see `design/upnp-ipv6-pinhole.md`). `src/index.ts` exports the manager, memento, store, and locator types and the runtime classes, and `REQUIRED_EXPORTS` gains the runtime ones.

## Test plan

All with `npm test`. `FakeProtocolClient` scripts every outcome and records calls, and `FakeClock` drives every timer:

- **Selection:** priority order, a slow higher priority protocol beating a fast lower one (the wait is for the higher one), all false rejecting `UNSUPPORTED_PROTOCOL`, a rejecting probe failing `start`, fallbacks recorded, and `protocols` restricting the set.
- **Add and fallback:** success, `UNSUPPORTED_PROTOCOL` moving to the next protocol, other errors not falling back, duplicates rejected, and an abort.
- **Renewal:** with a scripted `RandomSource`, the first attempt falls in the 1/2 to 5/8 window and the later ones in the 3/4 and 7/8 windows, attempts are at least 4 seconds apart and none is at or after expiry, `retryAfterSeconds` delays the next attempt, the new lifetime and port are used, `mapping-changed` only when something changed, `error` events on failure, `mapping-lost` at expiry, and no timers left after removal or stop.
- **Gateway reset:** a reset on one renewal renews every other mapping at once and emits `gateway-reset` once.
- **Concurrency:** a removal during a renewal wins and aborts it, two renewals never overlap on one mapping, and event order is stable.
- **Memento:** a snapshot is a deep copy, round trips through `JSON.stringify` and `parseMemento`, and parsing rejects every kind of corrupt input without throwing anything but `PortMappingError`.
- **Stores:** the in-memory store, and the file store with the fake `FileApi` including a crash that leaves a cut-short newest file, leftovers from failed deletes, a backwards clock, several files at once, and a missing directory.
- **Recovery:** `adopt` and `release` with successes and failures mixed, a memento for another gateway skipped, and the report contents.
- **Stop:** removes and clears by default, or leaves the memento saved with `removeMappings: false`.
- **Loopback integration:** `PortManager` with `NodeNetworkTransport` against the loopback fake gateway from the NAT-PMP tests, through add, a renewal on the fake clock, a simulated gateway restart, and recovery from a memento into a fresh manager.

## Decisions for review

1. **Probe all protocols concurrently and pick by priority** (PCP, NAT-PMP, UPnP). Recommended, since it bounds the wait by the slowest higher-priority failure.
2. **Fall back to the next protocol only on `UNSUPPORTED_PROTOCOL`,** never on timeouts or quota errors. Recommended.
3. **Renew on the RFC 6887 schedule** (1/2 to 5/8 of the lifetime, then 3/4, then 7/8, with jitter and at least 4 seconds apart) for every protocol, until the lease expires, then drop and report `mapping-lost`. Recommended.
4. **On a detected gateway reset, renew every mapping immediately.** Recommended. It needs the optional `hasGatewayReset` on `ProtocolClient`.
5. **Events through `subscribe` with a discriminated union,** instead of `EventEmitter`. Recommended.
6. **Duplicate protocol and internal port rejected** instead of silently changing the mapping. Recommended.
7. **One manager per target,** with the target supplied by a `GatewayLocator`. A configured `StaticGatewayLocator` ships now. Recommended.
8. **Follow-up feature, now built:** an operating system `GatewayLocator` that reads the routing table through injected seams, designed in `design/os-gateway-locator.md`. Recommended.
9. **Memento as a plain JSON snapshot,** `version`, `instanceId`, `createdAtMs`, and the mappings, with `parseMemento` validating every load. Recommended.
10. **Recovery default is `adopt`,** with `release` available. Recommended.
11. **Ship `JsonFileMementoStore`** with an injected `FileApi` and timestamped snapshot files (no rename), in this feature. Proposed by the owner in place of a temporary file and rename, because it avoids replacing a file on Windows. Crash recovery is a core goal and the file store is what makes it real.
12. **`stop()` removes mappings and clears the store by default.** Recommended.
13. **Honor `retryAfterSeconds`** on a failed renewal, and fail a repeated `addMapping` for the same protocol and internal port fast while the hold-down lasts. This needs the optional `retryAfterSeconds` field on `PortMappingError` (see `design/pcp-client.md`, decision 10). Recommended.
14. **Ids stay valid after a port change:** the manager links every earlier id of a mapping to its current id, persists the links in the memento, and accepts any of them in `removeMapping` and `getMapping`. Accepted by the owner.

## Verification against the specifications

- RFC 6887 section 11.2.1 gives the renewal schedule used above. RFC 6887 section 8.5 gives the epoch rule, which `detectPcpServerReset` implements, so the epoch check is the right reset trigger for PCP too (with its own tolerances, different from NAT-PMP).
- Error replies carry a lifetime that acts as a hold-down (RFC 6887 section 7.3), which is why `retryAfterSeconds` exists.
- Renewal times are rounded up to whole milliseconds, like every other time in the library, and the schedule is a pure function (`nextRenewalAtMs`) so its windows are tested directly.
- Windows: replacing a file that another program holds open can fail with `EPERM` or `EACCES`, and Windows does not guarantee an atomic replace. The file store therefore never replaces a file. Deleting an old snapshot can fail the same way, which is harmless because the next save deletes it.

## References

- `design/pcp-client.md`, `design/nat-pmp-client.md`, and `design/upnp-client.md` for the clients this manager drives.
- `design/core-types-and-interfaces.md` for `ProtocolClient`, `PortMapping`, and the error model.
- The Memento pattern (originator, memento, caretaker) from the Gang of Four.
