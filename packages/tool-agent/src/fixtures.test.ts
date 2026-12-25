/** Test-only builders and fakes (named `.test.ts` so builds leave it out; it has no tests). */
import { Cause, Effect, Queue, Ref, Stream } from 'effect';
import { LanguageModel } from 'effect/ai';

import { makeActionId, type Action } from '@yourtechbudstudio/fluidcast-core/actions';
import type { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import {
  ExecutionId,
  type Execution,
  type PendingResult,
  type SessionState,
} from '@yourtechbudstudio/fluidcast-harness/protocol';

import { forwardToolName } from './schema.ts';
import type { Worker, WorkerMessage, WorkerObservation, WorkerSnapshot } from './worker.ts';

type Draft<A> = A extends Action ? Omit<A, 'id'> : never;

/** Actions with fresh IDs. */
export const actions = (...drafts: ReadonlyArray<Draft<Action>>): ReadonlyArray<Action> =>
  drafts.map((draft) => ({ ...draft, id: makeActionId() }) as Action);

/** A session whose cursor rests on the last action (the new call). */
export const stateOf = (
  log: ReadonlyArray<Action>,
  extra: {
    readonly pendingResults?: ReadonlyArray<Draft<PendingResult>>;
    readonly executions?: ReadonlyArray<Pick<Execution, 'handles' | 'tool'>>;
    readonly speakers?: SessionState['speakers'];
    readonly cursor?: number;
  } = {},
): SessionState => ({
  actions: log,
  cursor: extra.cursor ?? log.length - 1,
  generation: 'idle',
  playback: null,
  executions: (extra.executions ?? []).map((execution, index) => ({
    executionId: ExecutionId.make(`exec_${index}`),
    handles: execution.handles,
    tool: execution.tool,
    blocking: false,
    startedAt: 0,
  })),
  pendingResults: (extra.pendingResults ?? []).map(
    (draft) => ({ ...draft, id: makeActionId() }) as PendingResult,
  ),
  pendingProgress: [],
  replay: null,
  start: null,
  started: null,
  paused: false,
  speakers: extra.speakers ?? [{ id: 'host', name: 'Host' }],
  speech: { mimeType: 'audio/ogg' },
});

export const speak = (text: string, speaker = 'host') =>
  ({ type: 'speak', speaker, text }) as const;
export const user = (text: string) => ({ type: 'user_message', text }) as const;
export const context = (label: string, text: string) => ({ type: 'context', label, text }) as const;
export const interrupted = (during: 'speech' | 'wait') =>
  ({ type: 'interrupted', during }) as const;
export const toolCall = (handle: string, tool: string, input: Record<string, unknown>) =>
  ({ type: 'tool_call', handle, tool, input }) as Draft<Action>;
export const forwardCall = (handle: string) => toolCall(handle, forwardToolName, {});
export const result = (handles: ReadonlyArray<string>, tool: string, value: unknown) =>
  ({ type: 'tool_result', handles, tool, result: value }) as Draft<Action>;
export const errored = (handles: ReadonlyArray<string>, tool: string, message: string) =>
  ({ type: 'tool_errored', handles, tool, message }) as Draft<Action>;

// A fake live, host-owned worker: emits an initial `WorkerSnapshot` on `observe`, followed by
// whatever live events the test pushes. Unsubscribing sets `detached` without ending the worker.

export interface FakeWorkerOptions {
  readonly snapshot?: Partial<Omit<WorkerSnapshot, '_tag'>>;
  /** Events queued immediately after the initial `Snapshot` (before `forwardAgentTool` returns). */
  readonly initialEvents?: ReadonlyArray<WorkerObservation>;
  /**
   * Whether `send` automatically emits a normalized `prompt` `Entry` on `observe` (default `true`,
   * matching the host contract).
   */
  readonly emitPromptOnSend?: boolean;
  /** Custom `send` handler (e.g. to simulate a `ToolFault`). */
  readonly send?: (message: WorkerMessage) => Effect.Effect<void, ToolFault>;
  /** Custom `observe` stream (e.g. to simulate a pre-snapshot failure or protocol error). */
  readonly observe?: Stream.Stream<WorkerObservation, ToolFault>;
  /** Default: no skills. */
  readonly skills?: Worker['skills'];
  /** Optional `respondToPrompt` handler (omit to simulate a non-interactive worker). */
  readonly respondToPrompt?: Worker['respondToPrompt'];
}

export const fakeWorker = (options: FakeWorkerOptions = {}) =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<WorkerObservation, ToolFault | Cause.Done>();
    const sent = yield* Ref.make<ReadonlyArray<WorkerMessage>>([]);
    const subscriptions = yield* Ref.make(0);
    const detached = yield* Ref.make(false);

    const initialSnapshot: WorkerSnapshot = {
      _tag: 'Snapshot',
      sessionId: options.snapshot?.sessionId ?? null,
      busy: options.snapshot?.busy ?? false,
      backgroundTasks: options.snapshot?.backgroundTasks ?? 0,
      history: options.snapshot?.history ?? [],
      ...(options.snapshot?.activeInteraction === undefined
        ? {}
        : { activeInteraction: options.snapshot.activeInteraction }),
      ...(options.snapshot?.waitingInteractions === undefined
        ? {}
        : { waitingInteractions: options.snapshot.waitingInteractions }),
    };

    const emit = (...events: ReadonlyArray<WorkerObservation>) =>
      Effect.asVoid(Queue.offerAll(queue, events));

    const defaultObserve: Stream.Stream<WorkerObservation, ToolFault> = Stream.unwrap(
      Effect.gen(function* () {
        yield* Ref.update(subscriptions, (count) => count + 1);
        yield* Effect.addFinalizer(() => Ref.set(detached, true));
        yield* Queue.offer(queue, initialSnapshot);
        if (options.initialEvents !== undefined && options.initialEvents.length > 0) {
          yield* Queue.offerAll(queue, options.initialEvents);
        }
        return Stream.fromQueue(queue);
      }),
    );

    const defaultSend: Worker['send'] = (message) =>
      Effect.gen(function* () {
        yield* Ref.update(sent, (all) => [...all, message]);
        if (options.emitPromptOnSend !== false) {
          const text =
            message.modifiers.length === 0
              ? message.prompt
              : `${message.modifiers.map((modifier) => `/${modifier.name}`).join(' ')} ${message.prompt}`;
          yield* emit({
            _tag: 'Entry',
            entry: {
              _tag: 'prompt',
              parentToolUseId: null,
              text,
              isMeta: false,
              id: message.id,
            },
          });
        }
      });

    const worker: Worker = {
      observe: options.observe ?? defaultObserve,
      send: options.send ?? defaultSend,
      skills: options.skills ?? Effect.succeed([]),
      ...(options.respondToPrompt === undefined
        ? {}
        : { respondToPrompt: options.respondToPrompt }),
    };

    return {
      worker,
      sent: Ref.get(sent),
      emit,
      fail: (fault: ToolFault) => Effect.asVoid(Queue.fail(queue, fault)),
      end: Effect.asVoid(Queue.end(queue)),
      subscriptions: Ref.get(subscriptions),
      detached: Ref.get(detached),
    };
  });

/** A progress model that always describes the same activity. */
export const fakeModel = LanguageModel.make({
  generateText: () => Effect.die('progress streams'),
  streamText: () =>
    Stream.make({ type: 'text-delta' as const, id: 't', delta: 'Working through the plan.' }),
});

/** Polls `effect` until `done` holds, dying after a second. */
export const eventually = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  done: (value: A) => boolean,
) => {
  const origin = new Error('condition not reached within a second');
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < 1000; attempt++) {
      const value = yield* effect;
      if (done(value)) return value;
      yield* Effect.sleep('1 millis');
    }
    return yield* Effect.die(origin);
  });
};
