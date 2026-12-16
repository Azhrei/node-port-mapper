import { isIPv4 } from 'node:net';
import { PortMappingError, PortMappingErrorCode } from '../../errors/port-mapping-error.js';
import type { NetworkTransport, UdpSocket } from '../../network/transport.js';
import { udpExchange, type RetryPolicy } from '../../network/udp-exchange.js';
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
import { detectGatewayReset, epochObservationOf } from './gateway-reset.js';
import {
  NAT_PMP_PORT,
  OPCODE_PUBLIC_ADDRESS,
  RESPONSE_FLAG,
  decodeResponse,
  encodeMapRequest,
  encodePublicAddressRequest,
  mapOpcode,
  type MappingResponse,
  type NatPmpResponse,
} from './codec.js';
import { NatPmpResultCode, natPmpError } from './result-codes.js';

/** RFC 6886 section 3.1: 250 ms doubling, 9 attempts, about 128 seconds in total. */
const DEFAULT_RETRY: RetryPolicy = { initialDelayMs: 250, maxAttempts: 9 };
/** A short schedule for discovery and the extra address lookup, about 3.75 seconds in total. */
const DEFAULT_PROBE_RETRY: RetryPolicy = { initialDelayMs: 250, maxAttempts: 4 };

export interface NatPmpClientOptions {
  readonly transport: NetworkTransport;
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  /** Port the gateway listens on. Defaults to 5351. */
  readonly gatewayPort?: number;
  /** Schedule for mapping requests. Defaults to the RFC schedule. */
  readonly retry?: RetryPolicy;
  /** Schedule for `probe` and for the address lookup inside `addMapping`. */
  readonly probeRetry?: RetryPolicy;
  /** Where to explain why a reply was ignored. See `design/diagnostics.md`. */
  readonly diagnostics?: DiagnosticNotes;
}

function failure(code: PortMappingErrorCode, message: string, cause?: unknown): PortMappingError {
  return new PortMappingError(code, message, {
    natProtocol: 'nat-pmp',
    ...(cause === undefined ? {} : { cause }),
  });
}

/**
 * Decides whether a decoded reply answers the request that was sent.
 * Replies for other requests are ignored. A reply of the right type that is too short fails
 * the call. An unsupported-version reply is accepted whatever its opcode, because the RFC
 * does not give it the usual response opcode.
 */
function answerFor(
  expectedOpcode: number,
  internalPort?: number,
): (response: NatPmpResponse) => NatPmpResponse | undefined {
  return (response) => {
    switch (response.kind) {
      case 'failure':
        return response.resultCode === NatPmpResultCode.UNSUPPORTED_VERSION ||
          response.opcode === expectedOpcode
          ? response
          : undefined;
      case 'malformed':
        if (response.opcode !== expectedOpcode) {
          return undefined;
        }
        throw failure(
          PortMappingErrorCode.INVALID_RESPONSE,
          'the gateway sent a NAT-PMP reply that is too short',
        );
      case 'publicAddress':
        return response.opcode === expectedOpcode ? response : undefined;
      case 'mapping':
        return response.opcode === expectedOpcode && response.internalPort === internalPort
          ? response
          : undefined;
    }
  };
}

/** NAT-PMP (RFC 6886) over the injected transport. IPv4 only. */
export class NatPmpClient implements ProtocolClient {
  readonly natProtocol: NatProtocol = 'nat-pmp';

  private readonly transport: NetworkTransport;
  private readonly clock: Clock;
  private readonly scheduler: Scheduler;
  private readonly gatewayPort: number;
  private readonly retry: RetryPolicy;
  private readonly probeRetry: RetryPolicy;
  private readonly diagnostics: DiagnosticNotes | undefined;

  constructor(options: NatPmpClientOptions) {
    this.diagnostics = options.diagnostics;
    this.transport = options.transport;
    this.clock = options.clock;
    this.scheduler = options.scheduler;
    this.gatewayPort = options.gatewayPort ?? NAT_PMP_PORT;
    this.retry = options.retry ?? DEFAULT_RETRY;
    this.probeRetry = options.probeRetry ?? DEFAULT_PROBE_RETRY;
    if (!Number.isInteger(this.gatewayPort) || this.gatewayPort < 1 || this.gatewayPort > 65535) {
      throw new PortMappingError(
        PortMappingErrorCode.INVALID_ARGUMENT,
        `gatewayPort must be an integer from 1 to 65535, got ${String(this.gatewayPort)}`,
      );
    }
  }

  /** Whether the epochs of two grants show that the gateway restarted between them. */
  hasGatewayReset(previous: PortMapping, current: PortMapping): boolean {
    const before = epochObservationOf(previous);
    const after = epochObservationOf(current);
    return before !== undefined && after !== undefined && detectGatewayReset(before, after);
  }

  /**
   * Resolves true if the gateway answers NAT-PMP, and false if it stays silent, answers with
   * an unsupported version, sends something malformed, or if either address is not IPv4.
   */
  async probe(target: GatewayTarget, options: CallOptions = {}): Promise<boolean> {
    if (!isIPv4(target.interfaceAddress) || !isIPv4(target.gatewayAddress)) {
      return false;
    }
    try {
      const response = await this.exchange(
        target,
        encodePublicAddressRequest(),
        answerFor(RESPONSE_FLAG + OPCODE_PUBLIC_ADDRESS),
        this.probeRetry,
        options.signal,
      );
      return !(
        response.kind === 'failure' && response.resultCode === NatPmpResultCode.UNSUPPORTED_VERSION
      );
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
    this.requireIPv4(target);

    const response = await this.requestMapping(
      target,
      {
        protocol: request.protocol,
        internalPort: request.internalPort,
        suggestedExternalPort: request.externalPort ?? 0,
        lifetimeSeconds: request.lifetimeSeconds,
      },
      options.signal,
    );

    const mapping = this.buildMapping(target, request.protocol, response, request.description);
    const externalAddress = await this.tryExternalAddress(target, options.signal);
    return externalAddress === undefined ? mapping : { ...mapping, externalAddress };
  }

  /**
   * Repeats the mapping request with the granted external port and lifetime. The result may
   * have a different external port if the gateway lost the old mapping.
   */
  async renewMapping(mapping: PortMapping, options: CallOptions = {}): Promise<PortMapping> {
    this.requireNatPmpMapping(mapping);

    const response = await this.requestMapping(
      mapping.target,
      {
        protocol: mapping.protocol,
        internalPort: mapping.internalPort,
        suggestedExternalPort: mapping.externalPort,
        lifetimeSeconds: mapping.lifetimeSeconds,
      },
      options.signal,
    );

    const renewed = this.buildMapping(
      mapping.target,
      mapping.protocol,
      response,
      mapping.description,
    );
    return mapping.externalAddress === undefined
      ? renewed
      : { ...renewed, externalAddress: mapping.externalAddress };
  }

  /** Deletes the mapping. Deleting one that is already gone succeeds. */
  async removeMapping(mapping: PortMapping, options: CallOptions = {}): Promise<void> {
    this.requireNatPmpMapping(mapping);

    await this.requestMapping(
      mapping.target,
      {
        protocol: mapping.protocol,
        internalPort: mapping.internalPort,
        suggestedExternalPort: 0,
        lifetimeSeconds: 0,
      },
      options.signal,
    );
  }

  /** Asks the gateway for its external IPv4 address. */
  async getExternalAddress(target: GatewayTarget, options: CallOptions = {}): Promise<string> {
    this.requireIPv4(target);
    const response = await this.exchange(
      target,
      encodePublicAddressRequest(),
      answerFor(RESPONSE_FLAG + OPCODE_PUBLIC_ADDRESS),
      this.retry,
      options.signal,
    );
    if (response.kind === 'failure') {
      throw natPmpError(response.resultCode, 'public address request');
    }
    if (response.kind !== 'publicAddress') {
      throw failure(PortMappingErrorCode.INVALID_RESPONSE, 'unexpected reply to address request');
    }
    return response.address;
  }

  private requireIPv4(target: GatewayTarget): void {
    if (!isIPv4(target.interfaceAddress) || !isIPv4(target.gatewayAddress)) {
      throw failure(PortMappingErrorCode.UNSUPPORTED_PROTOCOL, 'NAT-PMP supports IPv4 only');
    }
  }

  private requireNatPmpMapping(mapping: PortMapping): void {
    if (mapping.natProtocol !== 'nat-pmp') {
      throw new PortMappingError(
        PortMappingErrorCode.INVALID_ARGUMENT,
        `mapping ${mapping.id} was not made with NAT-PMP`,
      );
    }
    this.requireIPv4(mapping.target);
  }

  private async requestMapping(
    target: GatewayTarget,
    fields: {
      protocol: TransportProtocol;
      internalPort: number;
      suggestedExternalPort: number;
      lifetimeSeconds: number;
    },
    signal: AbortSignal | undefined,
  ): Promise<MappingResponse> {
    const response = await this.exchange(
      target,
      encodeMapRequest(fields),
      answerFor(RESPONSE_FLAG + mapOpcode(fields.protocol), fields.internalPort),
      this.retry,
      signal,
    );
    if (response.kind === 'failure') {
      throw natPmpError(response.resultCode, 'mapping request');
    }
    if (response.kind !== 'mapping') {
      throw failure(PortMappingErrorCode.INVALID_RESPONSE, 'unexpected reply to mapping request');
    }
    return response;
  }

  /** The address lookup after a mapping exists is best effort, so every failure is swallowed. */
  private async tryExternalAddress(
    target: GatewayTarget,
    signal: AbortSignal | undefined,
  ): Promise<string | undefined> {
    try {
      const response = await this.exchange(
        target,
        encodePublicAddressRequest(),
        answerFor(RESPONSE_FLAG + OPCODE_PUBLIC_ADDRESS),
        this.probeRetry,
        signal,
      );
      return response.kind === 'publicAddress' ? response.address : undefined;
    } catch {
      return undefined;
    }
  }

  private buildMapping(
    target: GatewayTarget,
    protocol: TransportProtocol,
    response: MappingResponse,
    description: string | undefined,
  ): PortMapping {
    if (response.externalPort === 0 || response.lifetimeSeconds === 0) {
      throw failure(
        PortMappingErrorCode.INVALID_RESPONSE,
        'the gateway reported success but granted no port or lifetime',
      );
    }
    const createdAtMs = this.clock.nowMs();
    return {
      id: createMappingId({
        natProtocol: 'nat-pmp',
        gatewayAddress: target.gatewayAddress,
        protocol,
        externalPort: response.externalPort,
      }),
      natProtocol: 'nat-pmp',
      target: { interfaceAddress: target.interfaceAddress, gatewayAddress: target.gatewayAddress },
      protocol,
      internalPort: response.internalPort,
      externalPort: response.externalPort,
      lifetimeSeconds: response.lifetimeSeconds,
      createdAtMs,
      expiresAtMs: createdAtMs + response.lifetimeSeconds * 1000,
      ...(description === undefined ? {} : { description }),
      protocolData: { gatewayEpochSeconds: String(response.epochSeconds) },
    };
  }

  /** One request and reply on its own socket, which is always closed afterwards. */
  private async exchange(
    target: GatewayTarget,
    request: Uint8Array,
    accept: (response: NatPmpResponse) => NatPmpResponse | undefined,
    retry: RetryPolicy,
    signal: AbortSignal | undefined,
  ): Promise<NatPmpResponse> {
    const socket = await this.openSocket(target);
    try {
      return await udpExchange({
        socket,
        request,
        port: this.gatewayPort,
        address: target.gatewayAddress,
        retry,
        scheduler: this.scheduler,
        ...(signal === undefined ? {} : { signal }),
        accept: (message) => {
          const from = `${message.address}:${String(message.port)}`;
          if (message.address !== target.gatewayAddress || message.port !== this.gatewayPort) {
            this.diagnostics?.note('nat-pmp', 'ignored a reply from another source', {
              from,
              expected: `${target.gatewayAddress}:${String(this.gatewayPort)}`,
            });
            return undefined;
          }
          const response = decodeResponse(message.data);
          if (response === undefined) {
            this.diagnostics?.note(
              'nat-pmp',
              'ignored a reply that is not a valid NAT-PMP response',
              {
                from,
                bytes: message.data.length,
              },
            );
            return undefined;
          }
          const accepted = accept(response);
          if (accepted === undefined) {
            this.diagnostics?.note('nat-pmp', 'ignored a reply that does not answer this request', {
              from,
            });
          }
          return accepted;
        },
      });
    } finally {
      socket.close();
    }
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
