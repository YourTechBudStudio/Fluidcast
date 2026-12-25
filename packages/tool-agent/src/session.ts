/**
 * The worker session: the one worker's state, busy periods (one Harness execution each), its
 * observer and sender fibers, faults, and the Worker streams.
 *
 * All state, including the worker's transcript, is one `SubscriptionRef`. Every decision is one
 * atomic `modify` that records its transcript entries and returns the effects it implies (complete
 * a `Deferred`, report a fault), which run right after it. That linearises `assign` (under the
 * Harness lock), observer events, context sampling, progress snapshots and the Worker streams
 * without a second lock, and the transcript's order is the order of the decisions.
 */
import {
  Deferred,
  Effect,
  Option,
  Queue,
  Stream,
  SubscriptionRef,
  type Schedule,
  type Scope,
} from 'effect';
import type { LanguageModel } from 'effect/ai';

import { uuidv7 } from '@yourtechbudstudio/fluidcast-core/actions';
import {
  ToolError,
  ToolFault,
  type CallAssignment,
  type InvocationContext,
  type ToolInitialStart,
} from '@yourtechbudstudio/fluidcast-harness';
import { ExecutionId } from '@yourtechbudstudio/fluidcast-harness/protocol';

import { conversationSince, makeHandoff, type Handoff, type HandoffPrompt } from './handoff.ts';
import { progressLoop } from './progress.ts';
import {
  forwardErrorMessage,
  InteractionError,
  type ForwardInput,
  type ForwardResult,
  type Skill,
  type SkillsUnavailable,
  type TranscriptEntry,
  type TranscriptMessage,
  type WorkerInteraction,
  type WorkerInteractionResponse,
  type WorkerStatus,
  type WorkerSummary,
} from './schema.ts';
import {
  turnTexts,
  visibleHistory,
  type Worker,
  type WorkerEvent,
  type WorkerMessage,
  type WorkerSnapshot,
} from './worker.ts';

type Outcome = Deferred.Deferred<ForwardResult, ToolError | ToolFault>;
type TurnEndEntry = Extract<TranscriptEntry, { readonly _tag: 'turnEnd' }>;

/** One busy period: the life of one Forward execution. */
interface Period {
  readonly executionId: ExecutionId;
  /** Message IDs sent in this period, and those a turn has taken in. */
  readonly sent: ReadonlySet<string>;
  readonly consumed: ReadonlySet<string>;
  /** Top-level text entries, in order. */
  readonly texts: ReadonlyArray<string>;
  /** The latest top-level `turnEnd` entry. */
  readonly lastTurnEnd: TurnEndEntry | undefined;
  readonly outcome: Outcome;
}

/** What `run` finds for a new execution: a period to await, or a refusal decided in `assign`. */
type Opening =
  | {
      readonly _tag: 'Period';
      readonly outcome: Outcome;
      /** The period's first transcript index: its hand-off prompt (or the in-progress turn's prompt). */
      readonly transcriptStart: number;
    }
  | { readonly _tag: 'Refused'; readonly failure: ToolFault };

interface WorkerState {
  /**
   * The agent's session ID: the snapshot's ID from the start, or `null` until `SessionStarted`
   * reports it.
   */
  readonly sessionId: string | null;
  /** The last forward call whose message was sent, or `'call_1'` when the session opened with an initial start. */
  readonly lastHandle: string | undefined;
  /** Whether Fluidcast has sent at least one message to the worker in this session. */
  readonly hasSentMessage: boolean;
  /** Every message ID sent by Fluidcast in this session, for tagging live `prompt` entries. */
  readonly sentIds: ReadonlySet<string>;
  /** From snapshot/events: busy or any entry makes it `running`; `Settled` makes it `settled`. */
  readonly activity: 'running' | 'settled';
  /** The live background-task count, as the worker last reported it; `0` after a fault. */
  readonly backgroundTasks: number;
  /** The interaction currently awaiting listener response, or `null` if none. */
  readonly activeInteraction: WorkerInteraction | null;
  /** Session-queued interactions emitted while `activeInteraction` is occupied, in FIFO order. */
  readonly interactionQueue: ReadonlyArray<WorkerInteraction>;
  /** Host-reported interactions queued behind `activeInteraction` on the worker side. */
  readonly hostWaitingInteractions: number;
  /** The last busy period ended in an error, or it faulted. */
  readonly failed: boolean;
  readonly fault: ToolFault | undefined;
  readonly period: Period | undefined;
  /**
   * Top-level text written with no period open (an automatic turn between forwards), in order. The
   * next period's result starts with it, so the voice reads it exactly once.
   */
  readonly undelivered: ReadonlyArray<string>;
  /** Append-only: each change replaces the array. */
  readonly transcript: ReadonlyArray<TranscriptEntry>;
  /** New executions waiting for `run`. */
  readonly openings: ReadonlyMap<ExecutionId, Opening>;
}

export interface WorkerSessionOptions {
  readonly worker: Worker;
  readonly continuePrompt: string;
  readonly continueLabel: string;
  readonly hook: (handoff: Handoff) => HandoffPrompt;
  readonly schedule: Schedule.Schedule<unknown>;
  /** The progress writer's system prompt. */
  readonly progressPrompt: string;
  readonly model: LanguageModel.LanguageModel;
}

export const statusOf = (worker: WorkerState): WorkerStatus =>
  worker.period !== undefined || worker.activity === 'running'
    ? 'working'
    : worker.failed
      ? 'failed'
      : 'idle';

const summaryOf = (worker: WorkerState): WorkerSummary => ({
  _tag: 'WorkerSummary',
  status: statusOf(worker),
  sessionId: worker.sessionId,
  backgroundTasks: worker.backgroundTasks,
  activeInteraction: worker.activeInteraction,
  waitingInteractions: worker.interactionQueue.length + worker.hostWaitingInteractions,
});

/** The per-iteration context: the worker's state, or nothing while it is idle. */
export const renderContext = (status: WorkerStatus): string | undefined => {
  switch (status) {
    case 'idle':
      return undefined;
    case 'working':
      return 'The agent is working.';
    case 'failed':
      return "The agent's last turn stopped with an error.";
  }
};

const withOpening = (
  state: WorkerState,
  executionId: ExecutionId,
  opening: Opening,
): WorkerState => ({
  ...state,
  openings: new Map(state.openings).set(executionId, opening),
});

/** The worker session's parts: the Forward tool's execution half, and the Worker view. */
export interface WorkerSession {
  readonly initialStart: ToolInitialStart<ForwardInput, ForwardResult> | undefined;
  readonly assign: (input: ForwardInput, call: CallAssignment) => Effect.Effect<ExecutionId>;
  readonly run: (
    input: ForwardInput,
    context: InvocationContext<unknown>,
  ) => Effect.Effect<ForwardResult, ToolError | ToolFault>;
  readonly context: Effect.Effect<string | undefined>;
  readonly faults: Stream.Stream<ToolFault>;
  readonly status: Stream.Stream<WorkerSummary>;
  readonly transcript: Stream.Stream<TranscriptMessage>;
  /** The worker's connection fault, once recorded; never completes otherwise. */
  readonly fault: Effect.Effect<ToolFault>;
  /** The session ID in the worker's state now; final once the session's scope has closed. */
  readonly sessionId: Effect.Effect<string | null>;
  /** The worker's skills, listed on the first read and kept for the session. */
  readonly skills: Effect.Effect<ReadonlyArray<Skill>, SkillsUnavailable>;
  /** Answers or dismisses the worker's currently active interaction prompt. */
  readonly respondToPrompt: (
    requestId: string,
    response: WorkerInteractionResponse,
  ) => Effect.Effect<void, InteractionError | ToolFault>;
}

const initialFromSnapshot = (
  snapshot: WorkerSnapshot,
  options: Pick<WorkerSessionOptions, 'continuePrompt' | 'continueLabel'>,
) =>
  Effect.gen(function* () {
    const initialTexts = turnTexts(snapshot.history);
    const transcript = visibleHistory(snapshot.history);

    if (snapshot.busy) {
      const executionId = ExecutionId.make(uuidv7());
      const outcome = yield* Deferred.make<ForwardResult, ToolError | ToolFault>();
      const lastPromptInHistory = snapshot.history.findLastIndex(
        (entry) => entry._tag === 'prompt' && entry.parentToolUseId === null && !entry.isMeta,
      );
      const lastTurnEnd = snapshot.history
        .slice(lastPromptInHistory + 1)
        .findLast(
          (entry): entry is TurnEndEntry =>
            entry._tag === 'turnEnd' && entry.parentToolUseId === null,
        );
      const lastPromptInTranscript = transcript.findLastIndex(
        (entry) => entry._tag === 'prompt' && entry.parentToolUseId === null,
      );
      const transcriptStart = lastPromptInTranscript === -1 ? 0 : lastPromptInTranscript;
      const period: Period = {
        executionId,
        sent: new Set(),
        consumed: new Set(),
        texts: initialTexts,
        lastTurnEnd,
        outcome,
      };
      const initialState: WorkerState = {
        sessionId: snapshot.sessionId,
        lastHandle: 'call_1',
        hasSentMessage: false,
        sentIds: new Set(),
        activity: 'running',
        backgroundTasks: snapshot.backgroundTasks,
        activeInteraction: snapshot.activeInteraction ?? null,
        interactionQueue: [],
        hostWaitingInteractions: snapshot.waitingInteractions ?? 0,
        failed: false,
        fault: undefined,
        period,
        undelivered: [],
        transcript,
        openings: new Map([[executionId, { _tag: 'Period', outcome, transcriptStart }]]),
      };
      const initialStart: ToolInitialStart<ForwardInput, ForwardResult> = {
        mode: 'active',
        message: options.continuePrompt,
        call: {
          label: options.continueLabel,
          input: {},
          executionId,
        },
      };
      return { initialState, initialStart };
    }

    const initialStart: ToolInitialStart<ForwardInput, ForwardResult> | undefined =
      initialTexts.length > 0
        ? {
            mode: 'ready',
            message: options.continuePrompt,
            call: {
              label: options.continueLabel,
              input: {},
              result: { messages: initialTexts },
            },
          }
        : undefined;
    const initialState: WorkerState = {
      sessionId: snapshot.sessionId,
      lastHandle: initialStart === undefined ? undefined : 'call_1',
      hasSentMessage: false,
      sentIds: new Set(),
      activity: 'settled',
      backgroundTasks: snapshot.backgroundTasks,
      activeInteraction: snapshot.activeInteraction ?? null,
      interactionQueue: [],
      hostWaitingInteractions: snapshot.waitingInteractions ?? 0,
      failed: false,
      fault: undefined,
      period: undefined,
      undelivered: [],
      transcript,
      openings: new Map(),
    };
    return { initialState, initialStart };
  });

/**
 * Attaches to the live host-owned worker in the current scope: subscribes once to `worker.observe`,
 * awaits its initial `WorkerSnapshot`, derives any automatic `initialStart`, and consumes the live
 * event tail until the scope closes (detaching cleanly without stopping the worker).
 */
export const makeWorkerSession = (
  options: WorkerSessionOptions,
): Effect.Effect<WorkerSession, ToolFault, Scope.Scope> =>
  Effect.gen(function* () {
    const { worker } = options;
    const faultQueue = yield* Queue.unbounded<ToolFault>();
    const outbox = yield* Queue.unbounded<WorkerMessage>();
    // An interrupted read is not kept, so the next read lists again; a success or failure is.
    const skills = yield* Effect.cached(worker.skills);

    /** A worker failure: fails the open period's `run`, else goes to `faults`. Strictly once. */
    const onFault = (stateRef: SubscriptionRef.SubscriptionRef<WorkerState>, fault: ToolFault) =>
      Effect.flatten(
        SubscriptionRef.modify(stateRef, (current): readonly [Effect.Effect<void>, WorkerState] => {
          if (current.fault !== undefined) return [Effect.void, current];
          const report =
            current.period === undefined
              ? Queue.offer(faultQueue, fault)
              : Deferred.fail(current.period.outcome, fault);
          return [
            Effect.asVoid(report).pipe(
              Effect.andThen(
                Effect.logWarning('worker faulted').pipe(
                  Effect.annotateLogs({ reason: fault.reason }),
                ),
              ),
            ),
            {
              ...current,
              activity: 'settled',
              backgroundTasks: 0,
              activeInteraction: null,
              interactionQueue: [],
              hostWaitingInteractions: 0,
              failed: true,
              fault,
              period: undefined,
            },
          ];
        }),
      );

    interface Initialized {
      readonly state: SubscriptionRef.SubscriptionRef<WorkerState>;
      readonly initialStart: ToolInitialStart<ForwardInput, ForwardResult> | undefined;
    }

    const ready = yield* Deferred.make<Initialized, ToolFault>();
    let initialized: Initialized | undefined;

    const failObserver = (fault: ToolFault) =>
      initialized === undefined
        ? Effect.asVoid(Deferred.fail(ready, fault))
        : onFault(initialized.state, fault);

    // Single scoped observer fiber: initializes `SubscriptionRef` synchronously on the first
    // `Snapshot` before pulling item 2, so no event between snapshot and tail can be lost.
    // Interruption (the session's scope closing) runs no handler: `catch` and `catchDefect` do not
    // catch it, so detaching never records a fault.
    yield* Effect.forkScoped(
      worker.observe.pipe(
        Stream.runForEach((observation) => {
          if (initialized === undefined) {
            if (observation._tag !== 'Snapshot') {
              return Effect.fail(new ToolFault({ reason: 'WorkerProtocolError' }));
            }
            return Effect.gen(function* () {
              const { initialState, initialStart } = yield* initialFromSnapshot(
                observation,
                options,
              );
              const stateRef = yield* SubscriptionRef.make(initialState);
              initialized = { state: stateRef, initialStart };
              yield* Deferred.succeed(ready, initialized);
            });
          }
          if (observation._tag === 'Snapshot') {
            return Effect.fail(new ToolFault({ reason: 'WorkerProtocolError' }));
          }
          const stateRef = initialized.state;
          return Effect.flatten(
            SubscriptionRef.modify(stateRef, (current) => applyEvent(current, observation)),
          );
        }),
        // An attached observe stream must not end on its own.
        Effect.andThen(Effect.fail(new ToolFault({ reason: 'WorkerEnded' }))),
        Effect.catch(failObserver),
        Effect.catchDefect(() => failObserver(new ToolFault({ reason: 'WorkerDefect' }))),
      ),
    );

    const { state, initialStart } = yield* Deferred.await(ready);

    // Scoped sender fiber: drains `outbox` sequentially so `assign` never blocks under the Harness
    // lock, and routes any `worker.send` failure through `onFault`.
    yield* Effect.forkScoped(
      Stream.fromQueue(outbox).pipe(
        Stream.runForEach((message) =>
          Effect.gen(function* () {
            const current = yield* SubscriptionRef.get(state);
            if (current.fault !== undefined) return;
            yield* worker.send(message);
          }),
        ),
        Effect.catch((fault) => onFault(state, fault)),
        Effect.catchDefect(() => onFault(state, new ToolFault({ reason: 'WorkerDefect' }))),
      ),
    );

    /** Applies one decision atomically; the caller runs the effects it planned. */
    const decide = <A>(decision: (current: WorkerState) => readonly [A, WorkerState]) =>
      SubscriptionRef.modify(state, decision);

    /**
     * Places a reached forward call: a new busy period (`call.executionId`) or the open one. Runs
     * under the Harness lock and never waits. Throws from the hook escape as defects, which the
     * Harness turns into a halt.
     *
     * Joining is safe: the Harness reads its state and calls `assign` in one locked step, and an
     * execution only finishes under that lock. The session removes a period in its `modify` before
     * it completes the period's outcome. So a period it still sees as open is an open Harness
     * execution of this tool.
     */
    const assign = (_input: ForwardInput, call: CallAssignment) =>
      Effect.gen(function* () {
        // `lastHandle` and `hasSentMessage` change only here, which the Harness lock serialises, so
        // the hand-off built from this read stays valid.
        const known = yield* SubscriptionRef.get(state);
        if (known.fault !== undefined) {
          const failure = known.fault;
          yield* SubscriptionRef.update(state, (current) =>
            withOpening(current, call.executionId, { _tag: 'Refused', failure }),
          );
          return call.executionId;
        }

        const conversation = conversationSince(call.state, known.lastHandle, call.handle);
        const isFirstMessage = !known.hasSentMessage;
        const handoffPrompt = options.hook(makeHandoff(conversation, isFirstMessage));
        const modifiers = handoffPrompt.modifiers ?? [];
        const outcome = yield* Deferred.make<ForwardResult, ToolError | ToolFault>();
        const id = uuidv7();

        const decision = yield* decide(
          (
            current,
          ): readonly [
            (
              | { readonly _tag: 'Refused' }
              | {
                  readonly _tag: 'Sent';
                  readonly executionId: ExecutionId;
                  readonly joined: boolean;
                }
            ),
            WorkerState,
          ] => {
            // The worker faulted since the first read.
            if (current.fault !== undefined) {
              return [
                { _tag: 'Refused' },
                withOpening(current, call.executionId, {
                  _tag: 'Refused',
                  failure: current.fault,
                }),
              ];
            }
            const sentIds = new Set(current.sentIds).add(id);
            if (current.period !== undefined) {
              const period = { ...current.period, sent: new Set(current.period.sent).add(id) };
              return [
                {
                  _tag: 'Sent',
                  executionId: period.executionId,
                  joined: true,
                },
                {
                  ...current,
                  lastHandle: call.handle,
                  hasSentMessage: true,
                  sentIds,
                  period,
                },
              ];
            }
            const opened: WorkerState = {
              ...current,
              lastHandle: call.handle,
              hasSentMessage: true,
              sentIds,
              undelivered: [],
              period: {
                executionId: call.executionId,
                sent: new Set([id]),
                consumed: new Set(),
                texts: current.undelivered,
                lastTurnEnd: undefined,
                outcome,
              },
            };
            return [
              {
                _tag: 'Sent',
                executionId: call.executionId,
                joined: false,
              },
              withOpening(opened, call.executionId, {
                _tag: 'Period',
                outcome,
                transcriptStart: current.transcript.length,
              }),
            ];
          },
        );
        if (decision._tag === 'Refused') return call.executionId;

        yield* Queue.offer(outbox, { id, prompt: handoffPrompt.prompt, modifiers });
        yield* Effect.logInfo('forward sent').pipe(
          Effect.annotateLogs({ handle: call.handle, joined: decision.joined }),
        );
        return decision.executionId;
      });

    /** Awaits the period `assign` (or active initial start) opened for this execution, with progress while it runs. */
    const run = (_input: ForwardInput, context: InvocationContext<unknown>) =>
      Effect.gen(function* () {
        const opening = yield* decide((current): readonly [Opening | undefined, WorkerState] => {
          const openings = new Map(current.openings);
          const found = openings.get(context.executionId);
          openings.delete(context.executionId);
          return [found, { ...current, openings }];
        });
        if (opening === undefined) {
          return yield* Effect.die(new Error('the forward execution has no opening from assign'));
        }
        if (opening._tag === 'Refused') return yield* Effect.fail(opening.failure);
        return yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.forkScoped(
              progressLoop({
                schedule: options.schedule,
                prompt: options.progressPrompt,
                model: options.model,
                transcript: transcriptNow,
                start: opening.transcriptStart,
                offer: context.progress,
                paused: isBlocked,
              }),
            );
            return yield* Deferred.await(opening.outcome);
          }),
        );
      });

    const transcriptNow = SubscriptionRef.get(state).pipe(
      Effect.map((current) => current.transcript),
    );

    const isBlocked = SubscriptionRef.get(state).pipe(
      Effect.map((current) => current.activeInteraction !== null),
    );

    const status: Stream.Stream<WorkerSummary> = SubscriptionRef.changes(state).pipe(
      Stream.map(summaryOf),
      Stream.changesWith(
        (a, b) =>
          a.status === b.status &&
          a.sessionId === b.sessionId &&
          a.backgroundTasks === b.backgroundTasks &&
          a.activeInteraction === b.activeInteraction &&
          a.waitingInteractions === b.waitingInteractions,
      ),
    );

    // Every emission is the whole append-only array, so a skipped value loses no entries.
    const transcript: Stream.Stream<TranscriptMessage> = SubscriptionRef.changes(state).pipe(
      Stream.map((current) => current.transcript),
      Stream.mapAccum(
        (): number | undefined => undefined,
        (seen, entries): readonly [number, ReadonlyArray<TranscriptMessage>] => {
          if (seen === undefined) {
            return [entries.length, [{ _tag: 'TranscriptSnapshot', entries }]];
          }
          const added = entries.slice(seen);
          return [
            entries.length,
            added.length === 0 ? [] : [{ _tag: 'TranscriptAppended', entries: added }],
          ];
        },
      ),
    );

    // Every fault is recorded in the state, whether or not a period was open (`onFault`), so this
    // sees the ones `faults` does not carry. A failed turn sets `failed` without a `fault`.
    const fault: Effect.Effect<ToolFault> = SubscriptionRef.changes(state).pipe(
      Stream.map((current) => current.fault),
      Stream.filter((recorded): recorded is ToolFault => recorded !== undefined),
      Stream.runHead,
      Effect.flatMap(Option.match({ onNone: () => Effect.never, onSome: Effect.succeed })),
    );

    // A plain read, not a subscription: it still works after the scope closed, when the observer
    // fiber is gone and the value can no longer change.
    const sessionId = SubscriptionRef.get(state).pipe(Effect.map((current) => current.sessionId));

    const respondToPrompt = (
      requestId: string,
      response: WorkerInteractionResponse,
    ): Effect.Effect<void, InteractionError | ToolFault> =>
      Effect.gen(function* () {
        const respond = worker.respondToPrompt;
        if (respond === undefined) {
          return yield* Effect.fail(new InteractionError({ reason: 'Unsupported' }));
        }
        const current = yield* SubscriptionRef.get(state);
        const active = current.activeInteraction;
        if (active === null || active.requestId !== requestId) {
          return yield* Effect.fail(new InteractionError({ reason: 'StaleRequest' }));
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
        yield* Effect.suspend(() => respond(requestId, response)).pipe(
          Effect.catchDefect(() => Effect.fail(new ToolFault({ reason: 'WorkerDefect' }))),
          Effect.tapError((error) =>
            error._tag === 'ToolFault' ? onFault(state, error) : Effect.void,
          ),
        );
      });

    return {
      initialStart,
      assign,
      run,
      context: SubscriptionRef.get(state).pipe(
        Effect.map((current) => renderContext(statusOf(current))),
      ),
      faults: Stream.fromQueue(faultQueue),
      status,
      transcript,
      fault,
      sessionId,
      skills,
      respondToPrompt,
    };
  });

/** One observer event as a decision: the next state, and the effect that completes a period. */
const applyEvent = (
  current: WorkerState,
  event: WorkerEvent,
): readonly [Effect.Effect<void>, WorkerState] => {
  const period = current.period;
  switch (event._tag) {
    // Identity only: neither activity nor the transcript.
    case 'SessionStarted':
      return [Effect.void, { ...current, sessionId: event.sessionId }];
    // A fact for the Worker view only: neither activity nor the transcript.
    case 'BackgroundTasks':
      return [Effect.void, { ...current, backgroundTasks: event.count }];
    case 'InteractionRequested': {
      const { interaction } = event;
      if (
        current.activeInteraction?.requestId === interaction.requestId ||
        current.interactionQueue.some((queued) => queued.requestId === interaction.requestId)
      ) {
        return [Effect.void, current];
      }
      if (current.activeInteraction === null) {
        return [Effect.void, { ...current, activeInteraction: interaction }];
      }
      return [
        Effect.void,
        { ...current, interactionQueue: [...current.interactionQueue, interaction] },
      ];
    }
    case 'InteractionResolved': {
      if (current.activeInteraction?.requestId === event.requestId) {
        const [next, ...rest] = current.interactionQueue;
        return [
          Effect.void,
          {
            ...current,
            activeInteraction: next ?? null,
            interactionQueue: rest,
          },
        ];
      }
      const filtered = current.interactionQueue.filter(
        (queued) => queued.requestId !== event.requestId,
      );
      if (filtered.length === current.interactionQueue.length) {
        return [Effect.void, current];
      }
      return [Effect.void, { ...current, interactionQueue: filtered }];
    }
    case 'InteractionQueueChanged':
      return [Effect.void, { ...current, hostWaitingInteractions: event.waiting }];
    case 'Entry': {
      const { entry } = event;
      if (entry._tag === 'prompt') {
        if (entry.isMeta) {
          return [Effect.void, { ...current, activity: 'running' }];
        }
        const promptEntry: TranscriptEntry = {
          _tag: 'prompt',
          parentToolUseId: entry.parentToolUseId,
          source: entry.id !== undefined && current.sentIds.has(entry.id) ? 'fluidcast' : 'earlier',
          text: entry.text,
        };
        return [
          Effect.void,
          {
            ...current,
            activity: 'running',
            transcript: [...current.transcript, promptEntry],
          },
        ];
      }
      const topLevel = entry.parentToolUseId === null;
      const next =
        period === undefined || !topLevel
          ? period
          : entry._tag === 'text'
            ? { ...period, texts: [...period.texts, entry.text] }
            : entry._tag === 'turnEnd'
              ? { ...period, lastTurnEnd: entry }
              : period;
      // Text with no period to join waits for the next one.
      const undelivered =
        period === undefined && topLevel && entry._tag === 'text'
          ? [...current.undelivered, entry.text]
          : current.undelivered;
      return [
        Effect.void,
        {
          ...current,
          activity: 'running',
          period: next,
          undelivered,
          transcript: [...current.transcript, entry],
        },
      ];
    }
    case 'Consumed': {
      if (period === undefined) return [Effect.void, current];
      const consumed = new Set(period.consumed);
      for (const id of event.ids) if (period.sent.has(id)) consumed.add(id);
      return [Effect.void, { ...current, period: { ...period, consumed } }];
    }
    case 'Settled': {
      const settled: WorkerState = { ...current, activity: 'settled' };
      if (period === undefined) return [Effect.void, settled];
      const unconsumed = [...period.sent].filter((id) => !period.consumed.has(id)).length;
      if (unconsumed > 0) {
        // Superseded: a later message is still to be taken in, so the period continues.
        return [
          Effect.logInfo('worker result superseded').pipe(Effect.annotateLogs({ unconsumed })),
          settled,
        ];
      }
      const turnEnd = period.lastTurnEnd;
      const failed = turnEnd !== undefined && turnEnd.outcome !== 'success';
      const complete = failed
        ? Deferred.fail(
            period.outcome,
            new ToolError({
              message: forwardErrorMessage({
                outcome: turnEnd.outcome,
                resetsAt: turnEnd.resetsAt,
                messages: period.texts,
              }),
            }),
          )
        : Deferred.succeed(period.outcome, { messages: period.texts });
      // The period leaves the state before its outcome completes (see `assign`).
      return [Effect.asVoid(complete), { ...settled, failed, period: undefined }];
    }
  }
};
