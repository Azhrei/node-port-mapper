import type { ClientRequest, IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { PortMappingError, PortMappingErrorCode } from '../errors/port-mapping-error.js';
import type { Scheduler } from '../time/scheduler.js';
import type { NodeNetworkApi } from './node-api.js';
import type { HttpRequest, HttpResponse } from './transport.js';

/** Responses larger than this are refused. UPnP descriptions and replies are a few KiB. */
export const MAX_RESPONSE_BYTES = 1024 * 1024;

function failure(code: PortMappingErrorCode, message: string, cause?: unknown): PortMappingError {
  return new PortMappingError(code, message, cause === undefined ? {} : { cause });
}

function flattenHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const flat: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) {
      flat[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
    }
  }
  return flat;
}

/** Node merges these over the URL, and `hostname` wins over `host`, so the zone goes there. */
function zoneOptions(url: URL, zoneId: string | undefined): { hostname?: string } {
  if (zoneId === undefined || zoneId === '') {
    return {};
  }
  return { hostname: `${url.hostname.replace(/^\[|\]$/g, '')}%${zoneId}` };
}

function hasHeader(headers: Record<string, string | number>, name: string): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === name);
}

/**
 * One plain HTTP request. Any status resolves, because UPnP reports faults as HTTP 500 with a
 * useful body. Everything the call starts is released on every outcome.
 */
export function sendHttpRequest(
  api: NodeNetworkApi,
  scheduler: Scheduler,
  request: HttpRequest,
  defaultTimeoutMs: number,
): Promise<HttpResponse> {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch (error) {
    return Promise.reject(
      failure(PortMappingErrorCode.INVALID_ARGUMENT, `not a valid URL: ${request.url}`, error),
    );
  }
  if (url.protocol !== 'http:') {
    return Promise.reject(
      failure(
        PortMappingErrorCode.INVALID_ARGUMENT,
        `only http URLs are supported: ${request.url}`,
      ),
    );
  }
  const timeoutMs = request.timeoutMs ?? defaultTimeoutMs;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.reject(
      failure(
        PortMappingErrorCode.INVALID_ARGUMENT,
        `timeoutMs must be a positive number, got ${String(timeoutMs)}`,
      ),
    );
  }
  const { signal } = request;
  if (signal?.aborted === true) {
    return Promise.reject(
      failure(PortMappingErrorCode.ABORTED, 'the request was aborted', signal.reason),
    );
  }

  const body = request.body === undefined ? undefined : Buffer.from(request.body, 'utf8');
  // Caller headers keep their exact spelling, because some routers are picky about it.
  const headers: Record<string, string | number> = { ...request.headers };
  if (!hasHeader(headers, 'connection')) {
    headers['Connection'] = 'close';
  }
  if (body !== undefined && !hasHeader(headers, 'content-length')) {
    headers['Content-Length'] = body.length;
  }

  return new Promise<HttpResponse>((resolve, reject) => {
    let settled = false;
    let outgoing: ClientRequest | undefined;

    const onAbort = (): void => {
      fail(failure(PortMappingErrorCode.ABORTED, 'the request was aborted', signal?.reason));
    };
    const finish = (settle: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      cancelTimer();
      signal?.removeEventListener('abort', onAbort);
      settle();
    };
    const fail = (error: PortMappingError): void => {
      finish(() => {
        outgoing?.destroy();
        reject(error);
      });
    };

    const onResponse = (response: IncomingMessage): void => {
      const chunks: Uint8Array[] = [];
      let size = 0;
      response.on('data', (chunk: Uint8Array) => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          fail(
            failure(
              PortMappingErrorCode.INVALID_RESPONSE,
              `the response is larger than ${String(MAX_RESPONSE_BYTES)} bytes`,
            ),
          );
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        finish(() => {
          resolve({
            status: response.statusCode ?? 0,
            headers: flattenHeaders(response.headers),
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      });
      response.on('error', (error: Error) => {
        fail(failure(PortMappingErrorCode.NETWORK_ERROR, 'the response failed', error));
      });
      response.on('close', () => {
        fail(
          failure(
            PortMappingErrorCode.NETWORK_ERROR,
            'the connection closed before the response was complete',
          ),
        );
      });
    };

    const cancelTimer = scheduler.setTimeout(() => {
      fail(
        failure(
          PortMappingErrorCode.NETWORK_TIMEOUT,
          `no complete response from ${request.url} within ${String(timeoutMs)} ms`,
        ),
      );
    }, timeoutMs);
    try {
      outgoing = api.request(
        url,
        {
          method: request.method,
          headers,
          agent: false,
          ...(request.localAddress === undefined ? {} : { localAddress: request.localAddress }),
          ...zoneOptions(url, request.zoneId),
        },
        onResponse,
      );
    } catch (error) {
      cancelTimer();
      reject(
        failure(PortMappingErrorCode.INVALID_ARGUMENT, 'could not create the HTTP request', error),
      );
      return;
    }

    // Stays attached so an error after the call has settled cannot crash the process.
    outgoing.on('error', (error: Error) => {
      fail(failure(PortMappingErrorCode.NETWORK_ERROR, `request to ${request.url} failed`, error));
    });
    signal?.addEventListener('abort', onAbort, { once: true });

    if (body === undefined) {
      outgoing.end();
    } else {
      outgoing.end(body);
    }
  });
}
