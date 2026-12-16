import type { DiagnosticsCollector } from '../diagnostics/collector.js';
import { buildReport, type DiagnosticReport, type RedactionMode } from '../diagnostics/report.js';
import { PortMappingError, PortMappingErrorCode } from '../errors/port-mapping-error.js';
import type { NetworkTransport } from '../network/transport.js';
import type { CallOptions, ProtocolClient } from '../protocols/protocol-client.js';
import { toHex, type RandomSource } from '../random/random-source.js';
import type { Clock } from '../time/clock.js';
import type { Scheduler } from '../time/scheduler.js';
import type { GatewayTarget } from '../types/gateway.js';
import type { MappingRequest, NatProtocol, PortMapping } from '../types/mapping.js';
import { validateMappingRequest } from '../types/validation.js';
import { AsyncQueue } from './async-queue.js';
import { createDefaultClients } from './default-clients.js';
import type { GatewayLocator } from './gateway-locator.js';
import type { MappingMemento } from './memento.js';
import type { MementoStore } from './memento-store.js';
import { selectProtocol, type Selection } from './protocol-selection.js';
import { nextRenewalAtMs } from './renewal.js';

export type RecoveryPolicy = 'adopt' | 'release';

export interface PortManagerOptions {
  readonly transport: NetworkTransport;
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  readonly random: RandomSource;
  readonly locator: GatewayLocator;
  readonly store?: MementoStore;
  /** Which protocols to use, in priority order. Defaults to PCP, NAT-PMP, then UPnP. */
  readonly protocols?: readonly NatProtocol[];
  /** Replaces the real clients, for tests. Their order is their priority. */
  readonly clients?: readonly ProtocolClient[];
  /** How reports are redacted. Defaults to `pseudonymize`. */
  readonly redaction?: RedactionMode;
  /** The version of this library, shown in reports. */
  readonly libraryVersion?: string;
  /** The smallest gap between renewal attempts of one mapping. Defaults to 4. */
  readonly minRenewGapSeconds?: number;
  /**
   * Collects a trace for diagnostic reports. Wrap the transport in a `TracingTransport` that
   * records to the same collector to capture traffic. See `design/diagnostics.md`.
   */
  readonly diagnostics?: DiagnosticsCollector;
}

export interface StartOptions extends CallOptions {
  /** Restores the mappings in the store at the end of `start`. Needs a store. */
  readonly recovery?: { readonly policy?: RecoveryPolicy };
}

export interface StartResult {
  readonly target: GatewayTarget;
  readonly selected: NatProtocol;
  /** Protocols that had answered when the choice was made, in priority order. */
  readonly answered: readonly NatProtocol[];
  readonly recovery?: RecoveryReport;
}

export interface StopOptions {
  /** Remove every mapping from the gateway. Defaults to true. */
  readonly removeMappings?: boolean;
}

export type RecoveryOutcome = 'adopted' | 'released' | 'skipped' | 'failed';

export interface RecoveryResult {
  readonly id: string;
  readonly outcome: RecoveryOutcome;
  /** Why a mapping was skipped or failed. */
  readonly error?: Error;
}

export interface RecoveryReport {
  readonly policy: RecoveryPolicy;
  readonly results: readonly RecoveryResult[];
}

export type PortManagerEvent =
  | {
      readonly type: 'protocol-selected';
      readonly selected: NatProtocol;
      readonly answered: readonly NatProtocol[];
    }
  | { readonly type: 'mapping-added'; readonly mapping: PortMapping }
  | { readonly type: 'mapping-renewed'; readonly mapping: PortMapping }
  | {
      readonly type: 'mapping-changed';
      readonly previous: PortMapping;
      readonly mapping: PortMapping;
    }
  | { readonly type: 'mapping-removed'; readonly mapping: PortMapping }
  | { readonly type: 'mapping-lost'; readonly mapping: PortMapping }
  | { readonly type: 'gateway-reset'; readonly natProtocol: NatProtocol }
  | { readonly type: 'error'; readonly error: Error; readonly mappingId?: string }
  | {
      readonly type: 'diagnostic-report';
      readonly reason: DiagnosticReason;
      readonly report: DiagnosticReport;
    };

/** What made the manager produce a report by itself. */
export type DiagnosticReason = 'error' | 'mapping-lost' | 'gateway-reset';

/** The longest delay `setTimeout` accepts. Longer waits are split. */
const MAX_TIMER_MS = 2 ** 31 - 1;
const DEFAULT_MIN_RENEW_GAP_SECONDS = 4;
const DEFAULT_PROTOCOLS: readonly NatProtocol[] = ['pcp', 'nat-pmp', 'upnp'];

interface Entry {
  mapping: PortMapping;
  readonly client: ProtocolClient;
  controller: AbortController;
  cancelTimer: (() => void) | undefined;
  /** Renewal attempts made since the last grant. */
  attempt: number;
  lastAttemptMs: number | undefined;
  /** Earliest time for the next attempt, from `retryAfterSeconds`. */
  notBeforeMs: number | undefined;
  /** The renewal or removal currently running, if any. */
  inFlight: Promise<void> | undefined;
  removing: boolean;
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function invalid(message: string): PortMappingError {
  return new PortMappingError(PortMappingErrorCode.INVALID_ARGUMENT, message);
}

function aborted(): PortMappingError {
  return new PortMappingError(PortMappingErrorCode.ABORTED, 'the operation was aborted');
}

function slotKey(protocol: string, internalPort: number): string {
  return `${protocol}/${String(internalPort)}`;
}

function sameTarget(a: GatewayTarget, b: GatewayTarget): boolean {
  return (
    a.interfaceAddress.toLowerCase() === b.interfaceAddress.toLowerCase() &&
    a.gatewayAddress.toLowerCase() === b.gatewayAddress.toLowerCase()
  );
}

/**
 * Picks the best protocol a gateway supports, creates mappings, keeps them alive, notices
 * when the gateway lost them, and can restore them after a crash.
 *
 * One manager serves one gateway target. Everything with a lifetime lives here. The protocol
 * clients below it only perform single operations.
 */
export class PortManager {
  private readonly clock: Clock;
  private readonly scheduler: Scheduler;
  private readonly random: RandomSource;
  private readonly locator: GatewayLocator;
  private readonly store: MementoStore | undefined;
  private readonly clients: readonly ProtocolClient[];
  private readonly minGapMs: number;

  private readonly entries = new Map<string, Entry>();
  /** Earlier ids of mappings whose external port changed, each pointing at the current id. */
  private readonly links = new Map<string, string>();
  private readonly pendingSlots = new Set<string>();
  /** Hold-downs from failed requests that said how long the failure lasts, by slot. */
  private readonly holdDowns = new Map<string, { untilMs: number; error: PortMappingError }>();
  private readonly listeners = new Set<(event: PortManagerEvent) => void>();
  private readonly saves = new AsyncQueue();
  private instance: string | undefined;

  private target: GatewayTarget | undefined;
  private selection: Selection | undefined;
  private fallbackClients: readonly ProtocolClient[] = [];
  private lifetime = new AbortController();
  private readonly diagnostics: DiagnosticsCollector | undefined;
  private readonly reportOptions: { redaction?: RedactionMode; libraryVersion?: string };
  private emittingReport = false;

  constructor(options: PortManagerOptions) {
    const gapSeconds = options.minRenewGapSeconds ?? DEFAULT_MIN_RENEW_GAP_SECONDS;
    if (!Number.isFinite(gapSeconds) || gapSeconds <= 0) {
      throw invalid(`minRenewGapSeconds must be a positive number, got ${String(gapSeconds)}`);
    }
    const protocols = options.protocols ?? DEFAULT_PROTOCOLS;
    if (protocols.length === 0) {
      throw invalid('protocols must not be empty');
    }
    const available = options.clients ?? createDefaultClients(options);
    const chosen: ProtocolClient[] = [];
    for (const protocol of protocols) {
      const client = available.find((candidate) => candidate.natProtocol === protocol);
      if (client !== undefined && !chosen.includes(client)) {
        chosen.push(client);
      }
    }
    if (chosen.length === 0) {
      throw invalid('none of the requested protocols has a client');
    }
    this.clients = chosen;
    this.clock = options.clock;
    this.scheduler = options.scheduler;
    this.random = options.random;
    this.locator = options.locator;
    this.store = options.store;
    this.diagnostics = options.diagnostics;
    this.reportOptions = {
      ...(options.redaction === undefined ? {} : { redaction: options.redaction }),
      ...(options.libraryVersion === undefined ? {} : { libraryVersion: options.libraryVersion }),
    };
    this.minGapMs = gapSeconds * 1000;
  }

  /**
   * Finds the target, probes the enabled protocols, and selects one. Calling it again
   * reselects and keeps existing mappings, which renew with the clients that made them.
   * Rejects with `UNSUPPORTED_PROTOCOL` when no protocol answers.
   */
  async start(options: StartOptions = {}): Promise<StartResult> {
    if (options.recovery !== undefined && this.store === undefined) {
      throw invalid('recovery needs a store');
    }
    if (this.lifetime.signal.aborted) {
      this.lifetime = new AbortController();
    }
    const signal = this.within(options.signal);
    const target = await this.locator.locate({ signal });
    this.selection?.cancel();
    this.selection = undefined;
    this.diagnostics?.setGateway(target.gatewayAddress);
    const selection = await selectProtocol(this.clients, target, signal);
    this.target = target;
    this.selection = selection;
    this.fallbackClients = [];
    this.diagnostics?.note(
      'manager',
      `selected ${selection.selected.natProtocol}, answered: ${selection.answered.join(', ')}`,
    );
    this.emit({
      type: 'protocol-selected',
      selected: selection.selected.natProtocol,
      answered: selection.answered,
    });

    let recovery: RecoveryReport | undefined;
    if (options.recovery !== undefined && this.store !== undefined) {
      let memento: MappingMemento | undefined;
      try {
        memento = await this.store.load();
      } catch (error) {
        this.emit({ type: 'error', error: toError(error) });
      }
      if (memento !== undefined) {
        recovery = await this.recover(memento, options.recovery.policy ?? 'adopt', { signal });
      }
    }
    return {
      target,
      selected: selection.selected.natProtocol,
      answered: selection.answered,
      ...(recovery === undefined ? {} : { recovery }),
    };
  }

  /**
   * Creates a mapping with the selected protocol and keeps it renewed. Falls back to the next
   * protocol that answered only when the first rejects with `UNSUPPORTED_PROTOCOL`.
   */
  async addMapping(request: MappingRequest, options: CallOptions = {}): Promise<PortMapping> {
    validateMappingRequest(request);
    const { target, selection } = this.requireStarted();
    const key = slotKey(request.protocol, request.internalPort);
    if (this.slotInUse(key)) {
      throw invalid(`${request.protocol} port ${String(request.internalPort)} is already mapped`);
    }
    const hold = this.holdDowns.get(key);
    if (hold !== undefined) {
      if (hold.untilMs > this.clock.nowMs()) {
        throw this.heldError(hold);
      }
      this.holdDowns.delete(key);
    }

    this.pendingSlots.add(key);
    try {
      const signal = this.within(options.signal);
      let mapping: PortMapping | undefined;
      let client: ProtocolClient = selection.selected;
      let failure: unknown;
      const candidates = [selection.selected];
      for (let index = 0; index < candidates.length && mapping === undefined; index += 1) {
        const candidate = candidates[index];
        if (candidate === undefined) {
          break;
        }
        client = candidate;
        try {
          mapping = await candidate.addMapping(target, request, { signal });
        } catch (error) {
          failure = error;
          if (
            !(error instanceof PortMappingError) ||
            error.code !== PortMappingErrorCode.UNSUPPORTED_PROTOCOL ||
            signal.aborted
          ) {
            break;
          }
          this.diagnostics?.note(
            'manager',
            `${candidate.natProtocol} reported the protocol as unsupported, trying the next`,
          );
          if (index === 0) {
            candidates.push(...(await this.fallbacks()));
          }
        }
      }
      if (mapping === undefined) {
        this.recordHoldDown(key, failure);
        throw failure;
      }
      if (signal.aborted) {
        // The caller gave up while the gateway was answering. Do not keep what they cancelled.
        await client.removeMapping(mapping).catch(() => undefined);
        throw aborted();
      }
      if (mapping.lifetimeSeconds < request.lifetimeSeconds) {
        this.diagnostics?.note(
          'manager',
          `${mapping.natProtocol} granted ${String(mapping.lifetimeSeconds)} seconds, ${String(request.lifetimeSeconds)} requested`,
        );
      }
      if (request.externalPort !== undefined && mapping.externalPort !== request.externalPort) {
        this.diagnostics?.note(
          'manager',
          `${mapping.natProtocol} granted external port ${String(mapping.externalPort)}, ${String(request.externalPort)} suggested`,
        );
      }
      this.track(mapping, client);
      this.emit({ type: 'mapping-added', mapping });
      await this.save();
      return mapping;
    } finally {
      this.pendingSlots.delete(key);
    }
  }

  /**
   * Removes a mapping from the gateway and stops renewing it. `id` is the current id or any
   * earlier one, so removing by the id from `addMapping` still works after the port changed.
   * Rejects if the gateway refuses.
   */
  async removeMapping(id: string, options: CallOptions = {}): Promise<void> {
    const entry = this.resolve(id);
    if (entry === undefined) {
      throw invalid(`no managed mapping has id ${id}`);
    }
    if (entry.removing) {
      throw invalid(`mapping ${id} is already being removed`);
    }
    entry.removing = true;
    this.cancelTimer(entry);
    entry.controller.abort();
    await entry.inFlight?.catch(() => undefined);
    try {
      await entry.client.removeMapping(entry.mapping, { signal: this.within(options.signal) });
    } catch (error) {
      // Still on the gateway, so keep it alive.
      entry.removing = false;
      entry.controller = new AbortController();
      this.schedule(entry);
      throw error;
    }
    this.forget(entry);
    this.emit({ type: 'mapping-removed', mapping: entry.mapping });
    await this.save();
  }

  /** The mappings now managed, with their latest grants. */
  getMappings(): readonly PortMapping[] {
    return [...this.entries.values()].map((entry) => entry.mapping);
  }

  /**
   * The current grant of a mapping, found by its current id or by any id it has had. An
   * application can keep the id it received from `addMapping` and ask here for the port now.
   */
  getMapping(id: string): PortMapping | undefined {
    return this.resolve(id)?.mapping;
  }

  /** A snapshot that can be saved and restored later. It shares nothing with live state. */
  createMemento(): MappingMemento {
    this.instance ??= toHex(this.random.bytes(16));
    return structuredClone({
      version: 1,
      instanceId: this.instance,
      createdAtMs: this.clock.nowMs(),
      mappings: this.getMappings(),
      links: Object.fromEntries(this.links),
    });
  }

  /**
   * Deals with the mappings a previous process left on the gateway. `adopt` renews them and
   * keeps managing them. `release` removes them. Never rejects for a single mapping, and
   * skips mappings that belong to another target.
   */
  async recover(
    memento: MappingMemento,
    policy: RecoveryPolicy,
    options: CallOptions = {},
  ): Promise<RecoveryReport> {
    const { target } = this.requireStarted();
    const signal = this.within(options.signal);
    const results: RecoveryResult[] = [];
    for (const old of memento.mappings) {
      results.push(await this.recoverOne(old, policy, target, signal, memento.links));
    }
    await this.save();
    return { policy, results };
  }

  /** Calls `listener` for every event. Returns a function that stops the calls. */
  subscribe(listener: (event: PortManagerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Stops all timers and renewals. By default it also removes every mapping and clears the
   * store. With `removeMappings: false` the mappings stay on the gateway and the store keeps
   * the final snapshot for the next process. A mapping the gateway refuses to remove is
   * reported as an `error` event, stays in the stored snapshot, and does not make `stop` reject.
   */
  async stop(options: StopOptions = {}): Promise<void> {
    const removeMappings = options.removeMappings ?? true;
    this.lifetime.abort();
    this.selection?.cancel();
    this.selection = undefined;
    const entries = [...this.entries.values()];
    for (const entry of entries) {
      this.cancelTimer(entry);
      entry.controller.abort();
    }
    for (const entry of entries) {
      await entry.inFlight?.catch(() => undefined);
    }

    if (removeMappings) {
      await Promise.all(
        entries.map(async (entry) => {
          entry.removing = true;
          try {
            await entry.client.removeMapping(entry.mapping);
            this.forget(entry);
            this.emit({ type: 'mapping-removed', mapping: entry.mapping });
          } catch (error) {
            this.emit({ type: 'error', error: toError(error), mappingId: entry.mapping.id });
          }
        }),
      );
    }
    this.target = undefined;
    if (removeMappings && this.entries.size === 0 && this.store !== undefined) {
      const store = this.store;
      await this.saves
        .run(() => store.clear())
        .catch((error: unknown) => {
          this.emit({ type: 'error', error: toError(error) });
        });
    } else {
      await this.save();
    }
    await this.saves.idle();
    // Whatever is left on the gateway now belongs to the snapshot, not to this manager.
    this.entries.clear();
    this.links.clear();
    this.holdDowns.clear();
  }

  // ---- internals ----

  /** The caller's signal joined with the manager's own, which `stop` fires. */
  private within(signal: AbortSignal | undefined): AbortSignal {
    return signal === undefined
      ? this.lifetime.signal
      : AbortSignal.any([signal, this.lifetime.signal]);
  }

  /** The entry with this current id, or the one an earlier id now points at. */
  private resolve(id: string): Entry | undefined {
    const direct = this.entries.get(id);
    if (direct !== undefined) {
      return direct;
    }
    const current = this.links.get(id);
    return current === undefined ? undefined : this.entries.get(current);
  }

  /** After a mapping moved from `from` to `to`: everything that led to `from` leads to `to`. */
  private repoint(from: string, to: string): void {
    for (const [key, value] of [...this.links]) {
      if (value === from) {
        this.links.set(key, to);
      }
    }
    this.links.set(from, to);
    // `to` is a real id again, for example when the port moved back.
    this.links.delete(to);
  }

  /** Drops an entry and every id that pointed at it. */
  private forget(entry: Entry): void {
    const id = entry.mapping.id;
    this.entries.delete(id);
    for (const [from, to] of [...this.links]) {
      if (to === id) {
        this.links.delete(from);
      }
    }
  }

  private requireStarted(): { target: GatewayTarget; selection: Selection } {
    if (this.target === undefined || this.selection === undefined) {
      throw invalid('the manager is not started, call start() first');
    }
    return { target: this.target, selection: this.selection };
  }

  private async fallbacks(): Promise<readonly ProtocolClient[]> {
    const selection = this.selection;
    if (selection === undefined) {
      return [];
    }
    if (this.fallbackClients.length === 0) {
      this.fallbackClients = await selection.fallbacks();
    }
    return this.fallbackClients;
  }

  private slotInUse(key: string): boolean {
    if (this.pendingSlots.has(key)) {
      return true;
    }
    for (const entry of this.entries.values()) {
      if (slotKey(entry.mapping.protocol, entry.mapping.internalPort) === key) {
        return true;
      }
    }
    return false;
  }

  private recordHoldDown(key: string, failure: unknown): void {
    if (failure instanceof PortMappingError && failure.retryAfterSeconds !== undefined) {
      this.diagnostics?.note(
        'manager',
        `holding down ${key} for ${String(failure.retryAfterSeconds)} seconds after ${failure.code}`,
      );
      this.holdDowns.set(key, {
        untilMs: this.clock.nowMs() + failure.retryAfterSeconds * 1000,
        error: failure,
      });
    }
  }

  private heldError(hold: { untilMs: number; error: PortMappingError }): PortMappingError {
    const remaining = Math.ceil((hold.untilMs - this.clock.nowMs()) / 1000);
    return new PortMappingError(hold.error.code, `${hold.error.message} (held down)`, {
      cause: hold.error,
      retryAfterSeconds: remaining,
      ...(hold.error.natProtocol === undefined ? {} : { natProtocol: hold.error.natProtocol }),
      ...(hold.error.protocolCode === undefined ? {} : { protocolCode: hold.error.protocolCode }),
    });
  }

  /**
   * The report for what has happened so far, or `undefined` when no collector was given. Real
   * addresses are replaced unless `redaction` is `none`.
   */
  getDiagnostics(options: { redaction?: RedactionMode } = {}): DiagnosticReport | undefined {
    if (this.diagnostics === undefined) {
      return undefined;
    }
    const redaction = options.redaction ?? this.reportOptions.redaction;
    return buildReport({
      collector: this.diagnostics,
      clock: this.clock,
      ...(redaction === undefined ? {} : { redaction }),
      ...(this.reportOptions.libraryVersion === undefined
        ? {}
        : { libraryVersion: this.reportOptions.libraryVersion }),
    });
  }

  private emit(event: PortManagerEvent): void {
    this.dispatch(event);
    const reason =
      event.type === 'error' || event.type === 'mapping-lost' || event.type === 'gateway-reset'
        ? event.type
        : undefined;
    if (reason === undefined || this.diagnostics === undefined || this.emittingReport) {
      return;
    }
    this.emittingReport = true;
    try {
      const report = this.getDiagnostics();
      if (report !== undefined) {
        this.dispatch({ type: 'diagnostic-report', reason, report });
      }
    } catch {
      // A report that cannot be built must not stop renewals.
    } finally {
      this.emittingReport = false;
    }
  }

  private dispatch(event: PortManagerEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // A faulty subscriber must not stop renewals.
      }
    }
  }

  /** Saves the current snapshot. Never rejects: a failed save is reported as an event. */
  private async save(): Promise<void> {
    const store = this.store;
    if (store === undefined) {
      return;
    }
    try {
      await this.saves.run(() => store.save(this.createMemento()));
    } catch (error) {
      this.emit({ type: 'error', error: toError(error) });
    }
  }

  private track(mapping: PortMapping, client: ProtocolClient): Entry {
    const entry: Entry = {
      mapping,
      client,
      controller: new AbortController(),
      cancelTimer: undefined,
      attempt: 0,
      lastAttemptMs: undefined,
      notBeforeMs: undefined,
      inFlight: undefined,
      removing: false,
    };
    this.entries.set(mapping.id, entry);
    this.schedule(entry);
    return entry;
  }

  private cancelTimer(entry: Entry): void {
    entry.cancelTimer?.();
    entry.cancelTimer = undefined;
  }

  /** Arms the timer for the next renewal attempt, or for the loss of the mapping. */
  private schedule(entry: Entry): void {
    this.cancelTimer(entry);
    if (entry.removing) {
      return;
    }
    const nowMs = this.clock.nowMs();
    const at = nextRenewalAtMs({
      mapping: entry.mapping,
      attempt: entry.attempt,
      nowMs,
      lastAttemptMs: entry.lastAttemptMs,
      notBeforeMs: entry.notBeforeMs,
      minGapMs: this.minGapMs,
      random: this.random,
    });
    if (at === undefined) {
      this.armAt(entry, entry.mapping.expiresAtMs, () => {
        this.lose(entry);
      });
      return;
    }
    this.armAt(entry, at, () => {
      this.startRenewal(entry, false);
    });
  }

  /** Runs `action` at `atMs`, splitting waits longer than a timer can hold. */
  private armAt(entry: Entry, atMs: number, action: () => void): void {
    const delay = Math.max(0, atMs - this.clock.nowMs());
    entry.cancelTimer = this.scheduler.setTimeout(
      () => {
        entry.cancelTimer = undefined;
        if (this.clock.nowMs() < atMs && delay >= MAX_TIMER_MS) {
          this.armAt(entry, atMs, action);
          return;
        }
        action();
      },
      Math.min(delay, MAX_TIMER_MS),
    );
  }

  /** Whether a renewal that just finished should still be applied to the entry. */
  private isLive(entry: Entry, id: string): boolean {
    return !entry.removing && !this.lifetime.signal.aborted && this.entries.get(id) === entry;
  }

  private lose(entry: Entry): void {
    if (entry.removing || this.entries.get(entry.mapping.id) !== entry) {
      return;
    }
    this.forget(entry);
    this.cancelTimer(entry);
    this.emit({ type: 'mapping-lost', mapping: entry.mapping });
    void this.save();
  }

  /** Starts a renewal attempt unless one is already running. */
  private startRenewal(entry: Entry, afterReset: boolean): void {
    if (entry.inFlight !== undefined || entry.removing) {
      return;
    }
    this.cancelTimer(entry);
    entry.lastAttemptMs = this.clock.nowMs();
    const running = this.renew(entry, afterReset).finally(() => {
      if (entry.inFlight === running) {
        entry.inFlight = undefined;
      }
    });
    entry.inFlight = running;
  }

  private async renew(entry: Entry, afterReset: boolean): Promise<void> {
    const previous = entry.mapping;
    let renewed: PortMapping;
    try {
      renewed = await entry.client.renewMapping(previous, { signal: entry.controller.signal });
    } catch (error) {
      if (!this.isLive(entry, previous.id)) {
        return;
      }
      entry.attempt += 1;
      if (error instanceof PortMappingError && error.retryAfterSeconds !== undefined) {
        entry.notBeforeMs = this.clock.nowMs() + error.retryAfterSeconds * 1000;
        this.diagnostics?.note(
          'manager',
          `renewal told to wait ${String(error.retryAfterSeconds)} seconds`,
        );
      }
      this.emit({ type: 'error', error: toError(error), mappingId: previous.id });
      this.schedule(entry);
      return;
    }
    if (!this.isLive(entry, previous.id)) {
      return;
    }

    if (renewed.id !== previous.id) {
      this.entries.delete(previous.id);
      this.entries.set(renewed.id, entry);
      this.repoint(previous.id, renewed.id);
    }
    entry.mapping = renewed;
    entry.attempt = 0;
    entry.lastAttemptMs = undefined;
    entry.notBeforeMs = undefined;
    this.emit({ type: 'mapping-renewed', mapping: renewed });
    if (
      renewed.externalPort !== previous.externalPort ||
      renewed.externalAddress !== previous.externalAddress
    ) {
      this.diagnostics?.note(
        'manager',
        `renewal changed the external port ${String(previous.externalPort)} to ${String(renewed.externalPort)}`,
      );
      this.emit({ type: 'mapping-changed', previous, mapping: renewed });
    }

    const reset = !afterReset && entry.client.hasGatewayReset?.(previous, renewed) === true;
    if (reset) {
      this.diagnostics?.note('manager', `${renewed.natProtocol} gateway reset detected`);
      this.emit({ type: 'gateway-reset', natProtocol: renewed.natProtocol });
      // The other mappings are probably gone too. Renewing a forgotten mapping recreates it.
      for (const other of [...this.entries.values()]) {
        if (other !== entry) {
          this.startRenewal(other, true);
        }
      }
    }
    this.schedule(entry);
    await this.save();
  }

  private async recoverOne(
    old: PortMapping,
    policy: RecoveryPolicy,
    target: GatewayTarget,
    signal: AbortSignal,
    links: Readonly<Record<string, string>>,
  ): Promise<RecoveryResult> {
    if (!sameTarget(old.target, target)) {
      return {
        id: old.id,
        outcome: 'skipped',
        error: invalid(`mapping ${old.id} belongs to another gateway or interface`),
      };
    }
    if (this.resolve(old.id) !== undefined) {
      return {
        id: old.id,
        outcome: 'skipped',
        error: invalid(`mapping ${old.id} is already managed`),
      };
    }
    if (policy === 'adopt' && this.slotInUse(slotKey(old.protocol, old.internalPort))) {
      return {
        id: old.id,
        outcome: 'skipped',
        error: invalid(`${old.protocol} port ${String(old.internalPort)} is already mapped`),
      };
    }
    const client = this.clients.find((candidate) => candidate.natProtocol === old.natProtocol);
    if (client === undefined) {
      return {
        id: old.id,
        outcome: 'failed',
        error: new PortMappingError(
          PortMappingErrorCode.UNSUPPORTED_PROTOCOL,
          `protocol ${old.natProtocol} is not enabled`,
        ),
      };
    }
    try {
      if (policy === 'release') {
        await client.removeMapping(old, { signal });
        this.emit({ type: 'mapping-removed', mapping: old });
        return { id: old.id, outcome: 'released' };
      }
      const renewed = await client.renewMapping(old, { signal });
      this.track(renewed, client);
      if (renewed.id !== old.id) {
        this.repoint(old.id, renewed.id);
      }
      for (const [from, to] of Object.entries(links)) {
        if (to === old.id && from !== renewed.id) {
          this.links.set(from, renewed.id);
        }
      }
      this.emit({ type: 'mapping-added', mapping: renewed });
      return { id: old.id, outcome: 'adopted' };
    } catch (error) {
      return { id: old.id, outcome: 'failed', error: toError(error) };
    }
  }
}
