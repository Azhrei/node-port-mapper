import { describe, expect, it } from 'vitest';
import { detectPcpServerReset } from '../src/protocols/pcp/server-reset.js';

const at = (epochSeconds: number, seconds: number) => ({
  epochSeconds,
  observedAtMs: 1_000_000 + seconds * 1000,
});

describe('detectPcpServerReset', () => {
  it('is false when the server clock keeps pace', () => {
    expect(detectPcpServerReset(at(1000, 0), at(1100, 100))).toBe(false);
    expect(detectPcpServerReset(at(1000, 0), at(1000, 0))).toBe(false);
  });

  it('tolerates one second backwards and flags two', () => {
    expect(detectPcpServerReset(at(1000, 0), at(999, 0))).toBe(false);
    expect(detectPcpServerReset(at(1000, 0), at(998, 0))).toBe(true);
  });

  it('flags a reboot where the epoch restarted from a small number', () => {
    expect(detectPcpServerReset(at(50_000, 0), at(30, 60))).toBe(true);
  });

  it('flags a server clock more than 1/16 fast, with two seconds of slack', () => {
    // client_delta + 2 < server_delta - server_delta / 16
    expect(detectPcpServerReset(at(0, 0), at(110, 100))).toBe(true);
    expect(detectPcpServerReset(at(0, 0), at(108, 100))).toBe(false);
  });

  it('flags a server clock more than 1/16 slow, with two seconds of slack', () => {
    // server_delta + 2 < client_delta - client_delta / 16
    expect(detectPcpServerReset(at(0, 0), at(100, 110))).toBe(true);
    expect(detectPcpServerReset(at(0, 0), at(100, 108))).toBe(false);
  });

  it('does not use the NAT-PMP tolerance of 7/8', () => {
    // 100 seconds locally and 90 on the server is slow by more than 1/16 even with slack
    expect(detectPcpServerReset(at(0, 0), at(90, 100))).toBe(true);
  });

  it('treats a local clock that went backwards as no time elapsed', () => {
    expect(detectPcpServerReset(at(1000, 10), at(1000, 0))).toBe(false);
    expect(detectPcpServerReset(at(1000, 10), at(1100, 0))).toBe(true);
  });
});
