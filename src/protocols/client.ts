import { PortMapping } from '../types/mapping';

export interface ProtocolClient {
  probe(interfaceIp: string, gatewayIp: string): Promise<boolean>;
  addMapping(params: {
    interfaceIp: string;
    gatewayIp: string;
    internalPort: number;
    externalPort: number;
    protocol: 'TCP' | 'UDP';
    lifetime: number;
  }): Promise<PortMapping>;
  removeMapping(mapping: PortMapping): Promise<boolean>;
  listMappings?(gatewayIp: string): Promise<PortMapping[]>;
}
