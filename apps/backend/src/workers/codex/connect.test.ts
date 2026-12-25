import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Effect, Exit, Fiber, Queue, Ref, Stream } from 'effect';

import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import type { WorkerEvent } from '@yourtechbudstudio/fluidcast-tool-agent';

import type { InternalMessage } from '../shared.ts';
import { connectWith, threadRequest } from './connect.ts';
import {
  agentMessage,
  fakeServer,
  itemCompleted,
  main,
  status,
  turnCompleted,
  turnStarted,
} from './frames.test.ts';
import { SpawnFailed } from './process.ts';

const run = <A, E>(effect: Effect.Effect<A, E, never>) => Effect.runPromise(effect);

const flush = Effect.gen(function* () {
  for (let round = 0; round < 50; round++) yield* Effect.yieldNow;
});

const consume = (stream: Stream.Stream<WorkerEvent, ToolFault>) =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<WorkerEvent>>([]);
    const fiber = yield* Effect.forkChild(
      Stream.runForEach(stream, (event) => Ref.update(events, (all) => [...all, event])),
    );
    const tags = Effect.map(Ref.get(events), (all) =>
      all.map((event) => (event._tag === 'Entry' ? `Entry:${event.entry._tag}` : event._tag)),
    );
    return { fiber, events: Ref.get(events), tags };
  });

const newWorker = { cwd: '/work', resume: undefined };

/** A server that opens threads as `main` and accepts every message. */
const accepting = (
  extra: (
    method: string,
    params: unknown,
  ) => { result: unknown } | { error: unknown } | undefined = () => undefined,
) =>
  fakeServer(({ method, params }) => {
    const answer = extra(method, params);
    if (answer !== undefined) return answer;
    switch (method) {
      case 'initialize':
        return { result: {} };
      case 'thread/start':
      case 'thread/resume':
        return { result: { thread: { id: main } } };
      case 'turn/start':
        return { result: { turn: { id: 'turn' } } };
      default:
        return undefined;
    }
  });

const message = (id: string): WorkerMessage => ({ id, text: `Message ${id}.` });

describe('threadRequest', () => {
  it('starts a new thread with no session ID, and resumes without a model', () => {
    assert.deepEqual(threadRequest({ model: 'invented-model', effort: 'high' }, newWorker), [
      'thread/start',
      {
        cwd: '/work',
        model: 'invented-model',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
      },
    ]);
    assert.deepEqual(threadRequest({}, newWorker), [
      'thread/start',
      { cwd: '/work', approvalPolicy: 'on-request', approvalsReviewer: 'user' },
    ]);
    assert.deepEqual(
      threadRequest({ model: 'invented-model' }, { cwd: '/recorded', resume: 'thread-old' }),
      [
        'thread/resume',
        {
          threadId: 'thread-old',
          cwd: '/recorded',
          approvalPolicy: 'on-request',
          approvalsReviewer: 'user',
        },
      ],
    );
  });
});

describe('threadRequest thread options', () => {
  const thread = { config: { hooks: { enabled: true } }, sessionStartSource: 'startup' } as const;

  it('sends config on start and resume, and the session start source on start only', () => {
    assert.deepEqual(threadRequest({ thread }, newWorker), [
      'thread/start',
      {
        cwd: '/work',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        config: { hooks: { enabled: true } },
        sessionStartSource: 'startup',
      },
    ]);
    assert.deepEqual(threadRequest({ thread }, { cwd: '/recorded', resume: 'thread-old' }), [
      'thread/resume',
      {
        threadId: 'thread-old',
        cwd: '/recorded',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        config: { hooks: { enabled: true } },
      },
    ]);
  });

  it('sends neither when no thread options are given', () => {
    const [, start] = threadRequest({ thread: {} }, newWorker);
    const [, resume] = threadRequest({ thread: {} }, { cwd: '/recorded', resume: 'thread-old' });
    assert.equal('config' in start || 'sessionStartSource' in start, false);
    assert.equal('config' in resume, false);
  });
});

describe('connectWith', () => {
  it('initializes, reports the new thread, sends messages as turn/start and maps frames', () =>
    run(
      Effect.gen(function* () {
        const server = yield* accepting();
        const inbox = yield* Queue.unbounded<InternalMessage>();
        const worker = yield* consume(
          connectWith(server.open, { effort: 'low' })(newWorker, Stream.fromQueue(inbox)).events,
        );
        yield* flush;
        yield* Queue.offer(inbox, message('m1'));
        yield* flush;
        for (const notification of [
          turnStarted(),
          itemCompleted({ type: 'userMessage', id: 'u', clientId: 'm1', content: [] }),
          itemCompleted(agentMessage('Hello.')),
          status('idle'),
          turnCompleted(),
        ]) {
          yield* server.notify(notification);
        }
        yield* flush;
        assert.deepEqual(
          server.written.map((written) => written['method']),
          ['initialize', 'initialized', 'thread/start', 'turn/start'],
        );
        assert.deepEqual(server.requests('turn/start')[0]?.['params'], {
          threadId: main,
          input: [{ type: 'text', text: 'Message m1.', text_elements: [] }],
          clientUserMessageId: 'm1',
          effort: 'low',
          summary: 'concise',
        });
        assert.deepEqual(yield* worker.tags, [
          'SessionStarted',
          'Consumed',
          'Entry:text',
          'Entry:turnEnd',
          'Settled',
        ]);
        assert.deepEqual((yield* worker.events)[0], { _tag: 'SessionStarted', sessionId: main });
        yield* Fiber.interrupt(worker.fiber);
        assert.equal(server.state.released, 1);
      }),
    ));

  it('reports no SessionStarted on resume', () =>
    run(
      Effect.gen(function* () {
        const server = yield* accepting();
        const worker = yield* consume(
          connectWith(server.open, {})({ cwd: '/recorded', resume: main }, Stream.never).events,
        );
        yield* flush;
        yield* server.notify(turnCompleted());
        yield* flush;
        assert.deepEqual(yield* worker.tags, ['Entry:turnEnd', 'Settled']);
        assert.equal(server.requests('thread/resume').length, 1);
        yield* Fiber.interrupt(worker.fiber);
      }),
    ));

  it('holds a message the running turn cannot take, and later ones behind it, until the turn completes', () =>
    run(
      Effect.gen(function* () {
        let attempts = 0;
        const server = yield* accepting((method) => {
          if (method !== 'turn/start') return undefined;
          attempts++;
          return attempts === 1
            ? {
                error: {
                  code: -32600,
                  message: 'busy',
                  data: { codexErrorInfo: { activeTurnNotSteerable: { turnKind: 'review' } } },
                },
              }
            : undefined;
        });
        const inbox = yield* Queue.unbounded<InternalMessage>();
        const worker = yield* consume(
          connectWith(server.open, {})(newWorker, Stream.fromQueue(inbox)).events,
        );
        yield* flush;
        yield* Queue.offer(inbox, message('m1'));
        yield* Queue.offer(inbox, message('m2'));
        yield* flush;
        assert.deepEqual(
          server
            .requests('turn/start')
            .map(
              (written) =>
                (written['params'] as { clientUserMessageId: string }).clientUserMessageId,
            ),
          ['m1'],
        );
        yield* server.notify(turnCompleted());
        yield* flush;
        assert.deepEqual(
          server
            .requests('turn/start')
            .map(
              (written) =>
                (written['params'] as { clientUserMessageId: string }).clientUserMessageId,
            ),
          ['m1', 'm1', 'm2'],
        );
        yield* Fiber.interrupt(worker.fiber);
      }),
    ));

  it('faults with CodexMessageRejected when a message is refused, or refused again', () =>
    run(
      Effect.gen(function* () {
        const refused = yield* accepting((method) =>
          method === 'turn/start'
            ? { error: { code: -32600, message: 'no', data: null } }
            : undefined,
        );
        const inbox = yield* Queue.unbounded<InternalMessage>();
        const worker = yield* consume(
          connectWith(refused.open, {})(newWorker, Stream.fromQueue(inbox)).events,
        );
        yield* Queue.offer(inbox, message('m1'));
        assert.deepEqual(
          yield* Fiber.await(worker.fiber),
          Exit.fail(new ToolFault({ reason: 'CodexMessageRejected' })),
        );
        assert.equal(refused.state.released, 1);

        const notSteerable = {
          error: {
            code: -32600,
            message: 'busy',
            data: { codexErrorInfo: { activeTurnNotSteerable: { turnKind: 'compact' } } },
          },
        };
        const twice = yield* accepting((method) =>
          method === 'turn/start' ? notSteerable : undefined,
        );
        const again = yield* Queue.unbounded<InternalMessage>();
        const second = yield* consume(
          connectWith(twice.open, {})(newWorker, Stream.fromQueue(again)).events,
        );
        yield* Queue.offer(again, message('m1'));
        yield* flush;
        yield* twice.notify(turnCompleted());
        assert.deepEqual(
          yield* Fiber.await(second.fiber),
          Exit.fail(new ToolFault({ reason: 'CodexMessageRejected' })),
        );
        assert.equal(twice.requests('turn/start').length, 2);
      }),
    ));

  it('fails with CodexExited after every earlier frame when the process ends', () =>
    run(
      Effect.gen(function* () {
        const server = yield* accepting();
        const worker = yield* consume(connectWith(server.open, {})(newWorker, Stream.never).events);
        yield* flush;
        yield* server.notify(itemCompleted(agentMessage('Last words.')));
        yield* server.end;
        assert.deepEqual(
          yield* Fiber.await(worker.fiber),
          Exit.fail(new ToolFault({ reason: 'CodexExited' })),
        );
        assert.deepEqual(yield* worker.tags, ['SessionStarted', 'Entry:text']);
        assert.equal(server.state.released, 1);
      }),
    ));

  it('keeps every earlier frame when the process ends while a message awaits its reply', () =>
    run(
      Effect.gen(function* () {
        // `turn/start` is never answered: the send is still pending when stdout ends.
        const server = yield* fakeServer(({ method }) =>
          method === 'initialize'
            ? { result: {} }
            : method === 'thread/start'
              ? { result: { thread: { id: main } } }
              : undefined,
        );
        const inbox = yield* Queue.unbounded<InternalMessage>();
        const worker = yield* consume(
          connectWith(server.open, {})(newWorker, Stream.fromQueue(inbox)).events,
        );
        yield* flush;
        yield* Queue.offer(inbox, message('m1'));
        yield* flush;
        assert.equal(server.requests('turn/start').length, 1);
        yield* server.notify(itemCompleted(agentMessage('Last words.')));
        yield* server.end;
        assert.deepEqual(
          yield* Fiber.await(worker.fiber),
          Exit.fail(new ToolFault({ reason: 'CodexExited' })),
        );
        assert.deepEqual(yield* worker.tags, ['SessionStarted', 'Entry:text']);
        assert.equal(server.state.released, 1);
      }),
    ));

  it('fails with CodexStartup when the process cannot start or the thread cannot open', () =>
    run(
      Effect.gen(function* () {
        const cannotSpawn = yield* consume(
          connectWith(Effect.fail(new SpawnFailed()), {})(newWorker, Stream.never).events,
        );
        assert.deepEqual(
          yield* Fiber.await(cannotSpawn.fiber),
          Exit.fail(new ToolFault({ reason: 'CodexStartup' })),
        );

        const server = yield* accepting((method) =>
          method === 'thread/resume'
            ? { error: { code: -32600, message: 'no rollout found' } }
            : undefined,
        );
        const worker = yield* consume(
          connectWith(server.open, {})({ cwd: '/work', resume: 'missing' }, Stream.never).events,
        );
        assert.deepEqual(
          yield* Fiber.await(worker.fiber),
          Exit.fail(new ToolFault({ reason: 'CodexStartup' })),
        );
        assert.equal(server.state.released, 1);
      }),
    ));

  it('records nothing on interruption and releases the process', () =>
    run(
      Effect.gen(function* () {
        const server = yield* accepting();
        const worker = yield* consume(connectWith(server.open, {})(newWorker, Stream.never).events);
        yield* flush;
        const exit = yield* Fiber.interrupt(worker.fiber).pipe(
          Effect.andThen(Fiber.await(worker.fiber)),
        );
        assert.ok(Exit.hasInterrupts(exit));
        assert.deepEqual(yield* worker.tags, ['SessionStarted']);
        assert.equal(server.state.released, 1);
      }),
    ));

  it('handles server-initiated approval and user-input requests, serverRequest/resolved, and teardown cleanup', () =>
    run(
      Effect.gen(function* () {
        const server = yield* accepting();
        const conn = connectWith(server.open, {})(newWorker, Stream.never);
        const worker = yield* consume(conn.events);
        yield* flush;

        // 1. Command execution approval with networkApprovalContext -> acceptForSession
        yield* server.push({
          id: 'srv-1',
          method: 'item/commandExecution/requestApproval',
          params: {
            command: 'curl https://example.com',
            cwd: '/work',
            reason: 'Fetch docs',
            networkApprovalContext: { host: 'example.com', protocol: 'https' },
          },
        });
        yield* flush;
        const req1 = (yield* worker.events).find((e) => e._tag === 'InteractionRequested');
        assert.equal(req1?._tag, 'InteractionRequested');
        assert.equal(req1.interaction.kind, 'approval');
        assert.equal(req1.interaction.requestId, 'srv-1');
        assert.equal(req1.interaction.command, 'curl https://example.com');
        assert.ok(req1.interaction.detail?.includes('Fetch docs'));
        assert.ok(req1.interaction.detail?.includes('https://example.com'));
        assert.deepEqual(
          req1.interaction.options.map((o) => o.id),
          ['accept', 'acceptForSession', 'decline'],
        );

        yield* conn.respondToPrompt!('srv-1', { kind: 'approval', optionId: 'acceptForSession' });
        yield* flush;
        assert.deepEqual(server.written.at(-1), {
          id: 'srv-1',
          result: { decision: 'acceptForSession' },
        });

        // 1b. writeStdin command approval gets its own title
        yield* server.push({
          id: 'srv-stdin',
          method: 'item/commandExecution/requestApproval',
          params: { kind: 'writeStdin', command: 'y\n' },
        });
        yield* flush;
        const reqStdin = (yield* worker.events)
          .filter((e) => e._tag === 'InteractionRequested')
          .at(-1);
        assert.equal(reqStdin?._tag, 'InteractionRequested');
        assert.equal(reqStdin.interaction.kind, 'approval');
        assert.equal(reqStdin.interaction.title, 'Codex wants to send input to a running command');
        yield* conn.respondToPrompt!('srv-stdin', { kind: 'approval', optionId: 'accept' });
        yield* flush;

        // 1c. File change approval includes paths/diffs from item/started and grantRoot
        yield* server.notify({
          method: 'item/started',
          params: {
            threadId: main,
            item: {
              type: 'fileChange',
              id: 'fc-1',
              changes: [
                {
                  path: '/work/src/a.ts',
                  kind: { type: 'update' },
                  diff: '@@ -1 +1 @@\n-old\n+new',
                },
              ],
            },
          },
        });
        yield* server.push({
          id: 'srv-fc',
          method: 'item/fileChange/requestApproval',
          params: { itemId: 'fc-1', grantRoot: '/work/src' },
        });
        yield* flush;
        const reqFc = (yield* worker.events)
          .filter((e) => e._tag === 'InteractionRequested')
          .at(-1);
        assert.equal(reqFc?._tag, 'InteractionRequested');
        assert.equal(reqFc.interaction.kind, 'approval');
        assert.ok(reqFc.interaction.detail?.includes('/work/src'));
        assert.ok(reqFc.interaction.detail?.includes('[update] /work/src/a.ts'));
        assert.ok(reqFc.interaction.detail?.includes('+new'));
        yield* conn.respondToPrompt!('srv-fc', { kind: 'approval', optionId: 'accept' });
        yield* flush;

        // 2. Permissions approval -> accept strips null fields and sends scope='turn'
        yield* server.push({
          id: 'srv-perm',
          method: 'item/permissions/requestApproval',
          params: {
            reason: 'Need network',
            permissions: { network: { enabled: true }, unused: null },
          },
        });
        yield* flush;
        yield* conn.respondToPrompt!('srv-perm', { kind: 'approval', optionId: 'accept' });
        yield* flush;
        assert.deepEqual(server.written.at(-1), {
          id: 'srv-perm',
          result: { permissions: { network: { enabled: true } }, scope: 'turn' },
        });

        // 3. Blocking user-input question -> answered
        yield* server.push({
          id: 42,
          method: 'item/tool/requestUserInput',
          params: {
            itemId: 'item-q',
            questions: [
              {
                id: 'db',
                header: 'DB',
                question: 'Pick a database',
                isOther: true,
                options: [
                  { label: 'Postgres (Recommended)', description: 'Primary' },
                  { label: 'SQLite', description: 'Local' },
                ],
              },
            ],
          },
        });
        yield* flush;
        const reqQ = (yield* worker.events).filter((e) => e._tag === 'InteractionRequested').at(-1);
        assert.equal(reqQ?._tag, 'InteractionRequested');
        assert.equal(reqQ.interaction.kind, 'question');
        assert.equal(reqQ.interaction.requestId, '42');
        assert.equal(reqQ.interaction.questions[0]?.options[0]?.label, 'Postgres');
        assert.equal(reqQ.interaction.questions[0]?.options[0]?.recommended, true);

        yield* conn.respondToPrompt!('42', {
          kind: 'question',
          cancelled: false,
          answers: { db: ['Postgres (Recommended)'] },
        });
        yield* flush;
        assert.deepEqual(server.written.at(-1), {
          id: 42,
          result: { answers: { db: { answers: ['Postgres (Recommended)'] } } },
        });

        // 4. serverRequest/resolved notification emits InteractionResolved and clears pending
        yield* server.push({
          id: 'srv-abort',
          method: 'item/fileChange/requestApproval',
          params: { reason: 'Edit file' },
        });
        yield* flush;
        yield* server.notify({
          method: 'serverRequest/resolved',
          params: { requestId: 'srv-abort' },
        });
        yield* flush;
        assert.ok(
          (yield* worker.events).some(
            (e) => e._tag === 'InteractionResolved' && e.requestId === 'srv-abort',
          ),
        );

        // 5. Scope teardown declines any still-open blocking request
        yield* server.push({
          id: 'srv-open',
          method: 'item/commandExecution/requestApproval',
          params: { command: 'rm -rf tmp' },
        });
        yield* flush;
        yield* Fiber.interrupt(worker.fiber);
        assert.deepEqual(server.written.at(-1), {
          id: 'srv-open',
          result: { decision: 'decline' },
        });
      }),
    ));
});
