import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Deferred, Effect, Exit, Fiber, Queue, Scope, Stream } from 'effect';

import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import type { WorkerEvent, WorkerObservation } from '@yourtechbudstudio/fluidcast-tool-agent';
import {
  InteractionError,
  type WorkerInteraction,
  type WorkerInteractionResponse,
} from '@yourtechbudstudio/fluidcast-tool-agent/schema';

import { makeLiveWorker } from './live.ts';
import type { InternalMessage } from './shared.ts';

describe('makeLiveWorker', () => {
  it('leaves the underlying connection alive when an observe subscriber detaches, and tears it down when the worker scope closes', async () => {
    let connects = 0;
    let closed = 0;
    const received: Array<InternalMessage> = [];
    const connected = Deferred.makeUnsafe<void>();

    await Effect.runPromise(
      Effect.gen(function* () {
        const workerScope = yield* Scope.make();
        const worker = yield* makeLiveWorker({
          sessionId: null,
          history: [],
          composeMessage: (prompt, modifiers) =>
            modifiers[0] ? `/${modifiers[0].name} ${prompt}` : prompt,
          connect: (input) => ({
            events: Stream.unwrap(
              Effect.gen(function* () {
                connects++;
                yield* Effect.addFinalizer(() => Effect.sync(() => closed++));
                yield* Deferred.succeed(connected, undefined);
                const events = yield* Queue.unbounded<WorkerEvent>();
                yield* input.pipe(
                  Stream.runForEach((message) =>
                    Effect.gen(function* () {
                      received.push(message);
                      yield* Queue.offer(events, { _tag: 'Consumed', ids: [message.id] });
                      yield* Queue.offer(events, {
                        _tag: 'Entry',
                        entry: {
                          _tag: 'text',
                          parentToolUseId: null,
                          text: `echo:${message.text}`,
                        },
                      });
                      yield* Queue.offer(events, { _tag: 'Settled' });
                    }),
                  ),
                  Effect.forkScoped,
                );
                return Stream.fromQueue(events);
              }),
            ),
          }),
          skills: Effect.succeed([]),
        }).pipe(Scope.provide(workerScope));

        // Lazy: attaching an observer does not spawn the connection.
        const subScope1 = yield* Scope.make();
        const firstObs: Array<WorkerObservation> = [];
        const sub1 = yield* worker.observe.pipe(
          Stream.runForEach((obs) => Effect.sync(() => firstObs.push(obs))),
          Effect.forkIn(subScope1),
        );
        yield* Effect.yieldNow;
        assert.equal(connects, 0);

        // First send spawns the connection in the worker scope, formats modifiers, and emits prompt.
        yield* worker.send({ id: 'm1', prompt: 'hello', modifiers: [{ name: 'brainstorming' }] });
        yield* Deferred.await(connected);
        assert.equal(connects, 1);

        // Wait until the first turn settles on observer 1.
        while (!firstObs.some((obs) => obs._tag === 'Settled')) {
          yield* Effect.yieldNow;
        }
        assert.deepEqual(received, [{ id: 'm1', text: '/brainstorming hello' }]);
        assert.deepEqual(firstObs[0], {
          _tag: 'Snapshot',
          sessionId: null,
          busy: false,
          backgroundTasks: 0,
          history: [],
          activeInteraction: null,
          waitingInteractions: 0,
        });
        assert.deepEqual(firstObs[1], {
          _tag: 'Entry',
          entry: {
            _tag: 'prompt',
            parentToolUseId: null,
            text: '/brainstorming hello',
            isMeta: false,
            id: 'm1',
          },
        });

        // Detaching observer 1 must NOT close the underlying worker connection.
        yield* Scope.close(subScope1, Exit.void);
        yield* Fiber.await(sub1);
        assert.equal(closed, 0);

        // A second observer re-attaches and sees the accumulated history in its Snapshot.
        const secondSnapshot = yield* Stream.runHead(worker.observe);
        assert.equal(secondSnapshot._tag, 'Some');
        assert.equal(secondSnapshot.value._tag, 'Snapshot');
        assert.equal(secondSnapshot.value.busy, false);
        assert.equal(secondSnapshot.value.history.length, 2);

        // Closing the worker's own scope tears down the connection cleanly.
        yield* Scope.close(workerScope, Exit.void);
        assert.equal(closed, 1);
      }),
    );
  });

  it('fails send with ToolFault on invalid modifier composition without faulting the worker', async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const worker = yield* makeLiveWorker({
          sessionId: null,
          history: [],
          composeMessage: () => {
            throw new Error('bad modifier');
          },
          connect: () => ({ events: Stream.never }),
          skills: Effect.succeed([]),
        });
        const error = yield* Effect.flip(
          worker.send({ id: 'm1', prompt: 'hi', modifiers: [{ name: 'bad' }] }),
        );
        assert.equal(error._tag, 'ToolFault');
      }).pipe(Effect.scoped),
    );
  });

  it('propagates connection faults to active and subsequent observers and send calls', async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const worker = yield* makeLiveWorker({
          sessionId: null,
          history: [],
          composeMessage: (prompt) => prompt,
          connect: () => ({ events: Stream.fail(new ToolFault({ reason: 'ClaudeExited' })) }),
          skills: Effect.succeed([]),
        });
        const observerFiber = yield* worker.observe.pipe(
          Stream.runDrain,
          Effect.flip,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* worker.send({ id: 'm1', prompt: 'hi', modifiers: [] });
        const fault = yield* Fiber.join(observerFiber);
        assert.equal(fault.reason, 'ClaudeExited');

        const lateObs = yield* worker.observe.pipe(Stream.runDrain, Effect.flip);
        assert.equal(lateObs.reason, 'ClaudeExited');
        const lateSend = yield* Effect.flip(worker.send({ id: 'm2', prompt: 'hi', modifiers: [] }));
        assert.equal(lateSend.reason, 'ClaudeExited');
      }).pipe(Effect.scoped),
    );
  });

  it('faults with WorkerEnded when the connection stream completes on its own', async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const worker = yield* makeLiveWorker({
          sessionId: null,
          history: [],
          composeMessage: (prompt) => prompt,
          connect: () => ({ events: Stream.empty }),
          skills: Effect.succeed([]),
        });
        const observerFiber = yield* worker.observe.pipe(
          Stream.runDrain,
          Effect.flip,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* worker.send({ id: 'm1', prompt: 'hi', modifiers: [] });
        const fault = yield* Fiber.join(observerFiber);
        assert.equal(fault.reason, 'WorkerEnded');

        const lateObs = yield* worker.observe.pipe(Stream.runDrain, Effect.flip);
        assert.equal(lateObs.reason, 'WorkerEnded');
        const lateSend = yield* Effect.flip(worker.send({ id: 'm2', prompt: 'hi', modifiers: [] }));
        assert.equal(lateSend.reason, 'WorkerEnded');
      }).pipe(Effect.scoped),
    );
  });

  it('faults with WorkerDefect when the connection stream dies from a defect', async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const worker = yield* makeLiveWorker({
          sessionId: null,
          history: [],
          composeMessage: (prompt) => prompt,
          connect: () => ({ events: Stream.die(new Error('boom')) }),
          skills: Effect.succeed([]),
        });
        const observerFiber = yield* worker.observe.pipe(
          Stream.runDrain,
          Effect.flip,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* worker.send({ id: 'm1', prompt: 'hi', modifiers: [] });
        const fault = yield* Fiber.join(observerFiber);
        assert.equal(fault.reason, 'WorkerDefect');

        const lateObs = yield* worker.observe.pipe(Stream.runDrain, Effect.flip);
        assert.equal(lateObs.reason, 'WorkerDefect');
        const lateSend = yield* Effect.flip(worker.send({ id: 'm2', prompt: 'hi', modifiers: [] }));
        assert.equal(lateSend.reason, 'WorkerDefect');
      }).pipe(Effect.scoped),
    );
  });

  it('tracks host-owned active and queued interactions, broadcasts hand-offs in order, routes responses, and clears on fault', async () => {
    const approval = (requestId: string): WorkerInteraction => ({
      kind: 'approval',
      requestId,
      toolName: 'Bash',
      title: `Run ${requestId}`,
      command: 'echo hi',
      cwd: '/work',
      detail: null,
      options: [
        { id: 'allow_once', label: 'Allow once', kind: 'allow_once', shortcutDigit: 1 },
        { id: 'deny', label: 'Deny', kind: 'deny', shortcutDigit: 2 },
      ],
      requestedAt: 1000,
    });
    const p1 = approval('req-1');
    const p2 = approval('req-2');
    const answered: Array<readonly [string, WorkerInteractionResponse]> = [];

    await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<WorkerEvent, ToolFault>();
        const worker = yield* makeLiveWorker({
          sessionId: 's1',
          history: [],
          composeMessage: (prompt) => prompt,
          connect: () => ({
            events: Stream.fromQueue(events),
            respondToPrompt: (requestId, response) =>
              Effect.gen(function* () {
                answered.push([requestId, response]);
                yield* Queue.offer(events, { _tag: 'InteractionResolved', requestId });
              }),
          }),
          skills: Effect.succeed([]),
        });

        // Before connecting, respondToPrompt fails with StaleRequest.
        const beforeConnect = yield* Effect.flip(
          worker.respondToPrompt!('req-1', { kind: 'approval', optionId: 'allow_once' }),
        );
        assert.deepEqual(beforeConnect, new InteractionError({ reason: 'StaleRequest' }));

        const obs: Array<WorkerObservation> = [];
        const sub = yield* worker.observe.pipe(
          Stream.runForEach((item) => Effect.sync(() => obs.push(item))),
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* worker.send({ id: 'm1', prompt: 'run', modifiers: [] });
        yield* Effect.yieldNow;

        // Emit two prompts: first becomes active, second queues with waiting=1.
        yield* Queue.offer(events, { _tag: 'InteractionRequested', interaction: p1 });
        yield* Queue.offer(events, { _tag: 'InteractionRequested', interaction: p2 });
        while (!obs.some((o) => o._tag === 'InteractionQueueChanged')) {
          yield* Effect.yieldNow;
        }

        // Reconnecting subscriber sees p1 active and waitingInteractions=1 atomically.
        const lateSnap = yield* Stream.runHead(worker.observe);
        assert.equal(lateSnap._tag, 'Some');
        assert.equal(lateSnap.value._tag, 'Snapshot');
        assert.deepEqual(lateSnap.value.activeInteraction, p1);
        assert.equal(lateSnap.value.waitingInteractions, 1);

        // Invalid option or wrong kind fails with InvalidResponse; non-active requestId fails with StaleRequest.
        assert.deepEqual(
          yield* Effect.flip(
            worker.respondToPrompt!('req-2', { kind: 'approval', optionId: 'allow_once' }),
          ),
          new InteractionError({ reason: 'StaleRequest' }),
        );
        assert.deepEqual(
          yield* Effect.flip(
            worker.respondToPrompt!('req-1', { kind: 'approval', optionId: 'bogus' }),
          ),
          new InteractionError({ reason: 'InvalidResponse' }),
        );
        assert.deepEqual(
          yield* Effect.flip(
            worker.respondToPrompt!('req-1', { kind: 'question', cancelled: true, answers: {} }),
          ),
          new InteractionError({ reason: 'InvalidResponse' }),
        );

        // Answering p1 promotes p2 in the exact order: Resolved(p1) -> Requested(p2) -> QueueChanged(0).
        const beforeResolve = obs.length;
        yield* worker.respondToPrompt!('req-1', { kind: 'approval', optionId: 'allow_once' });
        while (obs.length < beforeResolve + 3) {
          yield* Effect.yieldNow;
        }
        assert.deepEqual(obs.slice(beforeResolve, beforeResolve + 3), [
          { _tag: 'InteractionResolved', requestId: 'req-1' },
          { _tag: 'InteractionRequested', interaction: p2 },
          { _tag: 'InteractionQueueChanged', waiting: 0 },
        ]);
        assert.deepEqual(answered, [['req-1', { kind: 'approval', optionId: 'allow_once' }]]);

        // Faulting clears active interaction so respondToPrompt fails with StaleRequest.
        yield* Queue.fail(events, new ToolFault({ reason: 'ClaudeExited' }));
        yield* Fiber.await(sub);
        assert.deepEqual(
          yield* Effect.flip(
            worker.respondToPrompt!('req-2', { kind: 'approval', optionId: 'deny' }),
          ),
          new InteractionError({ reason: 'StaleRequest' }),
        );
      }).pipe(Effect.scoped),
    );
  });
});
