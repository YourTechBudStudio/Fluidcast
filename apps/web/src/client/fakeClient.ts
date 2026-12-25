import { Effect, Layer } from 'effect';
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';

// Test support: the page never imports it.

/** An `HttpClient` that answers every request with `respond`'s canned response, recording what it was asked. */
export const fakeClient = (respond: () => Response) => {
  const requests: Array<{
    readonly method: string;
    readonly url: string;
    readonly body?: unknown;
  }> = [];
  const client = HttpClient.make((request, url) => {
    const body =
      request.body._tag === 'Uint8Array'
        ? { body: JSON.parse(new TextDecoder().decode(request.body.body)) as unknown }
        : {};
    requests.push({ method: request.method, url: url.pathname, ...body });
    return Effect.succeed(HttpClientResponse.fromWeb(request, respond()));
  }).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl('http://backend.test')));
  return { requests, layer: Layer.succeed(HttpClient.HttpClient, client) };
};
