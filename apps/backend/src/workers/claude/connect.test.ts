import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type {
  Options,
  PermissionUpdate,
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { Effect, Exit, Fiber, Queue, Ref, Stream } from 'effect';
import { TestClock } from 'effect/testing';

import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import type { WorkerEvent } from '@yourtechbudstudio/fluidcast-tool-agent';

import type { InternalMessage } from '../shared.ts';
import { connectWith, queryOptions, runTracker, type QueryFunction } from './connect.ts';
import { background, result, say, state } from './frames.test.ts';
import { initialTurnState } from './turn.ts';

const run = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())) as Effect.Effect<A, E>);

/** Lets forked fibers process what was pushed; the test clock does not move. */
const flush = Effect.gen(function* () {
  for (let round = 0; round < 50; round++) yield* Effect.yieldNow;
});

/** Consumes a worker stream in the background, collecting its events. */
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

describe('runTracker', () => {
  it('settles on the grace timer, one second after the background set empties', () =>
    run(
      Effect.gen(function* () {
        const frames = yield* Queue.unbounded<SDKMessage, ToolFault>();
        const worker = yield* consume(
          runTracker(Stream.fromQueue(frames), initialTurnState(false)),
        );
        for (const frame of [
          state('running'),
          background('task_1'),
          result(),
          state('idle'),
          background(),
        ]) {
          yield* Queue.offer(frames, frame);
        }
        yield* flush;
        yield* TestClock.adjust('999 millis');
        yield* flush;
        assert.deepEqual(yield* worker.tags, [
          'BackgroundTasks',
          'Entry:turnEnd',
          'BackgroundTasks',
        ]);
        yield* TestClock.adjust('1 millis');
        yield* flush;
        assert.deepEqual(yield* worker.tags, [
          'BackgroundTasks',
          'Entry:turnEnd',
          'BackgroundTasks',
          'Settled',
        ]);
        yield* Fiber.interrupt(worker.fiber);
      }),
    ));

  it('cancels the grace timer when an automatic turn starts, and settles after its result', () =>
    run(
      Effect.gen(function* () {
        const frames = yield* Queue.unbounded<SDKMessage, ToolFault>();
        const worker = yield* consume(
          runTracker(Stream.fromQueue(frames), initialTurnState(false)),
        );
        for (const frame of [
          state('running'),
          background('task_1'),
          result(),
          state('idle'),
          background(),
          state('running'),
        ]) {
          yield* Queue.offer(frames, frame);
        }
        yield* flush;
        yield* TestClock.adjust('5 seconds');
        yield* flush;
        assert.deepEqual(yield* worker.tags, [
          'BackgroundTasks',
          'Entry:turnEnd',
          'BackgroundTasks',
        ]);
        yield* Queue.offer(frames, say('Background work done.'));
        yield* Queue.offer(frames, result());
        yield* Queue.offer(frames, state('idle'));
        yield* flush;
        assert.deepEqual(yield* worker.tags, [
          'BackgroundTasks',
          'Entry:turnEnd',
          'BackgroundTasks',
          'Entry:text',
          'Entry:turnEnd',
          'Settled',
        ]);
        yield* Fiber.interrupt(worker.fiber);
      }),
    ));

  it('fails with ClaudeStartup after a startup failure turn end, without settling', () =>
    run(
      Effect.gen(function* () {
        const frames = yield* Queue.unbounded<SDKMessage, ToolFault>();
        const worker = yield* consume(
          runTracker(Stream.fromQueue(frames), initialTurnState(false)),
        );
        yield* Queue.offer(
          frames,
          result({ subtype: 'error_during_execution', startupFailure: 'cwd_unavailable' }),
        );
        yield* Queue.offer(frames, state('idle'));
        assert.deepEqual(
          yield* Fiber.await(worker.fiber),
          Exit.fail(new ToolFault({ reason: 'ClaudeStartup' })),
        );
        assert.deepEqual(yield* worker.tags, ['Entry:turnEnd']);
      }),
    ));

  it('processes every earlier frame before failing with the end of the frames', () =>
    run(
      Effect.gen(function* () {
        const frames = yield* Queue.unbounded<SDKMessage, ToolFault>();
        const worker = yield* consume(
          runTracker(Stream.fromQueue(frames), initialTurnState(false)),
        );
        yield* Queue.offer(frames, say('Last words.'));
        yield* Queue.fail(frames, new ToolFault({ reason: 'ClaudeExited' }));
        assert.deepEqual(
          yield* Fiber.await(worker.fiber),
          Exit.fail(new ToolFault({ reason: 'ClaudeExited' })),
        );
        assert.deepEqual(yield* worker.tags, ['Entry:text']);
      }),
    ));
});

/** A fake SDK `query`: yields `frames`, then ends, or waits forever when `hold` is set. */
const fakeQuery = (frames: ReadonlyArray<SDKMessage>, hold = false) => {
  const calls = {
    options: [] as Array<Options>,
    prompts: [] as Array<AsyncIterable<SDKUserMessage>>,
    closed: 0,
  };
  const query: QueryFunction = ({ prompt, options }) => {
    calls.options.push(options);
    calls.prompts.push(prompt);
    async function* iterate() {
      yield* frames;
      if (hold) await new Promise(() => {});
    }
    return Object.assign(iterate(), {
      close: () => {
        calls.closed++;
      },
    });
  };
  return { query, calls };
};

const environment = { PATH: '/bin', HOME: '/home/someone' };
const executable = '/usr/local/bin/claude';
const sessionId = 'b0a1c2d3-0000-4000-8000-000000000001';
const worker = { cwd: '/work', resume: undefined };

describe('connectWith', () => {
  it('passes exactly the agreed query options without disallowing AskUserQuestion', () => {
    assert.deepEqual(queryOptions({ executable, environment }, worker), {
      cwd: '/work',
      pathToClaudeCodeExecutable: executable,
      permissionMode: 'default',
      settingSources: ['user', 'project', 'local'],
      forwardSubagentText: true,
      agentProgressSummaries: true,
      env: {
        PATH: '/bin',
        HOME: '/home/someone',
        CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
        CLAUDE_CODE_STARTUP_FAILURE_RESULTS: '1',
      },
    });
    assert.deepEqual(
      queryOptions(
        { executable, environment, model: 'opus', effort: 'high', permissionMode: 'acceptEdits' },
        { ...worker, resume: sessionId },
      ),
      {
        cwd: '/work',
        pathToClaudeCodeExecutable: executable,
        resume: sessionId,
        model: 'opus',
        effort: 'high',
        permissionMode: 'acceptEdits',
        settingSources: ['user', 'project', 'local'],
        forwardSubagentText: true,
        agentProgressSummaries: true,
        env: {
          PATH: '/bin',
          HOME: '/home/someone',
          CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
          CLAUDE_CODE_STARTUP_FAILURE_RESULTS: '1',
        },
      },
    );
  });

  it('passes a per-query settings file only when one is given', () => {
    assert.equal('settings' in queryOptions({ executable, environment }, worker), false);
    assert.equal(
      queryOptions({ executable, environment, settings: '/host/settings.json' }, worker).settings,
      '/host/settings.json',
    );
  });

  it('sends input as ordinary user messages with their ids', () =>
    run(
      Effect.gen(function* () {
        const fake = fakeQuery([], true);
        const inbox = yield* Queue.unbounded<InternalMessage>();
        const consumer = yield* consume(
          connectWith(fake.query, { executable, environment })(worker, Stream.fromQueue(inbox))
            .events,
        );
        yield* Queue.offer(inbox, {
          id: 'b0a1c2d3-0000-4000-8000-00000000000a',
          text: '/plan Go.',
        });
        yield* flush;
        const iterator = fake.calls.prompts[0]![Symbol.asyncIterator]();
        const first = yield* Effect.promise(() => iterator.next());
        assert.deepEqual(first.value, {
          type: 'user',
          message: { role: 'user', content: '/plan Go.' },
          parent_tool_use_id: null,
          uuid: 'b0a1c2d3-0000-4000-8000-00000000000a',
        });
        yield* Fiber.interrupt(consumer.fiber);
      }),
    ));

  it('fails with ClaudeExited when the frames end, after their events, and closes the query', () =>
    run(
      Effect.gen(function* () {
        const fake = fakeQuery([say('Bye.', ['m1'])]);
        const consumer = yield* consume(
          connectWith(fake.query, { executable, environment })(worker, Stream.empty).events,
        );
        assert.deepEqual(
          yield* Fiber.await(consumer.fiber),
          Exit.fail(new ToolFault({ reason: 'ClaudeExited' })),
        );
        assert.deepEqual(yield* consumer.tags, ['Entry:text', 'Consumed']);
        assert.equal(fake.calls.closed, 1);
      }),
    ));

  it('records nothing on interruption and closes the query', () =>
    run(
      Effect.gen(function* () {
        const fake = fakeQuery([say('Working.')], true);
        const consumer = yield* consume(
          connectWith(fake.query, { executable, environment })(worker, Stream.never).events,
        );
        yield* flush;
        const exit = yield* Fiber.interrupt(consumer.fiber).pipe(
          Effect.andThen(Fiber.await(consumer.fiber)),
        );
        assert.ok(Exit.hasInterrupts(exit));
        assert.equal(Exit.isFailure(exit) && Exit.findErrorOption(exit)._tag, 'None');
        assert.deepEqual(yield* consumer.tags, ['Entry:text']);
        assert.equal(fake.calls.closed, 1);
      }),
    ));

  it('fails with ClaudeStartup when query throws', () =>
    run(
      Effect.gen(function* () {
        const query: QueryFunction = () => {
          throw new Error('spawn failed');
        };
        const consumer = yield* consume(
          connectWith(query, { executable, environment })(worker, Stream.never).events,
        );
        assert.deepEqual(
          yield* Fiber.await(consumer.fiber),
          Exit.fail(new ToolFault({ reason: 'ClaudeStartup' })),
        );
      }),
    ));

  it('routes canUseTool approvals (allow_once, allow_always with session-only suggestions, deny) and questions', () =>
    run(
      Effect.gen(function* () {
        const fake = fakeQuery([], true);
        const conn = connectWith(fake.query, { executable, environment })(worker, Stream.never);
        const consumer = yield* consume(conn.events);
        yield* flush;

        const canUseTool = fake.calls.options[0]?.canUseTool;
        assert.ok(canUseTool !== undefined);

        // 1. Approval with suggestions -> allow_always rewrites destination to 'session'.
        const suggestions: Array<PermissionUpdate> = [
          { type: 'setMode', mode: 'acceptEdits', destination: 'userSettings' },
        ];
        const controller1 = new AbortController();
        const approvalPromise = canUseTool(
          'Bash',
          { command: 'ls -la', cwd: '/work' },
          {
            signal: controller1.signal,
            suggestions,
            toolUseID: 'tu-1',
          },
        );
        yield* flush;
        const events1 = yield* consumer.events;
        const requested1 = events1.find((e) => e._tag === 'InteractionRequested');
        assert.equal(requested1?._tag, 'InteractionRequested');
        assert.equal(requested1.interaction.kind, 'approval');
        assert.equal(requested1.interaction.command, 'ls -la');
        assert.deepEqual(
          requested1.interaction.options.map((o) => o.id),
          ['allow_once', 'allow_always', 'deny'],
        );

        yield* conn.respondToPrompt!(requested1.interaction.requestId, {
          kind: 'approval',
          optionId: 'allow_always',
        });
        const approvalResult = yield* Effect.promise(() => approvalPromise);
        assert.deepEqual(approvalResult, {
          behavior: 'allow',
          updatedInput: { command: 'ls -la', cwd: '/work' },
          updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
        });

        // 2. AskUserQuestion -> answered, stripping (Recommended) into option.recommended.
        const controller2 = new AbortController();
        const qInput = {
          questions: [
            {
              header: 'Database',
              question: 'Which DB?',
              multiSelect: false,
              options: [
                { label: 'Postgres (Recommended)', description: 'Relational' },
                { label: 'SQLite', description: null },
              ],
            },
          ],
        };
        const questionPromise = canUseTool('AskUserQuestion', qInput, {
          signal: controller2.signal,
          toolUseID: 'tu-2',
        });
        yield* flush;
        const events2 = yield* consumer.events;
        const requested2 = events2.filter((e) => e._tag === 'InteractionRequested').at(-1);
        assert.equal(requested2?._tag, 'InteractionRequested');
        assert.equal(requested2.interaction.kind, 'question');
        assert.equal(requested2.interaction.questions[0]?.options[0]?.label, 'Postgres');
        assert.equal(requested2.interaction.questions[0]?.options[0]?.recommended, true);
        assert.equal(requested2.interaction.questions[0]?.options[0]?.id, 'Postgres (Recommended)');

        yield* conn.respondToPrompt!(requested2.interaction.requestId, {
          kind: 'question',
          cancelled: false,
          answers: { 'Which DB?': ['Postgres (Recommended)'] },
        });
        const questionResult = yield* Effect.promise(() => questionPromise);
        assert.deepEqual(questionResult, {
          behavior: 'allow',
          updatedInput: { ...qInput, answers: { 'Which DB?': 'Postgres (Recommended)' } },
        });

        // 3. AskUserQuestion -> cancelled denies the tool call.
        const controller3 = new AbortController();
        const cancelledPromise = canUseTool('AskUserQuestion', qInput, {
          signal: controller3.signal,
          toolUseID: 'tu-3',
        });
        yield* flush;
        const requested3 = (yield* consumer.events)
          .filter((e) => e._tag === 'InteractionRequested')
          .at(-1);
        assert.equal(requested3?._tag, 'InteractionRequested');
        yield* conn.respondToPrompt!(requested3.interaction.requestId, {
          kind: 'question',
          cancelled: true,
          answers: {},
        });
        const cancelledResult = yield* Effect.promise(() => cancelledPromise);
        assert.equal(cancelledResult.behavior, 'deny');
        yield* flush;

        // 4. EnterPlanMode and ExitPlanMode both deny immediately without emitting InteractionRequested.
        const beforePlan = (yield* consumer.events).length;
        const enterPlanResult = yield* Effect.promise(() =>
          canUseTool(
            'EnterPlanMode',
            {},
            { signal: new AbortController().signal, toolUseID: 'tu-4a' },
          ),
        );
        assert.equal(enterPlanResult.behavior, 'deny');
        const planResult = yield* Effect.promise(() =>
          canUseTool(
            'ExitPlanMode',
            { plan: '# Plan' },
            { signal: new AbortController().signal, toolUseID: 'tu-4b' },
          ),
        );
        assert.equal(planResult.behavior, 'deny');
        yield* flush;
        assert.equal((yield* consumer.events).length, beforePlan);

        // 5. suppressAlwaysAllowRule omits allow_always, defaultToNo puts Deny on digit 1, and
        //    Edit with decisionReason preserves parseable input JSON in detail while surfacing reason in title.
        const editInput = {
          file_path: '/work/a.ts',
          old_string: 'const a = 1;',
          new_string: 'const a = 2;',
        };
        const editPromise = canUseTool('Edit', editInput, {
          signal: new AbortController().signal,
          suggestions,
          suppressAlwaysAllowRule: true,
          defaultToNo: true,
          decisionReason: 'Outside workspace',
          toolUseID: 'tu-edit',
        });
        yield* flush;
        const editReq = (yield* consumer.events)
          .filter((e) => e._tag === 'InteractionRequested')
          .at(-1);
        assert.equal(editReq?._tag, 'InteractionRequested');
        assert.equal(editReq.interaction.kind, 'approval');
        assert.ok(editReq.interaction.title.includes('Outside workspace'));
        assert.deepEqual(JSON.parse(editReq.interaction.detail!), editInput);
        assert.deepEqual(
          editReq.interaction.options.map((o) => [o.id, o.shortcutDigit]),
          [
            ['deny', 1],
            ['allow_once', 2],
          ],
        );
        yield* conn.respondToPrompt!(editReq.interaction.requestId, {
          kind: 'approval',
          optionId: 'deny',
        });
        assert.equal((yield* Effect.promise(() => editPromise)).behavior, 'deny');

        // 6. Abort signal resolves with deny and emits InteractionResolved.
        const controller5 = new AbortController();
        const abortedPromise = canUseTool(
          'Edit',
          { file_path: '/work/a.ts' },
          { signal: controller5.signal, toolUseID: 'tu-5' },
        );
        yield* flush;
        controller5.abort();
        const abortedResult = yield* Effect.promise(() => abortedPromise);
        assert.equal(abortedResult.behavior, 'deny');
        yield* flush;

        // 6. Scope teardown denies any remaining pending canUseTool promise.
        const danglingPromise = canUseTool(
          'Write',
          { file_path: '/work/b.ts' },
          { signal: new AbortController().signal, toolUseID: 'tu-6' },
        );
        yield* flush;
        yield* Fiber.interrupt(consumer.fiber);
        const closedResult = yield* Effect.promise(() => danglingPromise);
        assert.equal(closedResult.behavior, 'deny');
      }),
    ));
});
