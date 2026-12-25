/**
 * Shared live-worker runtime for the reference backend's Claude Code and Codex workers.
 *
 * Owns atomic snapshot + live event fan-out (`observe`) and lazy connection startup in the
 * worker's own scope, so detaching an `observe` subscriber never stops the underlying agent
 * process, while closing the worker's scope tears it down cleanly.
 */
import { type Cause, Effect, Queue, Semaphore, Stream, type Scope } from 'effect';

import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import type {
  Worker,
  WorkerEntry,
  WorkerEvent,
  WorkerMessage,
  WorkerObservation,
  WorkerSnapshot,
} from '@yourtechbudstudio/fluidcast-tool-agent';
import {
  InteractionError,
  type Modifier,
  type Skill,
  type SkillsUnavailable,
  type WorkerInteraction,
  type WorkerInteractionResponse,
} from '@yourtechbudstudio/fluidcast-tool-agent/schema';

import type { InternalMessage } from './shared.ts';

/** One live worker connection: its event stream and optional prompt responder. */
export interface LiveConnection {
  readonly events: Stream.Stream<WorkerEvent, ToolFault>;
  readonly respondToPrompt?: (
    requestId: string,
    response: WorkerInteractionResponse,
  ) => Effect.Effect<void, InteractionError | ToolFault>;
}

export interface LiveWorkerConfig {
  /** The initial native session ID, or `null` for a fresh worker. */
  readonly sessionId: string | null;
  /** Initial normalized history (empty for a fresh worker). */
  readonly history: ReadonlyArray<WorkerEntry>;
  /** Formats a prompt and its structured modifiers into agent-native message text. */
  readonly composeMessage: (prompt: string, modifiers: ReadonlyArray<Modifier>) => string;
  /** Runs one worker process over `input` for as long as the stream is consumed. */
  readonly connect: (input: Stream.Stream<InternalMessage>) => LiveConnection;
  /** Lists the skills this worker can be sent as modifiers. */
  readonly skills: Effect.Effect<ReadonlyArray<Skill>, SkillsUnavailable>;
}

type Subscriber = Queue.Queue<WorkerObservation, ToolFault | Cause.Done>;

interface LiveState {
  sessionId: string | null;
  busy: boolean;
  backgroundTasks: number;
  activeInteraction: WorkerInteraction | null;
  interactionQueue: Array<WorkerInteraction>;
  history: Array<WorkerEntry>;
  fault: ToolFault | undefined;
  connected: boolean;
  responder: LiveConnection['respondToPrompt'];
  readonly subscribers: Set<Subscriber>;
}

/**
 * Creates a live, host-owned `Worker` in the current scope.
 *
 * The connection starts lazily on the first `send()` inside the worker's scope (never in an
 * `observe` subscriber's scope). Every `observe` subscriber atomically receives a `WorkerSnapshot`
 * followed by every subsequent `WorkerEvent` with no gap.
 */
export const makeLiveWorker = (
  config: LiveWorkerConfig,
): Effect.Effect<Worker, never, Scope.Scope> =>
  Effect.gen(function* () {
    const workerScope = yield* Effect.scope;
    const lock = yield* Semaphore.make(1);
    const inbox = yield* Queue.unbounded<InternalMessage, Cause.Done>();
    const state: LiveState = {
      sessionId: config.sessionId,
      busy: false,
      backgroundTasks: 0,
      activeInteraction: null,
      interactionQueue: [],
      history: [...config.history],
      fault: undefined,
      connected: false,
      responder: undefined,
      subscribers: new Set(),
    };

    const broadcast = (event: WorkerEvent) =>
      Effect.forEach([...state.subscribers], (queue) => Queue.offer(queue, event), {
        discard: true,
      });

    const handleEvent = (event: WorkerEvent) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          if (state.fault !== undefined) return;
          switch (event._tag) {
            case 'SessionStarted':
              state.sessionId = event.sessionId;
              break;
            case 'BackgroundTasks':
              state.backgroundTasks = event.count;
              break;
            case 'Entry':
              state.busy = true;
              state.history = [...state.history, event.entry];
              break;
            case 'Consumed':
              break;
            case 'Settled':
              state.busy = false;
              break;
            case 'InteractionRequested': {
              const { interaction } = event;
              if (
                state.activeInteraction?.requestId === interaction.requestId ||
                state.interactionQueue.some((queued) => queued.requestId === interaction.requestId)
              ) {
                return;
              }
              if (state.activeInteraction === null) {
                state.activeInteraction = interaction;
                yield* broadcast(event);
              } else {
                state.interactionQueue = [...state.interactionQueue, interaction];
                yield* broadcast({
                  _tag: 'InteractionQueueChanged',
                  waiting: state.interactionQueue.length,
                });
              }
              return;
            }
            case 'InteractionResolved': {
              if (state.activeInteraction?.requestId === event.requestId) {
                const [next, ...rest] = state.interactionQueue;
                state.activeInteraction = next ?? null;
                state.interactionQueue = rest;
                yield* broadcast(event);
                if (next !== undefined) {
                  yield* broadcast({ _tag: 'InteractionRequested', interaction: next });
                  yield* broadcast({ _tag: 'InteractionQueueChanged', waiting: rest.length });
                }
                return;
              }
              const filtered = state.interactionQueue.filter(
                (queued) => queued.requestId !== event.requestId,
              );
              if (filtered.length !== state.interactionQueue.length) {
                state.interactionQueue = filtered;
                yield* broadcast({
                  _tag: 'InteractionQueueChanged',
                  waiting: filtered.length,
                });
              }
              return;
            }
            case 'InteractionQueueChanged':
              return;
          }
          yield* broadcast(event);
        }),
      );

    const handleFault = (fault: ToolFault) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          if (state.fault !== undefined) return;
          state.fault = fault;
          state.busy = false;
          state.backgroundTasks = 0;
          state.activeInteraction = null;
          state.interactionQueue = [];
          state.responder = undefined;
          const subscribers = [...state.subscribers];
          state.subscribers.clear();
          yield* Effect.forEach(subscribers, (queue) => Queue.fail(queue, fault), {
            discard: true,
          });
        }),
      );

    const ensureConnected = Effect.gen(function* () {
      if (state.connected) return;
      state.connected = true;
      const connection = config.connect(Stream.fromQueue(inbox));
      state.responder = connection.respondToPrompt;
      yield* connection.events.pipe(
        Stream.runForEach(handleEvent),
        // A live worker connection must not end on its own; teardown interrupts the fiber,
        // skipping both `andThen` and `catchDefect`.
        Effect.andThen(Effect.fail(new ToolFault({ reason: 'WorkerEnded' }))),
        Effect.catch(handleFault),
        Effect.catchDefect(() => handleFault(new ToolFault({ reason: 'WorkerDefect' }))),
        Effect.forkIn(workerScope),
      );
    });

    yield* Effect.addFinalizer(() =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          state.activeInteraction = null;
          state.interactionQueue = [];
          state.responder = undefined;
          yield* Queue.end(inbox);
          const subscribers = [...state.subscribers];
          state.subscribers.clear();
          yield* Effect.forEach(subscribers, (queue) => Queue.end(queue), { discard: true });
        }),
      ),
    );

    const observe: Stream.Stream<WorkerObservation, ToolFault> = Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<WorkerObservation, ToolFault | Cause.Done>();
        const initial = yield* lock.withPermits(1)(
          Effect.sync(() => {
            if (state.fault !== undefined) {
              return { _tag: 'Faulted' as const, fault: state.fault };
            }
            const snapshot: WorkerSnapshot = {
              _tag: 'Snapshot',
              sessionId: state.sessionId,
              busy: state.busy,
              backgroundTasks: state.backgroundTasks,
              history: [...state.history],
              activeInteraction: state.activeInteraction,
              waitingInteractions: state.interactionQueue.length,
            };
            state.subscribers.add(queue);
            return { _tag: 'Subscribed' as const, snapshot };
          }),
        );
        if (initial._tag === 'Faulted') return Stream.fail(initial.fault);
        yield* Effect.addFinalizer(() =>
          lock.withPermits(1)(
            Effect.sync(() => {
              state.subscribers.delete(queue);
            }).pipe(Effect.andThen(Queue.end(queue)), Effect.asVoid),
          ),
        );
        return Stream.concat(Stream.make(initial.snapshot), Stream.fromQueue(queue));
      }),
    );

    const send = (message: WorkerMessage): Effect.Effect<void, ToolFault> =>
      Effect.gen(function* () {
        const text = yield* Effect.try({
          try: () => config.composeMessage(message.prompt, message.modifiers),
          catch: () => new ToolFault({ reason: 'InvalidModifier' }),
        });
        yield* lock.withPermits(1)(
          Effect.gen(function* () {
            if (state.fault !== undefined) return yield* state.fault;
            yield* ensureConnected;
            const entry: WorkerEntry = {
              _tag: 'prompt',
              parentToolUseId: null,
              text,
              isMeta: false,
              id: message.id,
            };
            state.busy = true;
            state.history = [...state.history, entry];
            yield* broadcast({ _tag: 'Entry', entry });
            yield* Queue.offer(inbox, { id: message.id, text });
          }),
        );
      });

    const respondToPrompt = (
      requestId: string,
      response: WorkerInteractionResponse,
    ): Effect.Effect<void, InteractionError | ToolFault> =>
      Effect.gen(function* () {
        const responder = yield* lock.withPermits(1)(
          Effect.gen(function* () {
            if (state.fault !== undefined) {
              return yield* Effect.fail(new InteractionError({ reason: 'StaleRequest' }));
            }
            const active = state.activeInteraction;
            if (!state.connected || active === null || active.requestId !== requestId) {
              return yield* Effect.fail(new InteractionError({ reason: 'StaleRequest' }));
            }
            if (state.responder === undefined) {
              return yield* Effect.fail(new InteractionError({ reason: 'Unsupported' }));
            }
            if (response.kind !== active.kind) {
              return yield* Effect.fail(new InteractionError({ reason: 'InvalidResponse' }));
            }
            if (
              active.kind === 'approval' &&
              response.kind === 'approval' &&
              !active.options.some((option) => option.id === response.optionId)
            ) {
              return yield* Effect.fail(new InteractionError({ reason: 'InvalidResponse' }));
            }
            return state.responder;
          }),
        );
        yield* responder(requestId, response);
      });

    return {
      observe,
      send,
      skills: config.skills,
      respondToPrompt,
    };
  });
