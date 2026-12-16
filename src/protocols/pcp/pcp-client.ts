import { isIP } from 'node:net';
import { PortMappingError, PortMappingErrorCode } from '../../errors/port-mapping-error.js';
import type { NetworkTransport, UdpSocket } from '../../network/transport.js';
import { udpExchange, type RetryPolicy } from '../../network/udp-exchange.js';
import { toHex, type RandomSource } from '../../random/random-source.js';
import type { Clock } from '../../time/clock.js';
import type { Scheduler } from '../../time/scheduler.js';
import type { GatewayTarget } from '../../types/gateway.js';
import { createMappingId } from '../../types/mapping-id.js';
import type {
  MappingRequest,
  NatProtocol,
  PortMapping,
  TransportProtocol,
} from '../../types/mapping.js';
import { validateMappingRequest } from '../../types/validation.js';
import type { DiagnosticNotes } from '../../diagnostics/trace-entry.js';
import type { CallOptions, ProtocolClient } from '../protocol-client.js';
import {
  MAP_DATA_LENGTH,
  NONCE_LENGTH,
  OPCODE_ANNOUNCE,
  OPCODE_MAP,
  PCP_PORT,
  decodeMapData,
  decodeResponse,
  encodeAnnounce,
  encodeMapRequest,
  externalAddressText,
  nonceFromHex,
  protocolNumber,
  type PcpResponse,
} from './codec.js';
import { epochObservationOf } from '../nat-pmp/gateway-reset.js';
import { detectPcpServerReset } from './server-reset.js';
import { isGlobalIPv6, isUnspecified, toPcpBytes, unspecifiedAddress } from './ip-address.js';
import { pcpError, PcpResultCode } from './result-codes.js';

/** RFC 6887 section 8.1.1: 3 seconds, doubling to at most 1024 seconds, jitter of 10 percent. */
const DEFAULT_RETRY: RetryPolicy = {
  initialDelayMs: 3000,
  maxAttempts: 5,
  maxDelayMs: 1_024_000,
  jitter: 0.1,
};
/** Discovery on a local network answers in milliseconds, so the RFC schedule is far too slow. */
const DEFAULT_PROBE_RETRY: RetryPolicy = { initialDelayMs: 1000, maxAttempts: 3, jitter: 0.1 };
/** RFC 6887 section 15 treats anything longer than a day as a mistake. */
const MAX_LIFETIME_SECONDS = 86_400;

export interface PcpClientOptions {
  readonly transport: NetworkTransport;
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  /** Source of nonces and retry jitter. */
  readonly random: RandomSource;
  /** Port the gateway listens on. Defaults to 5351. */
  readonly gatewayPort?: number;
  /** Schedule for mapping requests. Defaults to the RFC schedule limited to 5 attempts. */
  readonly retry?: RetryPolicy;
  /** Schedule for `probe`. */
  readonly probeRetry?: RetryPolicy;
  /** Where to explain why a reply was ignored. See `design/diagnostics.md`. */
  readonly diagnostics?: DiagnosticNotes;
}

function failure(code: PortMappingErrorCode, message: string, cause?: unknown): PortMappingError {
  return new PortMappingError(code, message, {
    natProtocol: 'pcp',
    ...(cause === undefined ? {} : { cause }),
  });
}

/** What `exchange` resolves with. */
type Reply =
  | { readonly kind: 'unsupportedVersion' }
  | { readonly kind: 'announce'; readonly response: PcpResponse }
  | { readonly kind: 'map'; readonly response: PcpResponse; readonly data: Uint8Array };

interface MapFields {
  readonly clientAddress: string;
  readonly nonce: Uint8Array;
  readonly protocol: TransportProtocol;
  readonly internalPort: number;
  readonly suggestedExternalPort: number;
  readonly suggestedExternalAddress: string;
  readonly lifetimeSeconds: number;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/** PCP (RFC 6887) with the MAP and ANNOUNCE opcodes, over the injected transport. */
export class PcpClient implements ProtocolClient {
  readonly natProtocol: NatProtocol = 'pcp';

  private readonly transport: NetworkTransport;
  private readonly clock: Clock;
  private readonly scheduler: Scheduler;
  private readonly random: RandomSource;
  private readonly gatewayPort: number;
  private readonly retry: RetryPolicy;
  private readonly probeRetry: RetryPolicy;
  private readonly diagnostics: DiagnosticNotes | undefined;

  constructor(options: PcpClientOptions) {
    this.diagnostics = options.diagnostics;
    this.transport = options.transport;
    this.clock = options.clock;
    this.scheduler = options.scheduler;
    this.random = options.random;
    this.gatewayPort = options.gatewayPort ?? PCP_PORT;
    this.retry = options.retry ?? DEFAULT_RETRY;
    this.probeRetry = options.probeRetry ?? DEFAULT_PROBE_RETRY;
    if (!Number.isInteger(this.gatewayPort) || this.gatewayPort < 1 || this.gatewayPort > 65535) {
      throw new PortMappingError(
        PortMappingErrorCode.INVALID_ARGUMENT,
        `gatewayPort must be an integer from 1 to 65535, got ${String(this.gatewayPort)}`,
      );
    }
  }

  /** Whether the epochs of two grants show that the server lost its state between them. */
  hasGatewayReset(previous: PortMapping, current: PortMapping): boolean {
    const before = epochObservationOf(previous);
    const after = epochObservationOf(current);
    return before !== undefined && after !== undefined && detectPcpServerReset(before, after);
  }

  /**
   * Sends ANNOUNCE. Resolves true when the gateway answers PCP version 2, even with an error,
   * and false when it is silent, answers with an unsupported version (a NAT-PMP only gateway),
   * sends something malformed, or when the addresses cannot be used.
   */
  async probe(target: GatewayTarget, options: CallOptions = {}): Promise<boolean> {
    if (this.addressProblem(target) !== undefined) {
      return false;
    }
    try {
      const reply = await this.exchange(
        target,
        encodeAnnounce(target.interfaceAddress),
        OPCODE_ANNOUNCE,
        undefined,
        this.probeRetry,
        options.signal,
      );
      return reply.kind !== 'unsupportedVersion';
    } catch (error) {
      if (
        error instanceof PortMappingError &&
        (error.code === PortMappingErrorCode.NETWORK_TIMEOUT ||
          error.code === PortMappingErrorCode.INVALID_RESPONSE)
      ) {
        return false;
      }
      throw error;
    }
  }

  async addMapping(
    target: GatewayTarget,
    request: MappingRequest,
    options: CallOptions = {},
  ): Promise<PortMapping> {
    validateMappingRequest(request);
    this.requireUsable(target);

    const nonce = this.random.bytes(NONCE_LENGTH);
    const reply = await this.requestMapping(
      target,
      {
        clientAddress: target.interfaceAddress,
        nonce,
        protocol: request.protocol,
        internalPort: request.internalPort,
        suggestedExternalPort: request.externalPort ?? 0,
        suggestedExternalAddress: this.anyAddress(target),
        lifetimeSeconds: request.lifetimeSeconds,
      },
      options.signal,
    );
    return this.buildMapping(target, request.protocol, reply, request.description, nonce);
  }

  /**
   * Repeats the MAP request with the stored nonce, asking for the granted address, port, and
   * lifetime so a gateway that lost its state can recreate the mapping unchanged. The result
   * may still have a different port.
   */
  async renewMapping(mapping: PortMapping, options: CallOptions = {}): Promise<PortMapping> {
    const nonce = this.requirePcpMapping(mapping);
    const reply = await this.requestMapping(
      mapping.target,
      {
        clientAddress: mapping.target.interfaceAddress,
        nonce,
        protocol: mapping.protocol,
        internalPort: mapping.internalPort,
        suggestedExternalPort: mapping.externalPort,
        suggestedExternalAddress: mapping.externalAddress ?? this.anyAddress(mapping.target),
        lifetimeSeconds: mapping.lifetimeSeconds,
      },
      options.signal,
    );
    return this.buildMapping(mapping.target, mapping.protocol, reply, mapping.description, nonce);
  }

  /** Deletes the mapping. Deleting one that is already gone succeeds. */
  async removeMapping(mapping: PortMapping, options: CallOptions = {}): Promise<void> {
    const nonce = this.requirePcpMapping(mapping);
    await this.requestMapping(
      mapping.target,
      {
        clientAddress: mapping.target.interfaceAddress,
        nonce,
        protocol: mapping.protocol,
        internalPort: mapping.internalPort,
        suggestedExternalPort: 0,
        suggestedExternalAddress: this.anyAddress(mapping.target),
        lifetimeSeconds: 0,
      },
      options.signal,
    );
  }

  /** The all-zeros address of the target family. */
  private anyAddress(target: GatewayTarget): string {
    return unspecifiedAddress(isIP(target.interfaceAddress) === 4 ? 4 : 6);
  }

  /** Why the target cannot be used, or `undefined` when it can. */
  private addressProblem(
    target: GatewayTarget,
  ): { code: PortMappingErrorCode; message: string } | undefined {
    const family = isIP(target.interfaceAddress);
    if (family === 0 || isIP(target.gatewayAddress) !== family) {
      return {
        code: PortMappingErrorCode.INVALID_ARGUMENT,
        message: 'interfaceAddress and gatewayAddress must be IP addresses of the same family',
      };
    }
    if (target.interfaceAddress.includes('%') || target.gatewayAddress.includes('%')) {
      return {
        code: PortMappingErrorCode.UNSUPPORTED_PROTOCOL,
        message: 'IPv6 addresses with a zone identifier are not supported',
      };
    }
    if (family === 6 && !isGlobalIPv6(toPcpBytes(target.interfaceAddress))) {
      return {
        code: PortMappingErrorCode.UNSUPPORTED_PROTOCOL,
        message:
          'PCP needs a globally reachable IPv6 source address, not link-local or unique local',
      };
    }
    return undefined;
  }

  private requireUsable(target: GatewayTarget): void {
    const problem = this.addressProblem(target);
    if (problem !== undefined) {
      throw failure(problem.code, problem.message);
    }
  }

  private requirePcpMapping(mapping: PortMapping): Uint8Array {
    if (mapping.natProtocol !== 'pcp') {
      throw new PortMappingError(
        PortMappingErrorCode.INVALID_ARGUMENT,
        `mapping ${mapping.id} was not made with PCP`,
      );
    }
    const nonce = nonceFromHex(mapping.protocolData?.['nonce']);
    if (nonce === undefined) {
      throw new PortMappingError(
        PortMappingErrorCode.INVALID_ARGUMENT,
        `mapping ${mapping.id} has no valid PCP nonce`,
      );
    }
    this.requireUsable(mapping.target);
    return nonce;
  }

  private async requestMapping(
    target: GatewayTarget,
    fields: MapFields,
    signal: AbortSignal | undefined,
  ): Promise<{ response: PcpResponse; data: Uint8Array }> {
    const reply = await this.exchange(
      target,
      encodeMapRequest(fields),
      OPCODE_MAP,
      fields,
      this.retry,
      signal,
    );
    if (reply.kind === 'unsupportedVersion') {
      throw pcpError(PcpResultCode.UNSUPP_VERSION, 'mapping request');
    }
    if (reply.kind !== 'map') {
      throw failure(PortMappingErrorCode.INVALID_RESPONSE, 'unexpected reply to mapping request');
    }
    if (reply.response.resultCode !== PcpResultCode.SUCCESS) {
      throw pcpError(reply.response.resultCode, 'mapping request', reply.response.lifetimeSeconds);
    }
    return reply;
  }

  private buildMapping(
    target: GatewayTarget,
    protocol: TransportProtocol,
    reply: { response: PcpResponse; data: Uint8Array },
    description: string | undefined,
    nonce: Uint8Array,
  ): PortMapping {
    const map = decodeMapData(reply.data);
    if (map === undefined) {
      throw failure(PortMappingErrorCode.INVALID_RESPONSE, 'the MAP reply is too short');
    }
    if (map.externalPort === 0 || reply.response.lifetimeSeconds === 0) {
      throw failure(
        PortMappingErrorCode.INVALID_RESPONSE,
        'the gateway reported success but granted no port or lifetime',
      );
    }
    const lifetimeSeconds = Math.min(reply.response.lifetimeSeconds, MAX_LIFETIME_SECONDS);
    const createdAtMs = this.clock.nowMs();
    return {
      id: createMappingId({
        natProtocol: 'pcp',
        gatewayAddress: target.gatewayAddress,
        protocol,
        externalPort: map.externalPort,
      }),
      natProtocol: 'pcp',
      target: { interfaceAddress: target.interfaceAddress, gatewayAddress: target.gatewayAddress },
      protocol,
      internalPort: map.internalPort,
      externalPort: map.externalPort,
      ...(isUnspecified(map.externalAddress) ? {} : { externalAddress: externalAddressText(map) }),
      lifetimeSeconds,
      createdAtMs,
      expiresAtMs: createdAtMs + lifetimeSeconds * 1000,
      ...(description === undefined ? {} : { description }),
      protocolData: {
        nonce: toHex(nonce),
        gatewayEpochSeconds: String(reply.response.epochSeconds),
      },
    };
  }

  /**
   * One request and reply on its own socket, which is always closed afterwards.
   * `fields` is given for MAP so the reply can be matched on nonce, protocol, and port.
   */
  private async exchange(
    target: GatewayTarget,
    request: Uint8Array,
    opcode: number,
    fields: MapFields | undefined,
    retry: RetryPolicy,
    signal: AbortSignal | undefined,
  ): Promise<Reply> {
    const socket = await this.openSocket(target);
    try {
      return await udpExchange<Reply>({
        socket,
        request,
        port: this.gatewayPort,
        address: target.gatewayAddress,
        retry,
        scheduler: this.scheduler,
        random: this.random,
        ...(signal === undefined ? {} : { signal }),
        accept: (message) => {
          const from = `${message.address}:${String(message.port)}`;
          if (message.address !== target.gatewayAddress || message.port !== this.gatewayPort) {
            this.diagnostics?.note('pcp', 'ignored a reply from another source', {
              from,
              expected: `${target.gatewayAddress}:${String(this.gatewayPort)}`,
            });
            return undefined;
          }
          const decoded = decodeResponse(message.data);
          if (decoded === undefined) {
            this.diagnostics?.note('pcp', 'ignored a reply that is not a valid PCP response', {
              from,
              bytes: message.data.length,
            });
            return undefined;
          }
          if (decoded.kind === 'unsupportedVersion') {
            return { kind: 'unsupportedVersion' };
          }
          if (decoded.opcode !== opcode) {
            this.diagnostics?.note('pcp', 'ignored a reply with another opcode', {
              from,
              got: decoded.opcode,
              expected: opcode,
            });
            return undefined;
          }
          if (fields === undefined) {
            return { kind: 'announce', response: decoded };
          }
          const matched = this.matchMap(decoded, fields);
          if (matched === undefined) {
            this.diagnostics?.note(
              'pcp',
              'ignored a MAP reply that does not match the request (nonce, protocol, or internal port)',
              { from },
            );
          }
          return matched;
        },
      });
    } finally {
      socket.close();
    }
  }

  /**
   * An error reply echoes the whole request, so a shorter one cannot be ours and is ignored.
   * A successful reply that is too short fails the call instead of waiting.
   */
  private matchMap(response: PcpResponse, fields: MapFields): Reply | undefined {
    if (response.data.length < MAP_DATA_LENGTH) {
      if (response.resultCode !== PcpResultCode.SUCCESS) {
        return undefined;
      }
      throw failure(
        PortMappingErrorCode.INVALID_RESPONSE,
        'the gateway sent a MAP reply that is too short',
      );
    }
    const map = decodeMapData(response.data);
    if (
      map === undefined ||
      !sameBytes(map.nonce, fields.nonce) ||
      map.protocolNumber !== protocolNumber(fields.protocol) ||
      map.internalPort !== fields.internalPort
    ) {
      return undefined;
    }
    return { kind: 'map', response, data: response.data };
  }

  private async openSocket(target: GatewayTarget): Promise<UdpSocket> {
    try {
      return await this.transport.openUdpSocket({ localAddress: target.interfaceAddress });
    } catch (error) {
      throw error instanceof PortMappingError
        ? error
        : failure(
            PortMappingErrorCode.NETWORK_ERROR,
            `could not open a UDP socket on ${target.interfaceAddress}`,
            error,
          );
    }
  }
}
