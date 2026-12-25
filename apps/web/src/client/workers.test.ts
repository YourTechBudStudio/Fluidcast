import { Effect, Exit } from 'effect';
import { describe, expect, it } from 'vitest';

import { TransportError } from '@yourtechbudstudio/fluidcast-client';
import { InteractionError } from '@yourtechbudstudio/fluidcast-tool-agent/schema';

import { fakeClient } from './fakeClient';
import { respondToWorkerPrompt } from './workers';

const respond = async (status: number, body?: unknown) => {
  const fake = fakeClient(
    () => new Response(body === undefined ? null : JSON.stringify(body), { status }),
  );
  const exit = await Effect.runPromiseExit(
    respondToWorkerPrompt('a/b', 'r/1', {
      kind: 'question',
      cancelled: false,
      answers: { scope: ['all', 'Mine'] },
    }).pipe(Effect.provide(fake.layer)),
  );
  return { exit, requests: fake.requests };
};

describe('respondToWorkerPrompt', () => {
  it("posts the answer to the prompt's own path, and succeeds on 204", async () => {
    const { exit, requests } = await respond(204);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(requests).toEqual([
      {
        method: 'POST',
        url: '/api/session/a%2Fb/worker/interactions/r%2F1',
        body: { kind: 'question', cancelled: false, answers: { scope: ['all', 'Mine'] } },
      },
    ]);
  });

  it('keeps why the worker refused the answer', async () => {
    const { exit } = await respond(409, { _tag: 'InteractionError', reason: 'StaleRequest' });
    expect(exit).toEqual(Exit.fail(new InteractionError({ reason: 'StaleRequest' })));
  });

  it('reports everything else as a transport failure', async () => {
    const failed = async (status: number, body?: unknown) => (await respond(status, body)).exit;
    const badRequest = (status: number) =>
      Exit.fail(new TransportError({ reason: 'BadRequest', status }));
    expect(await failed(400, { _tag: 'InvalidRequest' })).toEqual(badRequest(400));
    expect(await failed(404, { _tag: 'NoSession' })).toEqual(badRequest(404));
    expect(await failed(409, { nonsense: true })).toEqual(badRequest(409));
    expect(await failed(500)).toEqual(
      Exit.fail(new TransportError({ reason: 'ServerError', status: 500 })),
    );
  });
});
