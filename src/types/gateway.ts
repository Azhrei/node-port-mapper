/** The local interface and the gateway reached through it. */
export interface GatewayTarget {
  /** Local IPv4 or IPv6 address. It is also the internal client address of a mapping. */
  readonly interfaceAddress: string;
  readonly gatewayAddress: string;
}
