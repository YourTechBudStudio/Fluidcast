import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Context, Effect, Layer, Queue, Ref, Schema, type Scope, Stream } from 'effect';
import { LanguageModel, type Prompt, type Response } from 'effect/ai';

import { checkTools } from '@yourtechbudstudio/fluidcast-core/generation';
import { SpeechSynthesizer } from '@yourtechbudstudio/fluidcast-core/speech';
import { layer, Session, type SessionState } from '@yourtechbudstudio/fluidcast-harness';
import {
  derivePhase,
  reduce as reduceEvent,
  type SubscriptionMessage,
} from '@yourtechbudstudio/fluidcast-harness/protocol';

import { eventually, fakeModel, fakeWorker, type FakeWorkerOptions } from './fixtures.test.ts';
import {
  ForwardInput,
  forwardAgentTool,
  forwardToolName,
  InteractionError,
  SkillsUnavailable,
  type ForwardAgentToolOptions,
  type WorkerApprovalInteraction,
  type WorkerInteractionResponse,
} from './index.ts';

/** A scripted interface model: each call takes the next reply the test queues, and records its prompt. */
const scriptedModel = Effect.gen(function* () {
  const replies = yield* Queue.unbounded<string>();
  const prompts = yield* Ref.make<ReadonlyArray<ReadonlyArray<{ role: string; text: string }>>>([]);
  const model = yield* LanguageModel.make({
    generateText: () => Effect.die('unused'),
    streamText: (options) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const reply = yield* Queue.take(replies);
          yield* Ref.update(prompts, (all) => [...all, options.prompt.content.map(flatten)]);
          return Stream.make<Response.StreamPartEncoded>({
            type: 'text-delta',
            id: 't',
            delta: reply,
          });
        }),
      ),
  });
  return {
    model,
    reply: (elements: ReadonlyArray<object>) => Queue.offer(replies, JSON.stringify(elements)),
    prompts: Ref.get(prompts),
  };
});

const flatten = (message: Prompt.Message) => ({
  role: message.role,
  text:
    typeof message.content === 'string'
      ? message.content
      : message.content.map((part) => ('text' in part ? part.text : '')).join(''),
});

const silence = SpeechSynthesizer.of({ synthesize: () => Stream.empty });

/**
 * A real Harness session with the Forward tool over a fake host-owned worker. The worker session is
 * acquired first, in the same scope, so it outlives the Harness session.
 */
const setup = (
  options: {
    readonly play?: boolean;
    readonly hook?: ForwardAgentToolOptions['hook'];
    readonly continuePrompt?: string;
    readonly continueLabel?: string;
    readonly fake?: FakeWorkerOptions;
  } = {},
) =>
  Effect.gen(function* () {
    const fake = yield* fakeWorker(options.fake);
    const progressModel = yield* fakeModel;
    const forward = yield* forwardAgentTool({
      worker: fake.worker,
      ...(options.hook === undefined ? {} : { hook: options.hook }),
      ...(options.continuePrompt === undefined ? {} : { continuePrompt: options.continuePrompt }),
      ...(options.continueLabel === undefined ? {} : { continueLabel: options.continueLabel }),
    }).pipe(Effect.provideService(LanguageModel.LanguageModel, progressModel));
    const interfaceModel = yield* scriptedModel;
    const context = yield* Layer.build(
      layer({
        instructions: 'Be brief.',
        speakers: [{ id: 'host', name: 'Host', personality: 'Warm.', voice: { name: 'alloy' } }],
        speechFormat: 'opus',
        tools: [forward.tool],
      }).pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(LanguageModel.LanguageModel, interfaceModel.model),
            Layer.succeed(SpeechSynthesizer, silence),
          ),
        ),
      ),
    );
    const session = Context.get(context, Session);
    const messages = yield* Ref.make<ReadonlyArray<SubscriptionMessage>>([]);
    // Plays every line at once (the client's part), unless the test holds playback.
    yield* Effect.forkScoped(
      Stream.runForEach(session.subscribe(), (message) =>
        Ref.update(messages, (all) => [...all, message]).pipe(
          Effect.andThen(
            message._tag === 'PlaybackRequested' && options.play !== false
              ? Effect.forkScoped(
                  Effect.ignore(
                    session.command({ _tag: 'PlaybackFinished', playbackId: message.playbackId }),
                  ),
                )
              : Effect.void,
          ),
        ),
      ),
    );
    yield* eventually(Ref.get(messages), (all) => all.length > 0);
    const state = Ref.get(messages).pipe(
      Effect.map((all) => {
        const [first, ...rest] = all;
        assert.equal(first?._tag, 'Snapshot');
        let folded: SessionState = first.state;
        for (const message of rest) {
          if (message._tag === 'Snapshot' || message._tag === 'Superseded') break;
          folded = reduceEvent(folded, message);
        }
        return folded;
      }),
    );
    const waitFor = (done: (current: SessionState) => boolean) => eventually(state, done);
    return {
      session,
      fake,
      worker: forward.worker,
      interface: interfaceModel,
      state,
      waitFor,
      messages: Ref.get(messages),
    };
  });

const forward = { type: forwardToolName };
const say = (text: string) => ({ type: 'speak', speaker: 'host', text });

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(effect));

describe('forwardAgentTool in a Harness session', () => {
  it("fresh worker: opens idle, starts the worker on a forward with the listener's own words, before the line after it plays", () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup({ play: false });
        assert.equal(derivePhase(yield* ctx.state), 'idle');
        yield* ctx.interface.reply([forward, say('Let me think about that.')]);
        yield* ctx.session.command({
          _tag: 'SendMessage',
          text: 'Why are the invoice totals off by a few cents?',
        });
        yield* ctx.waitFor((current) => current.executions.length === 1);
        const [message] = yield* eventually(ctx.fake.sent, (all) => all.length === 1);
        // "Let me think about that." is still waiting to play.
        assert.equal(derivePhase(yield* ctx.state), 'speaking');
        assert.ok(
          message!.prompt.includes(
            '<conversation_so_far>\n**User:** Why are the invoice totals off by a few cents?\n</conversation_so_far>',
          ),
          message!.prompt,
        );
        // The output format declares it with no fields.
        const prompts = yield* eventually(ctx.interface.prompts, (all) => all.length === 1);
        assert.match(
          prompts[0]![0]!.text,
          /\*\/\ntype ForwardAgent = \{\n {2}type: "forward_agent";\n\};/,
        );
      }),
    ));

  it('idle worker with last answer: opens ready with answered forward_agent call and walks through on Start', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup({
          fake: {
            snapshot: {
              sessionId: 'sess-idle',
              busy: false,
              history: [
                {
                  _tag: 'prompt',
                  parentToolUseId: null,
                  text: 'Explain retries.',
                  isMeta: false,
                },
                { _tag: 'text', parentToolUseId: null, text: 'First paragraph.' },
                { _tag: 'text', parentToolUseId: null, text: 'Second paragraph.' },
              ],
            },
          },
        });
        assert.equal(derivePhase(yield* ctx.state), 'ready');
        yield* ctx.interface.reply([say('Here is what I found.')]);
        yield* ctx.session.command({ _tag: 'Start' });
        const prompts = yield* eventually(ctx.interface.prompts, (all) => all.length === 1);
        const lastUser = prompts[0]!.findLast((message) => message.role === 'user')?.text ?? '';
        assert.ok(
          lastUser.includes(
            '<tool_result call="call_1" tool="forward_agent">First paragraph.\n\nSecond paragraph.</tool_result>',
          ),
          lastUser,
        );
        // Starting on an idle continuation sends nothing to the worker.
        assert.equal((yield* ctx.fake.sent).length, 0);

        // A follow-up forward excludes the synthetic continue prompt while keeping first-message framing.
        yield* ctx.waitFor((current) => derivePhase(current) === 'idle');
        yield* ctx.interface.reply([forward]);
        yield* ctx.session.command({ _tag: 'SendMessage', text: 'Tell me more about part two.' });
        const [followUp] = yield* eventually(ctx.fake.sent, (all) => all.length === 1);
        assert.ok(
          followUp!.prompt.startsWith('The user is talking with you through a voice conversation.'),
          followUp!.prompt,
        );
        assert.ok(followUp!.prompt.includes('**Voice:** Here is what I found.'), followUp!.prompt);
        assert.ok(
          followUp!.prompt.includes('**User:** Tell me more about part two.'),
          followUp!.prompt,
        );
        assert.ok(
          !followUp!.prompt.includes('Walk me through your last answer.'),
          followUp!.prompt,
        );
      }),
    ));

  it('busy worker mid-turn: opens directly in working with call_1 active, supports steering, and delivers combined result', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup({
          fake: {
            snapshot: {
              sessionId: 'sess-mid',
              busy: true,
              history: [
                {
                  _tag: 'prompt',
                  parentToolUseId: null,
                  text: 'Refactor the parser.',
                  isMeta: false,
                },
                { _tag: 'text', parentToolUseId: null, text: 'Reading parser files.' },
              ],
            },
          },
        });
        const initial = yield* ctx.waitFor((current) => current.executions.length === 1);
        assert.equal(derivePhase(initial), 'working');
        assert.deepEqual(initial.executions[0]!.handles, ['call_1']);

        // Listener interrupts and steers while the pre-existing turn is running.
        yield* ctx.session.command({ _tag: 'Interrupt' });
        yield* ctx.interface.reply([forward, say('Got it, steering now.')]);
        yield* ctx.session.command({ _tag: 'SendMessage', text: 'Keep the public API intact.' });
        const joined = yield* ctx.waitFor((current) => current.executions[0]?.handles.length === 2);
        assert.deepEqual(joined.executions[0]!.handles, ['call_1', 'call_2']);

        const [steered] = yield* eventually(ctx.fake.sent, (all) => all.length === 1);
        assert.ok(
          steered!.prompt.startsWith('The user is talking with you through a voice conversation.'),
          steered!.prompt,
        );
        assert.ok(steered!.prompt.includes('Keep the public API intact.'), steered!.prompt);
        assert.ok(!steered!.prompt.includes('Walk me through your last answer.'), steered!.prompt);

        yield* ctx.waitFor((current) => current.generation === 'idle');
        yield* ctx.interface.reply([say('All done.')]);
        yield* ctx.fake.emit(
          { _tag: 'Consumed', ids: [steered!.id] },
          {
            _tag: 'Entry',
            entry: { _tag: 'text', parentToolUseId: null, text: 'Parser refactored.' },
          },
          { _tag: 'Entry', entry: { _tag: 'turnEnd', parentToolUseId: null, outcome: 'success' } },
          { _tag: 'Settled' },
        );

        const done = yield* ctx.waitFor((current) =>
          current.actions.some((action) => action.type === 'tool_result'),
        );
        const resultAction = done.actions.find((action) => action.type === 'tool_result');
        assert.deepEqual(resultAction?.type === 'tool_result' && resultAction.handles, [
          'call_1',
          'call_2',
        ]);
        const prompts = yield* eventually(ctx.interface.prompts, (all) => all.length === 2);
        const last = prompts[1]!.findLast((message) => message.role === 'user')?.text ?? '';
        assert.ok(
          last.includes(
            '<tool_result calls="call_1 call_2" tool="forward_agent">Reading parser files.\n\nParser refactored.</tool_result>',
          ),
          last,
        );
      }),
    ));

  it('folds a steering forward into the running work and answers both calls with one result', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup();

        yield* ctx.interface.reply([forward, say('Let me look.')]);
        yield* ctx.session.command({ _tag: 'SendMessage', text: 'Help me design retries.' });
        yield* ctx.waitFor((current) => current.executions.length === 1);
        const [first] = yield* eventually(ctx.fake.sent, (all) => all.length === 1);

        // The listener interrupts while it works (the line has played); the model forwards again,
        // with a stray field.
        yield* ctx.waitFor((current) => derivePhase(current) === 'working');
        yield* ctx.session.command({ _tag: 'Interrupt' });
        yield* ctx.interface.reply([{ ...forward, task: 'stray' }, say('One moment.')]);
        yield* ctx.session.command({ _tag: 'SendMessage', text: 'Actually, the backend owns it.' });
        const joined = yield* ctx.waitFor((current) => current.executions[0]?.handles.length === 2);
        assert.equal(joined.executions.length, 1);
        assert.deepEqual(joined.executions[0]!.handles, ['call_1', 'call_2']);
        const [, second] = yield* eventually(ctx.fake.sent, (all) => all.length === 2);
        assert.ok(
          second!.prompt.startsWith(
            'Here is the voice conversation since the last message you received from it.',
          ),
        );
        assert.ok(
          second!.prompt.includes(
            '**Voice:** Let me look.\n\n*(The user interrupted to say something.)*\n\n**User:** Actually, the backend owns it.',
          ),
          second!.prompt,
        );

        // The worker takes both messages in and settles: one result for both calls.
        yield* ctx.waitFor((current) => current.generation === 'idle');
        yield* ctx.interface.reply([]);
        yield* ctx.fake.emit(
          { _tag: 'Consumed', ids: [first!.id, second!.id] },
          {
            _tag: 'Entry',
            entry: {
              _tag: 'text',
              parentToolUseId: null,
              text: 'Backend retries.\n\n**Questions for you**\n1. Keep the client timer?',
            },
          },
          { _tag: 'Entry', entry: { _tag: 'turnEnd', parentToolUseId: null, outcome: 'success' } },
          { _tag: 'Settled' },
        );
        const done = yield* ctx.waitFor((current) =>
          current.actions.some((action) => action.type === 'tool_result'),
        );
        const results = done.actions.filter((action) => action.type === 'tool_result');
        assert.deepEqual(
          results.map((action) => action.type === 'tool_result' && action.handles),
          [['call_1', 'call_2']],
        );
        const prompts = yield* eventually(ctx.interface.prompts, (all) => all.length === 3);
        const messages = prompts[2]!;
        const last = messages.findLast((message) => message.role === 'user')?.text ?? '';
        assert.ok(
          last.includes(
            '<tool_result calls="call_1 call_2" tool="forward_agent">Backend retries.\n\n**Questions for you**\n1. Keep the client timer?</tool_result>',
          ),
          last,
        );
        // Earlier forwards read back without the stray field.
        assert.ok(
          messages.some(
            (message) =>
              message.role === 'assistant' &&
              message.text.startsWith('[{"type":"forward_agent","call":"call_2"},'),
          ),
        );
        // The worker is idle again, so its context is cleared.
        assert.ok(!last.includes('<context tool="forward_agent">'), last);
        assert.ok(
          prompts[1]!
            .findLast((message) => message.role === 'user')
            ?.text.endsWith('<context tool="forward_agent">The agent is working.</context>'),
        );
      }),
    ));

  it('passes a typed /name through the default hook as structured modifiers with the skill text', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup();
        yield* ctx.interface.reply([forward]);
        yield* ctx.session.command({ _tag: 'SendMessage', text: '/designing-ui three mockups' });
        const [message] = yield* eventually(ctx.fake.sent, (all) => all.length === 1);
        assert.deepEqual(message!.modifiers, [{ name: 'designing-ui' }]);
        assert.ok(
          message!.prompt.startsWith('three mockups\n\nRules:\n- The user hears'),
          message!.prompt,
        );
      }),
    ));

  it("sends no modifiers when a custom hook drops them, and the hook's text as is", () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup({
          hook: (handoff) => ({ prompt: `dropped ${handoff.modifiers.length}` }),
        });
        yield* ctx.interface.reply([forward]);
        yield* ctx.session.command({ _tag: 'SendMessage', text: '/designing-ui three mockups' });
        const [message] = yield* eventually(ctx.fake.sent, (all) => all.length === 1);
        assert.deepEqual(message!.modifiers, []);
        assert.equal(message!.prompt, 'dropped 1');
      }),
    ));

  it('halts the conversation when the hook throws (a hook defect)', () =>
    run(
      Effect.gen(function* () {
        const ctx = yield* setup({
          hook: () => {
            throw new Error('seven modifiers');
          },
        });
        yield* ctx.interface.reply([forward]);
        yield* ctx.session.command({ _tag: 'SendMessage', text: 'Hi' });
        const halted = yield* ctx.waitFor((current) => derivePhase(current) === 'halted');
        const faulted = halted.actions.find((action) => action.type === 'tool_faulted');
        assert.equal(faulted?.type === 'tool_faulted' && faulted.tool, 'forward_agent');
        assert.deepEqual(yield* ctx.fake.sent, []);
      }),
    ));
});

describe('forwardAgentTool', () => {
  it('has an empty input: the model writes `{"type":"forward_agent"}`', () =>
    run(
      Effect.gen(function* () {
        const fake = yield* fakeWorker();
        const { tool } = yield* forwardAgentTool({ worker: fake.worker }).pipe(
          Effect.provideService(LanguageModel.LanguageModel, yield* fakeModel),
        );
        checkTools([tool]);
        assert.equal(tool.name, 'forward_agent');
        assert.equal(tool.input, ForwardInput);
        assert.deepEqual(Schema.decodeUnknownSync(ForwardInput)({}), {});
        assert.deepEqual(tool.renderCall?.({ task: 'stray' }), {});
        assert.deepEqual(tool.policy, {
          blocking: false,
          response: 'all',
          replay: false,
          startsEpisode: true,
        });
        assert.ok(
          tool.guidelines[0]?.startsWith(
            '`forward_agent` (just `{"type":"forward_agent"}`, no fields)',
          ),
        );
        assert.ok(tool.guidelines.every((guideline) => guideline.includes('`forward_agent`')));
      }),
    ));
});

describe('WorkerHandle.skills', () => {
  const listed = [{ name: 'designing-ui', description: 'Mockups.' }];

  it('lists the worker skills once, on the first read, and keeps them', () =>
    run(
      Effect.gen(function* () {
        const calls = yield* Ref.make(0);
        const fake = yield* fakeWorker({
          skills: Ref.update(calls, (count) => count + 1).pipe(Effect.as(listed)),
        });
        const { worker } = yield* forwardAgentTool({ worker: fake.worker }).pipe(
          Effect.provideService(LanguageModel.LanguageModel, yield* fakeModel),
        );
        assert.equal(yield* Ref.get(calls), 0);
        assert.deepEqual(yield* worker.skills, listed);
        assert.deepEqual(yield* worker.skills, listed);
        assert.equal(yield* Ref.get(calls), 1);
      }),
    ));

  it('keeps a failure for the session', () =>
    run(
      Effect.gen(function* () {
        const calls = yield* Ref.make(0);
        const fake = yield* fakeWorker({
          skills: Ref.update(calls, (count) => count + 1).pipe(
            Effect.andThen(Effect.fail(new SkillsUnavailable({ reason: 'Failed' }))),
          ),
        });
        const { worker } = yield* forwardAgentTool({ worker: fake.worker }).pipe(
          Effect.provideService(LanguageModel.LanguageModel, yield* fakeModel),
        );
        assert.deepEqual(
          yield* Effect.flip(worker.skills),
          new SkillsUnavailable({ reason: 'Failed' }),
        );
        assert.deepEqual(
          yield* Effect.flip(worker.skills),
          new SkillsUnavailable({ reason: 'Failed' }),
        );
        assert.equal(yield* Ref.get(calls), 1);
      }),
    ));
});

describe('WorkerHandle.respondToPrompt', () => {
  const approval: WorkerApprovalInteraction = {
    kind: 'approval',
    requestId: 'req-1',
    toolName: 'Bash',
    title: 'Run tests',
    command: 'pnpm test',
    cwd: null,
    detail: null,
    options: [
      { id: 'allow', label: 'Allow once', kind: 'allow_once', shortcutDigit: 1 },
      { id: 'deny', label: 'Deny', kind: 'deny', shortcutDigit: 2 },
    ],
    requestedAt: 1,
  };

  it('forwards valid prompt responses through the handle and fails with Unsupported when absent', () =>
    run(
      Effect.gen(function* () {
        const unsupportedFake = yield* fakeWorker({
          snapshot: { busy: true, activeInteraction: approval },
        });
        const unsupported = yield* forwardAgentTool({ worker: unsupportedFake.worker }).pipe(
          Effect.provideService(LanguageModel.LanguageModel, yield* fakeModel),
        );
        assert.deepEqual(
          yield* Effect.flip(
            unsupported.worker.respondToPrompt('req-1', { kind: 'approval', optionId: 'allow' }),
          ),
          new InteractionError({ reason: 'Unsupported' }),
        );

        const received = yield* Ref.make<
          ReadonlyArray<{
            readonly requestId: string;
            readonly response: WorkerInteractionResponse;
          }>
        >([]);
        const interactiveFake = yield* fakeWorker({
          snapshot: { busy: true, activeInteraction: approval },
          respondToPrompt: (requestId, response) =>
            Ref.update(received, (all) => [...all, { requestId, response }]),
        });
        const interactive = yield* forwardAgentTool({ worker: interactiveFake.worker }).pipe(
          Effect.provideService(LanguageModel.LanguageModel, yield* fakeModel),
        );
        yield* interactive.worker.respondToPrompt('req-1', { kind: 'approval', optionId: 'allow' });
        assert.deepEqual(yield* Ref.get(received), [
          { requestId: 'req-1', response: { kind: 'approval', optionId: 'allow' } },
        ]);
      }),
    ));
});
