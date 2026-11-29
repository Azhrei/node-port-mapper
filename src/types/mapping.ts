export interface PortMapping {
  id: string;                 // Unique UUID / Hash
  internalPort: number;
  externalPort: number;
  protocol: 'TCP' | 'UDP';
  interfaceIp: string;
  gatewayIp: string;
  lifetimeSeconds: number;
  createdAt: number;
  clientMetadata?: string;    // E.g., Instance ID / App signature
}

export interface MappingMemento {
  instanceId: string;         // Identifies the specific app incarnation
  timestamp: number;
  mappings: PortMapping[];
}
