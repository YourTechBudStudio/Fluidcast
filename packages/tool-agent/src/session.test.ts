import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  Effect,
  Exit,
  Fiber,
  Option,
  Ref,
  Schedule,
  Scope,
  Stream,
  type Scope as ScopeType,
} from 'effect';
import { LanguageModel } from 'effect/ai';

import { uuidv7, type Action } from '@yourtechbudstudio/fluidcast-core/actions';
import { ToolError, ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { ExecutionId } from '@yourtechbudstudio/fluidcast-harness/protocol';

import {
  actions,
  eventually,
  fakeModel,
  fakeWorker,
  forwardCall,
  stateOf,
  user,
  type FakeWorkerOptions,
} from './fixtures.test.ts';
import { forwardAgentTool, type ForwardAgentToolOptions } from './forward-tool.ts';
import type { Handoff } from './handoff.ts';
import {
  forwardErrorMessage,
  InteractionError,
  type TranscriptMessage,
  type WorkerApprovalInteraction,
  type WorkerEntry,
  type WorkerInteractionResponse,
  type WorkerQuestionInteraction,
  type WorkerSummary,
} from './index.ts';
import { turnTexts } from './worker.ts';

const text = (value: string, parentToolUseId: string | null = null): WorkerEntry => ({
  _tag: 'text',
  parentToolUseId,
  text: value,
});
const promptEntry = (
  value: string,
  extra: {
    readonly isMeta?: boolean;
    readonly id?: string;
    readonly parentToolUseId?: string | null;
  } = {},
): WorkerEntry => ({
  _tag: 'prompt',
  parentToolUseId: extra.parentToolUseId ?? null,
  text: value,
  isMeta: extra.isMeta ?? false,
  ...(extra.id === undefined ? {} : { id: extra.id }),
});
const turnEnd = (outcome = 'success'): WorkerEntry => ({
  _tag: 'turnEnd',
  parentToolUseId: null,
  outcome,
});
const entry = (value: WorkerEntry) => ({ _tag: 'Entry', entry: value }) as const;
const consumed = (...ids: ReadonlyArray<string>) => ({ _tag: 'Consumed', ids }) as const;
const settled = { _tag: 'Settled' } as const;

type Options = Omit<ForwardAgentToolOptions, 'worker'>;

/** A Forward tool over a fake host-owned worker, driven the way the Harness drives it. */
const setup = (options: Options & { readonly fake?: FakeWorkerOptions } = {}) =>
  Effect.gen(function* () {
    const fake = yield* fakeWorker(options.fake);
    const model = yield* fakeModel;
    const { tool, worker } = yield* forwardAgentTool({ worker: fake.worker, ...options }).pipe(
      Effect.provideService(LanguageModel.LanguageModel, model),
    );
    const log = yield* Ref.make<ReadonlyArray<Action>>([]);
    const progress = yield* Ref.make<ReadonlyArray<string>>([]);

    /** A reached call: `assign`, then `run` when it opened a new execution. */
    const send = (handle: string) =>
      Effect.gen(function* () {
        const [call] = actions(forwardCall(handle));
        const state = stateOf(yield* Ref.updateAndGet(log, (all) => [...all, call!]));
        const input = {};
        const proposed = ExecutionId.make(uuidv7());
        const executionId = yield* tool.assign!(input, { handle, state, executionId: proposed });
        if (executionId !== proposed) return { executionId, joined: true as const };
        // In the test's scope, so it outlives a concurrent branch that sent the call.
        const fiber = yield* Effect.forkScoped(
          tool.run(input, {
            handle,
            executionId,
            awaitCommand: Effect.never,
            progress: (value) =>
              Ref.update(progress, (all) => [...all, value]).pipe(Effect.as(true)),
          }),
        );
        return { executionId, joined: false as const, fiber };
      });

    /** Starts `tool.run` for an `active` initialStart's pre-opened execution. */
    const runActive = () =>
      Effect.gen(function* () {
        assert.equal(tool.initialStart?.mode, 'active');
        const executionId = tool.initialStart.call.executionId;
        const fiber = yield* Effect.forkScoped(
          tool.run(tool.initialStart.call.input, {
            handle: 'call_1',
            executionId,
            awaitCommand: Effect.never,
            progress: (value) =>
              Ref.update(progress, (all) => [...all, value]).pipe(Effect.as(true)),
          }),
        );
        return { executionId, fiber };
      });

    /** The IDs of the messages the worker has received, once there are `count`. */
    const ids = (count: number) =>
      eventually(fake.sent, (all) => all.length >= count).pipe(
        Effect.map((all) => all.map((message) => message.id)),
      );

    const snapshot = Stream.runHead(worker.transcript).pipe(Effect.map(Option.getOrThrow));

    return {
      tool,
      worker,
      fake,
      send,
      runActive,
      ids,
      snapshot,
      log,
      progress: Ref.get(progress),
      context: tool.context!,
    };
  });

const run = <A, E>(effect: Effect.Effect<A, E, ScopeType.Scope>) =>
  Effect.runPromise(Effect.scoped(effect));

/** Whether the fiber has not completed yet, after letting the session process what was pushed. */
const stillRunning = (fiber: Fiber.Fiber<unknown, unknown>) =>
  Effect.gen(function* () {
    yield* Effect.sleep('20 millis');
    return fiber.pollUnsafe() === undefined;
  });

const working = 'The agent is working.';

describe('worker session', () => {
  it('attaches to a fresh worker (idle, no initialStart), sends { id, prompt, modifiers }, and delivers its text', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup();
        assert.equal(ctx.tool.initialStart, undefined);
        assert.equal(yield* ctx.fake.subscriptions, 1, 'subscribes to observe once');
        assert.equal(yield* ctx.context, undefined, 'an idle worker adds no context');
        const [idle] = yield* Stream.runHead(ctx.worker.status).pipe(Effect.map(Option.toArray));
        assert.deepEqual(idle, {
          _tag: 'WorkerSummary',
          status: 'idle',
          sessionId: null,
          backgroundTasks: 0,
          activeInteraction: null,
          waitingInteractions: 0,
        });

        const sent = yield* ctx.send('call_1');
        assert.ok(!sent.joined);
        assert.equal(yield* ctx.context, working);

        const [message] = yield* eventually(ctx.fake.sent, (all) => all.length === 1);
        assert.ok(
          message!.prompt.startsWith('The user is talking with you through a voice conversation.'),
        );
        assert.deepEqual(message!.modifiers, []);
        const [summary] = yield* Stream.runHead(ctx.worker.status).pipe(Effect.map(Option.toArray));
        assert.equal(summary?.status, 'working');

        yield* ctx.fake.emit(
          consumed(message!.id),
          entry(text('One.')),
          entry({
            _tag: 'toolCall',
            parentToolUseId: null,
            toolUseId: 't1',
            name: 'Read',
            input: '{}',
            truncated: false,
          }),
          entry(text('Nested.', 't1')),
          entry(text('Two.')),
          entry(turnEnd()),
          settled,
        );
        assert.deepEqual(yield* Fiber.join(sent.fiber), { messages: ['One.', 'Two.'] });
        assert.equal(yield* ctx.context, undefined);
        assert.equal(yield* ctx.fake.subscriptions, 1);
      }),
    ));

  it('joins the busy worker and delivers one result once every message sent was consumed', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup();
        const first = yield* ctx.send('call_1');
        assert.ok(!first.joined);
        const second = yield* ctx.send('call_2');
        assert.deepEqual(second, { executionId: first.executionId, joined: true });
        const [one, two] = yield* ctx.ids(2);
        assert.ok(
          (yield* ctx.fake.sent)[1]!.prompt.startsWith(
            'Here is the voice conversation since the last message you received from it.',
          ),
        );

        // A pure-text turn took in only the first message: its result is superseded.
        yield* ctx.fake.emit(
          consumed(one!),
          entry(text('First answer.')),
          entry(turnEnd()),
          settled,
        );
        assert.ok(yield* stillRunning(first.fiber));
        assert.equal(yield* ctx.context, working);

        yield* ctx.fake.emit(
          consumed(two!),
          entry(text('Steered answer.')),
          entry(turnEnd()),
          settled,
        );
        assert.deepEqual(yield* Fiber.join(first.fiber), {
          messages: ['First answer.', 'Steered answer.'],
        });
        // Single observe subscription for the worker's whole life.
        yield* ctx.send('call_3');
        yield* ctx.ids(3);
        assert.equal(yield* ctx.fake.subscriptions, 1);
      }),
    ));

  it('carries an unsolicited automatic turn into the next period, and supersedes its result', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup();
        const first = yield* ctx.send('call_1');
        const [one] = yield* ctx.ids(1);
        yield* ctx.fake.emit(consumed(one!), entry(text('Done.')), entry(turnEnd()), settled);
        yield* Fiber.join(first.fiber);

        // An automatic turn starts after background work: text A has no period to join yet.
        yield* ctx.fake.emit(entry(text('A')));
        yield* eventually(ctx.context, (value) => value === working);

        const next = yield* ctx.send('call_2');
        assert.ok(!next.joined);
        const [, two] = yield* ctx.ids(2);
        // The automatic turn goes on (B) and ends before the new message is taken in.
        yield* ctx.fake.emit(entry(text('B')), entry(turnEnd()), settled);
        assert.ok(yield* stillRunning(next.fiber));

        yield* ctx.fake.emit(consumed(two!), entry(text('C')), entry(turnEnd()), settled);
        assert.deepEqual(yield* Fiber.join(next.fiber), { messages: ['A', 'B', 'C'] });
      }),
    ));

  it('delivers a completed automatic turn between forwards in the next result, exactly once', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup();
        const first = yield* ctx.send('call_1');
        const [one] = yield* ctx.ids(1);
        yield* ctx.fake.emit(consumed(one!), entry(text('Done.')), entry(turnEnd()), settled);
        assert.deepEqual(yield* Fiber.join(first.fiber), { messages: ['Done.'] });

        // A whole automatic turn, ended before the next forward.
        yield* ctx.fake.emit(entry(text('Update.')), entry(turnEnd()), settled);
        yield* eventually(ctx.context, (value) => value !== working);

        const second = yield* ctx.send('call_2');
        const [, two] = yield* ctx.ids(2);
        yield* ctx.fake.emit(consumed(two!), entry(text('Reply.')), entry(turnEnd()), settled);
        assert.deepEqual(yield* Fiber.join(second.fiber), { messages: ['Update.', 'Reply.'] });

        const third = yield* ctx.send('call_3');
        const [, , three] = yield* ctx.ids(3);
        yield* ctx.fake.emit(consumed(three!), entry(text('Again.')), entry(turnEnd()), settled);
        assert.deepEqual(yield* Fiber.join(third.fiber), { messages: ['Again.'] });
      }),
    ));

  it('keeps the transcript in decision order when worker output races a new hand-off', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup();
        const first = yield* ctx.send('call_0');
        const [id] = yield* ctx.ids(1);
        yield* ctx.fake.emit(consumed(id!), entry(turnEnd()), settled);
        yield* Fiber.join(first.fiber);

        let seen = 0;
        for (let round = 1; round <= 30; round++) {
          const [, sent] = yield* Effect.all(
            [
              ctx.fake.emit(entry(text(`late ${round}`))),
              Effect.andThen(
                Effect.forEach(Array.from({ length: round % 8 }), () => Effect.yieldNow),
                ctx.send(`call_${round}`),
              ),
            ],
            { concurrency: 'unbounded' },
          );
          assert.ok(!sent.joined);
          const ids = yield* ctx.ids(round + 1);
          yield* ctx.fake.emit(
            consumed(ids[round]!),
            entry(text(`reply ${round}`)),
            entry(turnEnd()),
            settled,
          );
          const result = yield* Fiber.join(sent.fiber);

          const snapshot = yield* ctx.snapshot;
          assert.equal(snapshot._tag, 'TranscriptSnapshot');
          const entries = snapshot._tag === 'TranscriptSnapshot' ? snapshot.entries : [];
          const since = entries
            .slice(seen)
            .flatMap((item) => (item._tag === 'text' ? [item.text] : []));
          assert.deepEqual(result.messages, since, `round ${round}`);
          assert.deepEqual([...since].sort(), [`late ${round}`, `reply ${round}`]);
          seen = entries.length;
        }
      }),
    ));

  it('turns an error turn end into a ToolError with what the worker wrote, and reports it failed', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup();
        const sent = yield* ctx.send('call_1');
        const [one] = yield* ctx.ids(1);
        yield* ctx.fake.emit(
          consumed(one!),
          entry(text('Partial.')),
          entry(turnEnd('error_max_turns')),
          settled,
        );
        assert.deepEqual(
          yield* Effect.exit(Fiber.join(sent.fiber)),
          Exit.fail(
            new ToolError({
              message: forwardErrorMessage({ outcome: 'error_max_turns', messages: ['Partial.'] }),
            }),
          ),
        );
        assert.equal(yield* ctx.context, "The agent's last turn stopped with an error.");
      }),
    ));

  it('names the usage limit reset time in the ToolError of a usage_limit turn end', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup();
        const sent = yield* ctx.send('call_1');
        const [one] = yield* ctx.ids(1);
        yield* ctx.fake.emit(
          consumed(one!),
          entry({
            _tag: 'turnEnd',
            parentToolUseId: null,
            outcome: 'usage_limit',
            resetsAt: 1_790_000_000,
          }),
          settled,
        );
        assert.deepEqual(
          yield* Effect.exit(Fiber.join(sent.fiber)),
          Exit.fail(
            new ToolError({
              message:
                'The work stopped with an error (usage_limit). The usage limit resets at 2026-09-21T14:13:20.000Z.',
            }),
          ),
        );
      }),
    ));

  it('reports a busy observe failure through run only, and refuses later calls with it', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup();
        const faults = yield* Effect.forkChild(Stream.runCollect(ctx.tool.faults!));
        const sent = yield* ctx.send('call_1');
        yield* ctx.ids(1);
        const fault = new ToolFault({ reason: 'ClaudeExited' });
        yield* ctx.fake.fail(fault);
        assert.deepEqual(yield* Effect.exit(Fiber.join(sent.fiber)), Exit.fail(fault));
        assert.equal(yield* ctx.context, "The agent's last turn stopped with an error.");

        const again = yield* ctx.send('call_2');
        assert.ok(!again.joined);
        assert.deepEqual(yield* Effect.exit(Fiber.join(again.fiber)), Exit.fail(fault));
        assert.equal((yield* ctx.fake.sent).length, 1);
        assert.ok(yield* stillRunning(faults), 'nothing reached faults');
      }),
    ));

  for (const [how, fault] of [
    ['fails', new ToolFault({ reason: 'ClaudeExited' })],
    ['ends', new ToolFault({ reason: 'WorkerEnded' })],
  ] as const) {
    it(`reports an idle observe stream that ${how} through faults, exactly once`, () =>
      run(
        Effect.gen(function* () {
          const ctx = yield* setup();
          const faults = yield* Effect.forkChild(
            Stream.runCollect(ctx.tool.faults!.pipe(Stream.take(1))),
          );
          if (how === 'fails') yield* ctx.fake.fail(fault);
          else yield* ctx.fake.end;
          assert.deepEqual(yield* Fiber.join(faults), [fault]);
          const more = yield* Effect.forkChild(Stream.runCollect(ctx.tool.faults!));
          assert.ok(yield* stillRunning(more), 'reported once');
          yield* Fiber.interrupt(more);
        }),
      ));
  }

  it('routes worker.send ToolFault through onFault without leaking out of assign, and stays idempotent on concurrent observe failure', () =>
    run(
      Effect.gen(function* () {
        const sendFault = new ToolFault({ reason: 'SendFailed' });
        const ctx = yield* setup({
          fake: {
            send: () => Effect.fail(sendFault),
          },
        });
        const faults = yield* Effect.forkChild(Stream.runCollect(ctx.tool.faults!));
        const sent = yield* ctx.send('call_1');
        assert.ok(!sent.joined);
        assert.deepEqual(yield* Effect.exit(Fiber.join(sent.fiber)), Exit.fail(sendFault));
        // A concurrent observe failure after send already faulted must not emit a duplicate fault.
        yield* ctx.fake.fail(new ToolFault({ reason: 'ObserveAlsoFailed' }));
        assert.ok(yield* stillRunning(faults), 'no duplicate fault on faults stream');
        assert.deepEqual(yield* ctx.worker.fault, sendFault);
        yield* Fiber.interrupt(faults);
      }),
    ));

  it('gives the hook the conversation and sends structured { id, prompt, modifiers } to worker.send', () =>
    run(
      Effect.gen(function* () {
        const seen: Array<Handoff> = [];
        const ctx = yield* setup({
          hook: (handoff) => {
            seen.push(handoff);
            return {
              prompt: `P:${handoff.conversation.length}`,
              modifiers: [{ name: 'a' }, { name: 'b' }],
            };
          },
        });
        yield* Ref.set(ctx.log, actions(user('Hello.')));
        yield* ctx.send('call_1');
        yield* Ref.update(ctx.log, (all) => [...all, ...actions(user('Faster, please.'))]);
        yield* ctx.send('call_2');
        const received = yield* eventually(ctx.fake.sent, (all) => all.length === 2);
        assert.deepEqual(
          received.map(({ prompt, modifiers }) => ({ prompt, modifiers })),
          [
            { prompt: 'P:1', modifiers: [{ name: 'a' }, { name: 'b' }] },
            { prompt: 'P:1', modifiers: [{ name: 'a' }, { name: 'b' }] },
          ],
        );
        assert.deepEqual(
          seen.map(({ conversation, isFirstMessage }) => ({ conversation, isFirstMessage })),
          [
            { conversation: [{ kind: 'user', text: 'Hello.' }], isFirstMessage: true },
            { conversation: [{ kind: 'user', text: 'Faster, please.' }], isFirstMessage: false },
          ],
        );
        assert.ok(seen[0]!.rendered.includes('**User:** Hello.'));
        // Live prompt entries emitted by worker.send are tagged source: 'fluidcast'.
        const snapshot = yield* eventually(
          ctx.snapshot,
          (snap) => snap._tag === 'TranscriptSnapshot' && snap.entries.length === 2,
        );
        assert.deepEqual(snapshot._tag === 'TranscriptSnapshot' && snapshot.entries, [
          { _tag: 'prompt', parentToolUseId: null, source: 'fluidcast', text: '/a /b P:1' },
          { _tag: 'prompt', parentToolUseId: null, source: 'fluidcast', text: '/a /b P:1' },
        ]);
      }),
    ));

  it('maps live prompts with unknown IDs to source earlier and drops live meta prompts', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup();
        yield* ctx.fake.emit(
          entry(promptEntry('From host chat UI', { id: 'host-msg-1' })),
          entry(promptEntry('<task-notification>done</task-notification>', { isMeta: true })),
          entry(text('Reply.')),
        );
        const snap = yield* eventually(
          ctx.snapshot,
          (value) => value._tag === 'TranscriptSnapshot' && value.entries.length === 2,
        );
        assert.deepEqual(snap._tag === 'TranscriptSnapshot' && snap.entries, [
          { _tag: 'prompt', parentToolUseId: null, source: 'earlier', text: 'From host chat UI' },
          { _tag: 'text', parentToolUseId: null, text: 'Reply.' },
        ]);
      }),
    ));

  it('dies in assign, sending nothing, when the hook throws', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup({
          hook: () => {
            throw new Error('bad hook');
          },
        });
        const exit = yield* Effect.exit(ctx.send('call_1'));
        assert.ok(Exit.isFailure(exit) && Exit.hasDies(exit));
        assert.equal(yield* ctx.context, undefined);
        assert.equal((yield* ctx.fake.sent).length, 0);
      }),
    ));

  it('streams the transcript as a snapshot then appends', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup();
        yield* ctx.send('call_1');
        yield* ctx.ids(1);
        yield* eventually(
          ctx.snapshot,
          (snap) => snap._tag === 'TranscriptSnapshot' && snap.entries.length === 1,
        );
        const received = yield* Ref.make<ReadonlyArray<TranscriptMessage>>([]);
        yield* Effect.forkChild(
          Stream.runForEach(ctx.worker.transcript, (message) =>
            Ref.update(received, (all) => [...all, message]),
          ),
        );
        yield* eventually(Ref.get(received), (all) => all.length === 1);
        yield* ctx.fake.emit(entry(text('One.')));
        yield* ctx.fake.emit(entry(text('Two.')), entry(text('Three.')));
        const texts = (all: ReadonlyArray<TranscriptMessage>) =>
          all
            .flatMap((message) => message.entries)
            .map((item) => (item._tag === 'text' ? item.text : item._tag));
        const messages = yield* eventually(Ref.get(received), (all) => texts(all).length === 4);
        assert.equal(messages[0]?._tag, 'TranscriptSnapshot');
        assert.ok(messages.slice(1).every((message) => message._tag === 'TranscriptAppended'));
        assert.deepEqual(texts(messages), ['prompt', 'One.', 'Two.', 'Three.']);
      }),
    ));

  it('has no session ID until the agent reports it, which changes neither status nor transcript', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup();
        const summaries = yield* Ref.make<ReadonlyArray<WorkerSummary>>([]);
        yield* Effect.forkChild(
          Stream.runForEach(ctx.worker.status, (summary) =>
            Ref.update(summaries, (all) => [...all, summary]),
          ),
        );
        yield* eventually(Ref.get(summaries), (all) => all.length === 1);
        const sent = yield* ctx.send('call_1');
        const [id] = yield* ctx.ids(1);
        yield* eventually(Ref.get(summaries), (all) => all.length === 2);
        yield* eventually(
          ctx.snapshot,
          (snap) => snap._tag === 'TranscriptSnapshot' && snap.entries.length === 1,
        );
        const before = (yield* ctx.snapshot).entries;

        yield* ctx.fake.emit({ _tag: 'SessionStarted', sessionId: 'agent-session' });
        const seen = yield* eventually(Ref.get(summaries), (all) => all.length === 3);
        assert.deepEqual(seen, [
          {
            _tag: 'WorkerSummary',
            status: 'idle',
            sessionId: null,
            backgroundTasks: 0,
            activeInteraction: null,
            waitingInteractions: 0,
          },
          {
            _tag: 'WorkerSummary',
            status: 'working',
            sessionId: null,
            backgroundTasks: 0,
            activeInteraction: null,
            waitingInteractions: 0,
          },
          {
            _tag: 'WorkerSummary',
            status: 'working',
            sessionId: 'agent-session',
            backgroundTasks: 0,
            activeInteraction: null,
            waitingInteractions: 0,
          },
        ]);
        assert.deepEqual((yield* ctx.snapshot).entries, before, 'no transcript entry');

        yield* ctx.fake.emit(consumed(id!), entry(text('Done.')), entry(turnEnd()), settled);
        assert.deepEqual(yield* Fiber.join(sent.fiber), { messages: ['Done.'] });
        const [idle] = yield* Stream.runHead(ctx.worker.status).pipe(Effect.map(Option.toArray));
        assert.deepEqual(idle, {
          _tag: 'WorkerSummary',
          status: 'idle',
          sessionId: 'agent-session',
          backgroundTasks: 0,
          activeInteraction: null,
          waitingInteractions: 0,
        });
      }),
    ));

  it('reports the background-task count, alone or with status, and resets it on a fault', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup();
        const summaries = yield* Ref.make<ReadonlyArray<WorkerSummary>>([]);
        yield* Effect.forkChild(
          Stream.runForEach(ctx.worker.status, (summary) =>
            Ref.update(summaries, (all) => [...all, summary]),
          ),
        );
        yield* eventually(Ref.get(summaries), (all) => all.length === 1);
        const sent = yield* ctx.send('call_1');
        const [id] = yield* ctx.ids(1);
        yield* eventually(Ref.get(summaries), (all) => all.length === 2);
        yield* eventually(
          ctx.snapshot,
          (snap) => snap._tag === 'TranscriptSnapshot' && snap.entries.length === 1,
        );

        const before = (yield* ctx.snapshot).entries;
        yield* ctx.fake.emit({ _tag: 'BackgroundTasks', count: 2 });
        yield* eventually(Ref.get(summaries), (all) => all.length === 3);
        yield* ctx.fake.emit({ _tag: 'BackgroundTasks', count: 2 });
        assert.deepEqual((yield* ctx.snapshot).entries, before, 'no transcript entry');
        yield* ctx.fake.emit(consumed(id!), entry(text('Started.')), entry(turnEnd()), settled);
        yield* Fiber.join(sent.fiber);
        yield* ctx.fake.fail(new ToolFault({ reason: 'ClaudeExited' }));
        const seen = yield* eventually(Ref.get(summaries), (all) => all.length === 5);
        assert.deepEqual(
          seen.map((summary) => [summary.status, summary.backgroundTasks]),
          [
            ['idle', 0],
            ['working', 0],
            ['working', 2],
            ['idle', 2],
            ['failed', 0],
          ],
        );
      }),
    ));

  it('records thinking entries as activity, never as result text', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup();
        const sent = yield* ctx.send('call_1');
        const [id] = yield* ctx.ids(1);
        const thinking: WorkerEntry = { _tag: 'thinking', parentToolUseId: null, summary: '' };
        yield* ctx.fake.emit(
          consumed(id!),
          entry(thinking),
          entry(text('Done.')),
          entry(turnEnd()),
          settled,
        );
        assert.deepEqual(yield* Fiber.join(sent.fiber), { messages: ['Done.'] });
        assert.deepEqual(
          (yield* ctx.snapshot).entries.map((value) => value._tag),
          ['prompt', 'thinking', 'text', 'turnEnd'],
        );
      }),
    ));

  it('offers progress while a period runs and stops when it ends', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup({ progress: { schedule: Schedule.spaced('5 millis') } });
        const sent = yield* ctx.send('call_1');
        const [id] = yield* ctx.ids(1);
        yield* Effect.sleep('20 millis');
        assert.deepEqual(yield* ctx.progress, [], 'the hand-off alone is not activity');
        yield* ctx.fake.emit(entry(text('Reading.')));
        yield* eventually(ctx.progress, (all) => all.length === 1);
        assert.deepEqual(yield* ctx.progress, ['Working through the plan.']);
        yield* ctx.fake.emit(consumed(id!), entry(text('More.')), entry(turnEnd()), settled);
        yield* Fiber.join(sent.fiber);
        const after = (yield* ctx.progress).length;
        yield* Effect.sleep('30 millis');
        assert.equal((yield* ctx.progress).length, after);
      }),
    ));

  it('detaches from observe cleanly on scope close without faulting', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const ctx = yield* setup().pipe(Scope.provide(scope));
        const faults = yield* Effect.forkChild(Stream.runCollect(ctx.tool.faults!));
        yield* ctx.fake.emit({ _tag: 'SessionStarted', sessionId: 'agent-session' });
        yield* eventually(ctx.worker.sessionId, (id) => id === 'agent-session');
        yield* Scope.close(scope, Exit.void);
        assert.equal(yield* ctx.fake.detached, true);
        assert.ok(yield* stillRunning(faults));
        assert.equal(yield* ctx.worker.sessionId, 'agent-session');
        yield* Fiber.interrupt(faults);
      }),
    ));
});

describe('attach protocol and errors', () => {
  it('fails forwardAgentTool with ToolFault when observe fails before Snapshot', () =>
    run(
      Effect.gen(function* () {
        const fault = new ToolFault({ reason: 'WorkerUnavailable' });
        const fake = yield* fakeWorker({ observe: Stream.fail(fault) });
        const exit = yield* Effect.exit(
          forwardAgentTool({ worker: fake.worker }).pipe(
            Effect.provideService(LanguageModel.LanguageModel, yield* fakeModel),
          ),
        );
        assert.deepEqual(exit, Exit.fail(fault));
      }),
    ));

  it('fails forwardAgentTool with WorkerEnded when observe ends before Snapshot', () =>
    run(
      Effect.gen(function* () {
        const fake = yield* fakeWorker({ observe: Stream.empty });
        const exit = yield* Effect.exit(
          forwardAgentTool({ worker: fake.worker }).pipe(
            Effect.provideService(LanguageModel.LanguageModel, yield* fakeModel),
          ),
        );
        assert.deepEqual(exit, Exit.fail(new ToolFault({ reason: 'WorkerEnded' })));
      }),
    ));

  it('fails forwardAgentTool with WorkerProtocolError when observe emits a non-Snapshot first', () =>
    run(
      Effect.gen(function* () {
        const fake = yield* fakeWorker({ observe: Stream.make({ _tag: 'Settled' }) });
        const exit = yield* Effect.exit(
          forwardAgentTool({ worker: fake.worker }).pipe(
            Effect.provideService(LanguageModel.LanguageModel, yield* fakeModel),
          ),
        );
        assert.deepEqual(exit, Exit.fail(new ToolFault({ reason: 'WorkerProtocolError' })));
      }),
    ));

  it('faults the session with WorkerProtocolError if a second Snapshot arrives after attach', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup();
        const faults = yield* Effect.forkChild(
          Stream.runCollect(ctx.tool.faults!.pipe(Stream.take(1))),
        );
        yield* ctx.fake.emit({
          _tag: 'Snapshot',
          sessionId: null,
          busy: false,
          backgroundTasks: 0,
          history: [],
        });
        assert.deepEqual(yield* Fiber.join(faults), [
          new ToolFault({ reason: 'WorkerProtocolError' }),
        ]);
      }),
    ));
});

describe('automatic startup from initial Snapshot', () => {
  it('opens idle (initialStart undefined) when idle with history but no assistant text after last non-meta prompt', () =>
    run(
      Effect.gen(function* () {
        const history: ReadonlyArray<WorkerEntry> = [
          promptEntry('First question'),
          text('Old answer.'),
          promptEntry('Second question'),
          promptEntry('<task-notification>meta</task-notification>', { isMeta: true }),
          text('Subagent text.', 'tool_1'),
        ];
        const ctx = yield* setup({
          fake: { snapshot: { sessionId: 'sess-1', busy: false, history } },
        });
        assert.equal(ctx.tool.initialStart, undefined);
        assert.equal(yield* ctx.worker.sessionId, 'sess-1');
        assert.deepEqual((yield* ctx.snapshot).entries, [
          { _tag: 'prompt', parentToolUseId: null, source: 'earlier', text: 'First question' },
          { _tag: 'text', parentToolUseId: null, text: 'Old answer.' },
          { _tag: 'prompt', parentToolUseId: null, source: 'earlier', text: 'Second question' },
          { _tag: 'text', parentToolUseId: 'tool_1', text: 'Subagent text.' },
        ]);
      }),
    ));

  it('opens in ready mode with ordered top-level messages (ignoring subagent text and meta prompts)', () =>
    run(
      Effect.gen(function* () {
        const history: ReadonlyArray<WorkerEntry> = [
          promptEntry('Earlier'),
          text('Stale.'),
          promptEntry('Latest question'),
          text('Part one.'),
          text('Subagent note.', 'tool_1'),
          promptEntry('<task-notification>meta</task-notification>', { isMeta: true }),
          text('Part two.'),
        ];
        const ctx = yield* setup({
          continuePrompt: 'Custom walk-through.',
          continueLabel: 'Custom label',
          fake: { snapshot: { sessionId: 'sess-2', busy: false, history } },
        });
        assert.deepEqual(ctx.tool.initialStart, {
          mode: 'ready',
          message: 'Custom walk-through.',
          call: {
            label: 'Custom label',
            input: {},
            result: { messages: ['Part one.', 'Part two.'] },
          },
        });
        assert.deepEqual(turnTexts(history), ['Part one.', 'Part two.']);
      }),
    ));

  it('uses default continuePrompt and continueLabel in ready mode', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup({
          fake: {
            snapshot: {
              sessionId: 'sess-3',
              busy: false,
              history: [promptEntry('Hi'), text('Hello.')],
            },
          },
        });
        assert.deepEqual(ctx.tool.initialStart, {
          mode: 'ready',
          message: 'Walk me through your last answer.',
          call: {
            label: 'Your last answer in this session',
            input: {},
            result: { messages: ['Hello.'] },
          },
        });
      }),
    ));

  it('opens in active mode when busy: combines pre-attach and post-attach top-level texts and offers progress', () =>
    run(
      Effect.gen(function* () {
        const history: ReadonlyArray<WorkerEntry> = [
          promptEntry('Old turn'),
          text('Old answer.'),
          promptEntry('Current busy turn'),
          text('Started before attach.'),
          text('Subagent work.', 't1'),
        ];
        const ctx = yield* setup({
          progress: { schedule: Schedule.spaced('5 millis') },
          fake: {
            snapshot: { sessionId: 'sess-busy', busy: true, backgroundTasks: 1, history },
          },
        });
        assert.equal(ctx.tool.initialStart?.mode, 'active');
        assert.equal(ctx.tool.initialStart?.message, 'Walk me through your last answer.');
        assert.equal(ctx.tool.initialStart?.call.label, 'Your last answer in this session');
        assert.equal(yield* ctx.context, working);

        const active = yield* ctx.runActive();
        // Pre-attach activity in the current turn already triggers progress snapshots.
        yield* eventually(ctx.progress, (all) => all.length >= 1);

        yield* ctx.fake.emit(entry(text('Finished after attach.')), entry(turnEnd()), settled);
        assert.deepEqual(yield* Fiber.join(active.fiber), {
          messages: ['Started before attach.', 'Finished after attach.'],
        });
        assert.equal(yield* ctx.context, undefined);
      }),
    ));

  it('handles Settled arriving before run is called on a busy attach (race-free)', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup({
          fake: {
            snapshot: {
              sessionId: 'sess-race',
              busy: true,
              history: [promptEntry('Busy'), text('Before.')],
            },
            initialEvents: [entry(text('After.')), entry(turnEnd()), settled],
          },
        });
        // Wait for the observer to process Settled before Harness invokes run.
        yield* eventually(ctx.context, (value) => value === undefined);
        const active = yield* ctx.runActive();
        assert.deepEqual(yield* Fiber.join(active.fiber), { messages: ['Before.', 'After.'] });
      }),
    ));

  it('steers a busy mid-turn attach: joins call_1, excludes synthetic start, sets isFirstMessage true, and supersedes until consumed', () =>
    run(
      Effect.gen(function* () {
        const seen: Array<Handoff> = [];
        const ctx = yield* setup({
          hook: (handoff) => {
            seen.push(handoff);
            return { prompt: handoff.rendered, modifiers: handoff.modifiers };
          },
          fake: {
            snapshot: {
              sessionId: 'sess-steer',
              busy: true,
              history: [promptEntry('Original task'), text('Working on it.')],
            },
          },
        });
        const active = yield* ctx.runActive();
        // Simulate Harness log: [UserMessage(continuePrompt), ToolCall('call_1'), UserMessage('Focus on tests')]
        yield* Ref.set(
          ctx.log,
          actions(
            user('Walk me through your last answer.'),
            forwardCall('call_1'),
            user('Focus on tests.'),
          ),
        );
        const steered = yield* ctx.send('call_2');
        assert.deepEqual(steered, { executionId: active.executionId, joined: true });

        const [sentMessage] = yield* eventually(ctx.fake.sent, (all) => all.length === 1);
        assert.equal(seen.length, 1);
        assert.equal(seen[0]!.isFirstMessage, true, 'first Fluidcast message gets voice intro');
        assert.deepEqual(seen[0]!.conversation, [{ kind: 'user', text: 'Focus on tests.' }]);
        assert.ok(!sentMessage!.prompt.includes('Walk me through your last answer.'));

        // Original turn settles before consuming steered message -> superseded!
        yield* ctx.fake.emit(entry(text('Original done.')), entry(turnEnd()), settled);
        assert.ok(yield* stillRunning(active.fiber));

        // Steered turn consumes message and settles -> combined result!
        yield* ctx.fake.emit(
          consumed(sentMessage!.id),
          entry(text('Tests done.')),
          entry(turnEnd()),
          settled,
        );
        assert.deepEqual(yield* Fiber.join(active.fiber), {
          messages: ['Working on it.', 'Original done.', 'Tests done.'],
        });
      }),
    ));

  it('fails an active mid-turn attach with ToolError when the turn fails (including pre-attach failing turnEnd)', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup({
          fake: {
            snapshot: {
              sessionId: 'sess-fail',
              busy: true,
              backgroundTasks: 1,
              history: [promptEntry('Task'), text('Partial.'), turnEnd('error_max_turns')],
            },
          },
        });
        const active = yield* ctx.runActive();
        yield* ctx.fake.emit({ _tag: 'BackgroundTasks', count: 0 }, settled);
        assert.deepEqual(
          yield* Effect.exit(Fiber.join(active.fiber)),
          Exit.fail(
            new ToolError({
              message: forwardErrorMessage({ outcome: 'error_max_turns', messages: ['Partial.'] }),
            }),
          ),
        );
        assert.equal(yield* ctx.context, "The agent's last turn stopped with an error.");
      }),
    ));
});

describe('worker handle fault and session ID', () => {
  it('completes fault with a fault that ended an open period', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup();
        const faulted = yield* Effect.forkChild(ctx.worker.fault);
        const sent = yield* ctx.send('call_1');
        yield* ctx.ids(1);
        const fault = new ToolFault({ reason: 'ClaudeExited' });
        yield* ctx.fake.fail(fault);
        assert.deepEqual(yield* Fiber.join(faulted), fault);
        assert.deepEqual(yield* Effect.exit(Fiber.join(sent.fiber)), Exit.fail(fault));
        assert.deepEqual(yield* ctx.worker.fault, fault, 'a later read sees the recorded fault');
      }),
    ));

  it('does not complete fault on a failed turn', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup();
        const faulted = yield* Effect.forkChild(ctx.worker.fault);
        const sent = yield* ctx.send('call_1');
        const [id] = yield* ctx.ids(1);
        yield* ctx.fake.emit(consumed(id!), entry(turnEnd('error_max_turns')), settled);
        assert.ok(Exit.isFailure(yield* Effect.exit(Fiber.join(sent.fiber))));
        assert.equal(yield* ctx.context, "The agent's last turn stopped with an error.");
        assert.ok(yield* stillRunning(faulted));
        yield* Fiber.interrupt(faulted);
      }),
    ));
});

describe('worker interactions', () => {
  const approval = (requestId: string): WorkerApprovalInteraction => ({
    kind: 'approval',
    requestId,
    toolName: 'Bash',
    title: `Run ${requestId}`,
    command: 'pnpm test',
    cwd: '/repo',
    detail: null,
    options: [
      { id: 'allow', label: 'Allow once', kind: 'allow_once', shortcutDigit: 1 },
      { id: 'deny', label: 'Deny', kind: 'deny', shortcutDigit: 2 },
    ],
    requestedAt: 1,
  });

  const question = (requestId: string): WorkerQuestionInteraction => ({
    kind: 'question',
    requestId,
    title: `Ask ${requestId}`,
    questions: [
      {
        id: 'q1',
        tabLabel: 'Choice',
        question: 'Pick one?',
        multiSelect: false,
        allowCustomAnswer: true,
        isSecret: false,
        options: [{ id: 'a', label: 'A', description: null, recommended: true }],
      },
    ],
    requestedAt: 2,
  });

  it('initializes activeInteraction and waitingInteractions from the snapshot', () =>
    run(
      Effect.gen(function* () {
        const active = approval('req-snap');
        const ctx = yield* setup({
          fake: {
            snapshot: {
              busy: true,
              sessionId: 's1',
              activeInteraction: active,
              waitingInteractions: 2,
            },
          },
        });
        const [summary] = yield* Stream.runHead(ctx.worker.status).pipe(Effect.map(Option.toArray));
        assert.deepEqual(summary, {
          _tag: 'WorkerSummary',
          status: 'working',
          sessionId: 's1',
          backgroundTasks: 0,
          activeInteraction: active,
          waitingInteractions: 2,
        });
      }),
    ));

  it('queues live InteractionRequested in FIFO order, deduplicates, promotes on resolve, and tracks host queue changes', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup();
        const summaries = yield* Ref.make<ReadonlyArray<WorkerSummary>>([]);
        yield* Effect.forkChild(
          Stream.runForEach(ctx.worker.status, (summary) =>
            Ref.update(summaries, (all) => [...all, summary]),
          ),
        );
        yield* eventually(Ref.get(summaries), (all) => all.length === 1);

        const first = approval('req-1');
        const second = question('req-2');
        const third = approval('req-3');

        yield* ctx.fake.emit(
          { _tag: 'InteractionRequested', interaction: first },
          // Duplicate of active is ignored.
          { _tag: 'InteractionRequested', interaction: first },
          { _tag: 'InteractionRequested', interaction: second },
          // Duplicate of queued is ignored.
          { _tag: 'InteractionRequested', interaction: second },
          { _tag: 'InteractionRequested', interaction: third },
          { _tag: 'InteractionQueueChanged', waiting: 1 },
        );
        yield* eventually(
          Ref.get(summaries),
          (all) =>
            all.at(-1)?.activeInteraction?.requestId === 'req-1' &&
            all.at(-1)?.waitingInteractions === 3,
        );

        // Resolving a queued item removes it from the queue without disturbing active.
        yield* ctx.fake.emit({ _tag: 'InteractionResolved', requestId: 'req-2' });
        yield* eventually(Ref.get(summaries), (all) => all.at(-1)?.waitingInteractions === 2);
        assert.equal((yield* Ref.get(summaries)).at(-1)?.activeInteraction?.requestId, 'req-1');

        // Resolving active promotes the next queued item (req-3); host waiting stays untouched.
        yield* ctx.fake.emit({ _tag: 'InteractionResolved', requestId: 'req-1' });
        yield* eventually(
          Ref.get(summaries),
          (all) => all.at(-1)?.activeInteraction?.requestId === 'req-3',
        );
        assert.equal((yield* Ref.get(summaries)).at(-1)?.waitingInteractions, 1);

        // Resolving req-3 clears active; InteractionQueueChanged updates host waiting to 0.
        yield* ctx.fake.emit(
          { _tag: 'InteractionResolved', requestId: 'req-3' },
          { _tag: 'InteractionQueueChanged', waiting: 0 },
        );
        const final = yield* eventually(
          Ref.get(summaries),
          (all) => all.at(-1)?.activeInteraction === null && all.at(-1)?.waitingInteractions === 0,
        );
        assert.equal(final.at(-1)?.activeInteraction, null);
        assert.equal(final.at(-1)?.waitingInteractions, 0);
      }),
    ));

  it('tracks host-owned queue promotion across attach, resolve, request, and queue count updates', () =>
    run(
      Effect.gen(function* () {
        const first = approval('req-1');
        const second = question('req-2');
        const ctx = yield* setup({
          fake: {
            snapshot: {
              busy: true,
              sessionId: 's1',
              activeInteraction: first,
              waitingInteractions: 1,
            },
          },
        });
        const summaries = yield* Ref.make<ReadonlyArray<WorkerSummary>>([]);
        yield* Effect.forkChild(
          Stream.runForEach(ctx.worker.status, (summary) =>
            Ref.update(summaries, (all) => [...all, summary]),
          ),
        );
        yield* eventually(Ref.get(summaries), (all) => all.length === 1);

        yield* ctx.fake.emit(
          { _tag: 'InteractionResolved', requestId: 'req-1' },
          { _tag: 'InteractionRequested', interaction: second },
          { _tag: 'InteractionQueueChanged', waiting: 0 },
        );
        const final = yield* eventually(
          Ref.get(summaries),
          (all) =>
            all.at(-1)?.activeInteraction?.requestId === 'req-2' &&
            all.at(-1)?.waitingInteractions === 0,
        );
        assert.deepEqual(final.at(-1)?.activeInteraction, second);
        assert.equal(final.at(-1)?.waitingInteractions, 0);
      }),
    ));

  it('clears active, queued, and host-waiting interactions on a worker fault', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup({
          fake: {
            snapshot: {
              busy: true,
              activeInteraction: approval('req-1'),
              waitingInteractions: 1,
            },
          },
        });
        yield* ctx.fake.emit({ _tag: 'InteractionRequested', interaction: question('req-2') });
        yield* eventually(
          Stream.runHead(ctx.worker.status).pipe(Effect.map(Option.getOrUndefined)),
          (summary) => summary?.waitingInteractions === 2,
        );

        yield* ctx.fake.fail(new ToolFault({ reason: 'ClaudeExited' }));
        const cleared = yield* eventually(
          Stream.runHead(ctx.worker.status).pipe(Effect.map(Option.getOrUndefined)),
          (summary) => summary?.status === 'failed',
        );
        assert.equal(cleared?.activeInteraction, null);
        assert.equal(cleared?.waitingInteractions, 0);
      }),
    ));

  it('pauses progress snapshots while an interaction is active and resumes once resolved', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup({ progress: { schedule: Schedule.spaced('5 millis') } });
        const sent = yield* ctx.send('call_1');
        const [id] = yield* ctx.ids(1);

        yield* ctx.fake.emit(
          { _tag: 'InteractionRequested', interaction: approval('req-1') },
          entry(text('Waiting for approval.')),
        );
        yield* Effect.sleep('25 millis');
        assert.deepEqual(yield* ctx.progress, [], 'no progress while blocked on a prompt');

        yield* ctx.fake.emit({ _tag: 'InteractionResolved', requestId: 'req-1' });
        yield* eventually(ctx.progress, (all) => all.length === 1);
        assert.deepEqual(yield* ctx.progress, ['Working through the plan.']);

        yield* ctx.fake.emit(consumed(id!), entry(text('Done.')), entry(turnEnd()), settled);
        yield* Fiber.join(sent.fiber);
      }),
    ));

  it('validates respondToPrompt and routes ToolFault through onFault', () =>
    run(
      Effect.gen(function* () {
        const received = yield* Ref.make<
          ReadonlyArray<{
            readonly requestId: string;
            readonly response: WorkerInteractionResponse;
          }>
        >([]);
        const shouldFault = yield* Ref.make(false);
        const ctx = yield* setup({
          fake: {
            respondToPrompt: (requestId, response) =>
              Effect.gen(function* () {
                if (yield* Ref.get(shouldFault)) {
                  return yield* Effect.fail(new ToolFault({ reason: 'ClaudeExited' }));
                }
                yield* Ref.update(received, (all) => [...all, { requestId, response }]);
              }),
          },
        });

        // No active interaction -> StaleRequest.
        assert.deepEqual(
          yield* Effect.flip(
            ctx.worker.respondToPrompt('req-1', { kind: 'approval', optionId: 'allow' }),
          ),
          new InteractionError({ reason: 'StaleRequest' }),
        );

        const active = approval('req-1');
        yield* ctx.fake.emit({ _tag: 'InteractionRequested', interaction: active });
        yield* eventually(
          Stream.runHead(ctx.worker.status).pipe(Effect.map(Option.getOrUndefined)),
          (summary) => summary?.activeInteraction?.requestId === 'req-1',
        );

        // Wrong requestId -> StaleRequest.
        assert.deepEqual(
          yield* Effect.flip(
            ctx.worker.respondToPrompt('req-other', { kind: 'approval', optionId: 'allow' }),
          ),
          new InteractionError({ reason: 'StaleRequest' }),
        );

        // Wrong kind -> InvalidResponse.
        assert.deepEqual(
          yield* Effect.flip(
            ctx.worker.respondToPrompt('req-1', { kind: 'question', cancelled: true, answers: {} }),
          ),
          new InteractionError({ reason: 'InvalidResponse' }),
        );

        // Unknown approval optionId -> InvalidResponse.
        assert.deepEqual(
          yield* Effect.flip(
            ctx.worker.respondToPrompt('req-1', { kind: 'approval', optionId: 'bogus' }),
          ),
          new InteractionError({ reason: 'InvalidResponse' }),
        );

        // Valid response forwards without optimistically clearing activeInteraction.
        yield* ctx.worker.respondToPrompt('req-1', { kind: 'approval', optionId: 'allow' });
        assert.deepEqual(yield* Ref.get(received), [
          { requestId: 'req-1', response: { kind: 'approval', optionId: 'allow' } },
        ]);
        const stillActive = yield* Stream.runHead(ctx.worker.status).pipe(
          Effect.map(Option.getOrUndefined),
        );
        assert.equal(stillActive?.activeInteraction?.requestId, 'req-1');

        // ToolFault from worker.respondToPrompt routes through onFault and re-fails.
        yield* Ref.set(shouldFault, true);
        const faulted = yield* Effect.forkChild(ctx.worker.fault);
        const failure = yield* Effect.flip(
          ctx.worker.respondToPrompt('req-1', { kind: 'approval', optionId: 'allow' }),
        );
        assert.deepEqual(failure, new ToolFault({ reason: 'ClaudeExited' }));
        assert.deepEqual(yield* Fiber.join(faulted), new ToolFault({ reason: 'ClaudeExited' }));
        const afterFault = yield* Stream.runHead(ctx.worker.status).pipe(
          Effect.map(Option.getOrUndefined),
        );
        assert.equal(afterFault?.activeInteraction, null);
        assert.equal(afterFault?.status, 'failed');
      }),
    ));

  it('turns a defect in worker.respondToPrompt into WorkerDefect and faults the session', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup({
          fake: {
            snapshot: { busy: true, activeInteraction: approval('req-1') },
            respondToPrompt: () => Effect.die(new Error('boom')),
          },
        });
        const faulted = yield* Effect.forkChild(ctx.worker.fault);
        const failure = yield* Effect.flip(
          ctx.worker.respondToPrompt('req-1', { kind: 'approval', optionId: 'allow' }),
        );
        assert.deepEqual(failure, new ToolFault({ reason: 'WorkerDefect' }));
        assert.deepEqual(yield* Fiber.join(faulted), new ToolFault({ reason: 'WorkerDefect' }));
        const afterFault = yield* Stream.runHead(ctx.worker.status).pipe(
          Effect.map(Option.getOrUndefined),
        );
        assert.equal(afterFault?.activeInteraction, null);
        assert.equal(afterFault?.status, 'failed');
      }),
    ));
});
