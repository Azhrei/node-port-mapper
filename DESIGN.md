# Node Port Mapper - Architecture & Design

## 1. Overview
A modern, modular TypeScript library for managing NAT port mappings across PCP, NAT-PMP, and UPnP protocols. Designed with strict dependency injection for testability and a Memento pattern for crash recovery.

## 2. System Components
- **PortManager**: Orchestrates probing, mapping, renewal, and recovery across network interfaces.
- **ProtocolClient**: Standardized interface implemented by `PCPClient`, `NATPMPClient`, and `UPnPClient`.
- **NetworkTransport**: Abstracted network layer (UDP/TCP) allowing seamless mocking in unit tests.
- **MappingMemento**: Persistent state snapshot enabling post-crash ownership reconciliation.
