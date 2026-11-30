import { describe, expect, it } from 'vitest';
import { NodeNetworkTransport, type HttpRequest, type HttpResponse } from '../src/index.js';
import { MAX_RESPONSE_BYTES } from '../src/network/node-http.js';
import { FakeClock } from './doubles/fake-clock.js';
import { FakeNodeApi } from './doubles/fake-node-api.js';

const getRequest: HttpRequest = { method: 'GET', url: 'http://192.168.1.1:5000/rootDesc.xml' };

function setup(options: { httpTimeoutMs?: number } = {}) {
  const api = new FakeNodeApi();
  const clock = new FakeClock();
  const transport = new NodeNetworkTransport({ api, scheduler: clock, ...options });
  /** Starts a request and returns a promise that settles to the value or the error. */
  function start(request: HttpRequest = getRequest) {
    return transport.httpRequest(request).then(
      (value: HttpResponse) => ({ value }),
      (error: unknown) => ({ error }),
    );
  }
  return { api, clock, transport, start };
}

describe('NodeNetworkTransport.httpRequest', () => {
  it('returns the status, lowercased headers, and the body', async () => {
    const { api, start } = setup();
    const outcome = start();

    api.respond(0, {
      status: 200,
      headers: { 'Content-Type': 'text/xml', Server: 'router' },
      chunks: ['<root>', '</root>'],
    });

    expect(await outcome).toEqual({
      value: {
        status: 200,
        headers: { 'content-type': 'text/xml', server: 'router' },
        body: '<root></root>',
      },
    });
  });

  it('decodes a multi-byte character split across chunks', async () => {
    const { api, start } = setup();
    const outcome = start();
    const bytes = Buffer.from('héllo', 'utf8');

    api.respond(0, { chunks: [bytes.subarray(0, 2), bytes.subarray(2)] });

    expect(await outcome).toMatchObject({ value: { body: 'héllo' } });
  });

  it('joins a header that arrives several times with a comma and a space', async () => {
    const { api, start } = setup();
    const outcome = start();

    api.respond(0, { headers: { 'set-cookie': ['a=1', 'b=2'] } });

    expect(await outcome).toMatchObject({ value: { headers: { 'set-cookie': 'a=1, b=2' } } });
  });

  it.each([404, 500, 302])('resolves with status %i instead of rejecting', async (status) => {
    const { api, start } = setup();
    const outcome = start();

    api.respond(0, { status, chunks: ['fault'] });

    expect(await outcome).toMatchObject({ value: { status, body: 'fault' } });
  });

  it('sends the method, a plain agent, and no keep-alive', async () => {
    const { api, start } = setup();
    const outcome = start();

    const recorded = api.requests[0];
    expect(recorded?.url.href).toBe('http://192.168.1.1:5000/rootDesc.xml');
    expect(recorded?.options).toMatchObject({
      method: 'GET',
      agent: false,
      headers: { Connection: 'close' },
    });
    expect(recorded?.request.ended).toBe(true);
    expect(recorded?.request.written).toBeUndefined();
    api.respond(0);
    await outcome;
  });

  it('connects to a link local host with its zone', async () => {
    const { api, start } = setup();
    const outcome = start({ method: 'GET', url: 'http://[fe80::1]:5000/d.xml', zoneId: 'eth0' });

    expect(api.requests[0]?.options).toMatchObject({ hostname: 'fe80::1%eth0' });
    api.respond(0);
    await outcome;
  });

  it('leaves the host alone without a zone', async () => {
    const { api, start } = setup();
    const outcome = start({ method: 'GET', url: 'http://[2001:db8::1]:5000/d.xml', zoneId: '' });

    expect(api.requests[0]?.options).not.toHaveProperty('hostname');
    api.respond(0);
    await outcome;
  });

  it('sends a UTF-8 body with an exact content length, and keeps caller header spelling', async () => {
    const { api, start } = setup();
    const outcome = start({
      method: 'POST',
      url: 'http://192.168.1.1:5000/ctl',
      headers: { SOAPACTION: '"urn:x#Add"', 'Content-Type': 'text/xml' },
      body: 'héllo',
    });

    const recorded = api.requests[0];
    expect(recorded?.options.headers).toEqual({
      SOAPACTION: '"urn:x#Add"',
      'Content-Type': 'text/xml',
      Connection: 'close',
      'Content-Length': 6,
    });
    expect(recorded?.request.written?.toString('utf8')).toBe('héllo');
    api.respond(0);
    await outcome;
  });

  it('lets caller headers override the defaults whatever their case', async () => {
    const { api, start } = setup();
    const outcome = start({
      method: 'POST',
      url: 'http://192.168.1.1/ctl',
      headers: { connection: 'keep-alive', 'content-length': '5' },
      body: 'hello',
    });

    expect(api.requests[0]?.options.headers).toEqual({
      connection: 'keep-alive',
      'content-length': '5',
    });
    api.respond(0);
    await outcome;
  });

  it('binds the source interface when localAddress is given', async () => {
    const { api, start } = setup();
    const outcome = start({ ...getRequest, localAddress: '192.168.1.20' });

    expect(api.requests[0]?.options.localAddress).toBe('192.168.1.20');
    api.respond(0);
    await outcome;
  });

  it('leaves localAddress out when not given', async () => {
    const { api, start } = setup();
    const outcome = start();

    expect('localAddress' in (api.requests[0]?.options ?? {})).toBe(false);
    api.respond(0);
    await outcome;
  });

  it.each([
    ['a malformed URL', 'not a url'],
    ['https', 'https://192.168.1.1/'],
    ['ftp', 'ftp://192.168.1.1/'],
  ])('rejects %s with INVALID_ARGUMENT without making a request', async (_name, url) => {
    const { api, start } = setup();

    expect(await start({ method: 'GET', url })).toMatchObject({
      error: { code: 'INVALID_ARGUMENT' },
    });
    expect(api.requests).toHaveLength(0);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects timeoutMs %s with INVALID_ARGUMENT',
    async (timeoutMs) => {
      const { api, start } = setup();

      expect(await start({ ...getRequest, timeoutMs })).toMatchObject({
        error: { code: 'INVALID_ARGUMENT' },
      });
      expect(api.requests).toHaveLength(0);
    },
  );

  it('rejects with INVALID_ARGUMENT, cleaning up, when the request cannot be created', async () => {
    const { api, clock, start } = setup();
    api.requestThrows = new Error('ERR_INVALID_CHAR');

    expect(await start()).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    expect(clock.pendingTimerCount).toBe(0);
  });
});

describe('NodeNetworkTransport.httpRequest failures', () => {
  it('rejects with NETWORK_TIMEOUT after the default 10 seconds and destroys the request', async () => {
    const { api, clock, start } = setup();
    const outcome = start();

    await clock.advanceMsAsync(9_999);
    expect(api.requests[0]?.request.destroyed).toBe(false);
    await clock.advanceMsAsync(1);

    expect(await outcome).toMatchObject({ error: { code: 'NETWORK_TIMEOUT' } });
    expect(api.requests[0]?.request.destroyed).toBe(true);
  });

  it('uses the request timeout, then the transport default', async () => {
    const { clock, start } = setup({ httpTimeoutMs: 500 });
    const outcome = start({ ...getRequest, timeoutMs: 100 });

    await clock.advanceMsAsync(100);

    expect(await outcome).toMatchObject({ error: { code: 'NETWORK_TIMEOUT' } });

    const second = start();
    await clock.advanceMsAsync(500);
    expect(await second).toMatchObject({ error: { code: 'NETWORK_TIMEOUT' } });
  });

  it('times out a response whose body never finishes', async () => {
    const { api, clock, start } = setup();
    const outcome = start();

    api.respond(0, { chunks: ['partial'], leaveOpen: true });
    await clock.advanceMsAsync(10_000);

    expect(await outcome).toMatchObject({ error: { code: 'NETWORK_TIMEOUT' } });
  });

  it('rejects with NETWORK_ERROR and the cause when the connection fails', async () => {
    const { api, clock, start } = setup();
    const cause = new Error('ECONNREFUSED');
    const outcome = start();

    api.requests[0]?.request.emit('error', cause);

    expect(await outcome).toMatchObject({ error: { code: 'NETWORK_ERROR', cause } });
    expect(clock.pendingTimerCount).toBe(0);
  });

  it('rejects with NETWORK_ERROR when the response stream errors', async () => {
    const { api, start } = setup();
    const outcome = start();

    const response = api.respond(0, { chunks: ['x'], leaveOpen: true });
    response.emit('error', new Error('aborted'));

    expect(await outcome).toMatchObject({ error: { code: 'NETWORK_ERROR' } });
  });

  it('rejects with NETWORK_ERROR when the connection closes before the end', async () => {
    const { api, start } = setup();
    const outcome = start();

    const response = api.respond(0, { chunks: ['x'], leaveOpen: true });
    response.emit('close');

    expect(await outcome).toMatchObject({ error: { code: 'NETWORK_ERROR' } });
  });

  it('accepts exactly the size limit and refuses one byte more', async () => {
    const atLimit = setup();
    const okOutcome = atLimit.start();
    atLimit.api.respond(0, { chunks: [Buffer.alloc(MAX_RESPONSE_BYTES, 0x61)] });
    expect(await okOutcome).toMatchObject({ value: { status: 200 } });

    const over = setup();
    const failed = over.start();
    over.api.respond(0, { chunks: [Buffer.alloc(MAX_RESPONSE_BYTES, 0x61), 'b'] });

    expect(await failed).toMatchObject({ error: { code: 'INVALID_RESPONSE' } });
    expect(over.api.requests[0]?.request.destroyed).toBe(true);
  });

  it('survives the error that destroying a request produces afterwards', async () => {
    const { api, clock, start } = setup();
    const outcome = start();

    await clock.advanceMsAsync(10_000);
    await outcome;

    // The fake emits "socket hang up" after destroy. Reaching here means nothing threw.
    await Promise.resolve();
    expect(api.requests[0]?.request.listenerCount('error')).toBeGreaterThan(0);
  });

  it('ignores a late response after the call has settled', async () => {
    const { api, clock, start } = setup();
    const outcome = start();

    await clock.advanceMsAsync(10_000);
    const result = await outcome;
    api.respond(0, { chunks: ['late'] });

    expect(result).toMatchObject({ error: { code: 'NETWORK_TIMEOUT' } });
  });
});

describe('NodeNetworkTransport.httpRequest aborts', () => {
  it('rejects with ABORTED, keeping the reason, when aborted during the request', async () => {
    const { api, clock, start } = setup();
    const controller = new AbortController();
    const outcome = start({ ...getRequest, signal: controller.signal });

    controller.abort('stop');

    expect(await outcome).toMatchObject({ error: { code: 'ABORTED', cause: 'stop' } });
    expect(api.requests[0]?.request.destroyed).toBe(true);
    expect(clock.pendingTimerCount).toBe(0);
  });

  it('makes no request when the signal is already aborted', async () => {
    const { api, start } = setup();
    const controller = new AbortController();
    controller.abort();

    expect(await start({ ...getRequest, signal: controller.signal })).toMatchObject({
      error: { code: 'ABORTED' },
    });
    expect(api.requests).toHaveLength(0);
  });

  it('removes the abort listener once settled, so a later abort does nothing', async () => {
    const { api, start } = setup();
    const controller = new AbortController();
    const outcome = start({ ...getRequest, signal: controller.signal });

    api.respond(0, { chunks: ['ok'] });
    const result = await outcome;
    controller.abort();

    expect(result).toMatchObject({ value: { body: 'ok' } });
    expect(api.requests[0]?.request.destroyed).toBe(false);
  });
});

describe('NodeNetworkTransport construction', () => {
  it.each([0, -5, Number.NaN])('rejects httpTimeoutMs %s', (httpTimeoutMs) => {
    expect(() => new NodeNetworkTransport({ httpTimeoutMs })).toThrow(/httpTimeoutMs/);
  });

  it('can be built with no options and satisfies NetworkTransport', () => {
    const transport = new NodeNetworkTransport();

    expect(typeof transport.openUdpSocket).toBe('function');
    expect(typeof transport.httpRequest).toBe('function');
  });
});
