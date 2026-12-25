/** The host-owned worker contract between the SDK-neutral Forward tool and a live agent session. */
import type { Effect, Stream } from 'effect';

import type { ToolFault } from '@yourtechbudstudio/fluidcast-harness';

import { oneThinkingPerStretch } from './content.ts';
import type {
  InteractionError,
  Modifier,
  Skill,
  SkillsUnavailable,
  TranscriptEntry,
  WorkerInteraction,
  WorkerInteractionResponse,
} from './schema.ts';

/**
 * One message for the worker. `id` is a UUID the worker reports back in `Consumed` and on the
 * normalized `prompt` entry it emits on `observe`. Modifiers are passed structured so the host
 * formats or routes skills however its agent SDK expects.
 */
export interface WorkerMessage {
  readonly id: string;
  readonly prompt: string;
  readonly modifiers: ReadonlyArray<Modifier>;
}

/**
 * One normalised item of a worker's transcript (snapshot history or live event): a
 * `TranscriptEntry`, except that `prompt` carries `isMeta` and an optional message `id` instead of
 * `source` (`tool-agent` derives `source: 'fluidcast' | 'earlier'` and drops `isMeta: true`).
 */
export type WorkerEntry =
  | Exclude<TranscriptEntry, { readonly _tag: 'prompt' }>
  | {
      readonly _tag: 'prompt';
      readonly parentToolUseId: string | null;
      readonly text: string;
      readonly isMeta: boolean;
      readonly id?: string;
    };

/**
 * The first item emitted by `Worker.observe`: the worker's atomic current state and history at the
 * moment Fluidcast attaches. A second `Snapshot` after the first is a protocol violation.
 */
export interface WorkerSnapshot {
  readonly _tag: 'Snapshot';
  /** The worker's native session ID if already known, or `null` until `SessionStarted` arrives. */
  readonly sessionId: string | null;
  /**
   * Whether the worker is currently mid-turn and will next emit `Settled` when that work finishes.
   * This must be `true` throughout any unsettled turn — including the window after `turnEnd` while
   * background tasks keep the turn from settling — and `false` only when the worker is already
   * settled with no pending `Settled` event. Fluidcast uses this flag to choose between an active
   * mid-turn start (`true`) and an idle/ready start (`false`).
   */
  readonly busy: boolean;
  /** How many background tasks (agents or shell commands) are live at attach time; `0` if none. */
  readonly backgroundTasks: number;
  /** The worker's normalized transcript history up to the moment of this snapshot. */
  readonly history: ReadonlyArray<WorkerEntry>;
  /** The active interaction waiting for listener input at attach time, or `null` if none. */
  readonly activeInteraction?: WorkerInteraction | null;
  /**
   * How many additional host-owned interactions are queued behind `activeInteraction` at attach
   * time; `0` if none. Prompts included in this count are host-owned: the host must emit
   * `InteractionRequested` when each one is promoted and emit `InteractionQueueChanged` with the
   * updated count. A prompt must never be both counted here and already emitted via
   * `InteractionRequested` to the same observer.
   */
  readonly waitingInteractions?: number;
}

/** Live updates a worker emits on `Worker.observe` after its initial `WorkerSnapshot`. */
export type WorkerEvent =
  /** A normalised transcript item. A turn's end is a `turnEnd` entry. */
  | { readonly _tag: 'Entry'; readonly entry: WorkerEntry }
  /** Messages a turn has taken in. */
  | { readonly _tag: 'Consumed'; readonly ids: ReadonlyArray<string> }
  /**
   * Idle, with no live background work keeping the turn open, and a turn's result seen. Emitted
   * whenever a busy turn finishes, matching the exact boundary where `WorkerSnapshot.busy`
   * transitions from `true` to `false`.
   */
  | { readonly _tag: 'Settled' }
  /**
   * How many background tasks (agents or shell commands) are live now, whenever that changes.
   * Neither activity nor the transcript. A worker that cannot tell never sends it.
   */
  | { readonly _tag: 'BackgroundTasks'; readonly count: number }
  /**
   * The agent's ID for a new session, once, before or with the first turn's entries. The agent
   * owns the ID: a new worker has `sessionId: null` in its snapshot until this arrives.
   */
  | { readonly _tag: 'SessionStarted'; readonly sessionId: string }
  /**
   * A worker prompt requiring listener approval or structured answers. A host either manages its own
   * queue (emitting `InteractionRequested` only when a prompt becomes active and reporting queued
   * prompts via `waitingInteractions` / `InteractionQueueChanged`) or delegates queuing to
   * `WorkerSession` (emitting `InteractionRequested` as prompts arrive—and immediately after the
   * initial `Snapshot` for any prompts already queued behind `activeInteraction` at attach time—and
   * leaving `waitingInteractions` at `0`). Never count a prompt in `waitingInteractions` and also
   * emit `InteractionRequested` for it to the same observer.
   */
  | { readonly _tag: 'InteractionRequested'; readonly interaction: WorkerInteraction }
  /** A previously requested interaction has been resolved, cancelled, or aborted. */
  | { readonly _tag: 'InteractionResolved'; readonly requestId: string }
  /**
   * How many host-owned interactions are waiting behind the active one, whenever that changes.
   * Hosts that report a non-zero `WorkerSnapshot.waitingInteractions` must emit this event as their
   * queue shrinks or grows, and must emit `InteractionRequested` when each host-queued prompt is
   * promoted.
   */
  | { readonly _tag: 'InteractionQueueChanged'; readonly waiting: number };

/** One item on `Worker.observe`: the initial `WorkerSnapshot` followed by live `WorkerEvent`s. */
export type WorkerObservation = WorkerSnapshot | WorkerEvent;

/**
 * A live, host-owned worker. The host creates, resumes, and owns the underlying agent process;
 * Fluidcast attaches by subscribing to `observe` and detaches by ending that subscription, never
 * spawning, killing, or interrupting the worker.
 */
export interface Worker {
  /**
   * An atomic stream whose first item is a `WorkerSnapshot`, followed by live `WorkerEvent`s with
   * no gap. Unsubscribing detaches Fluidcast cleanly without stopping the worker. An unexpected
   * worker exit or stream failure fails with `ToolFault`.
   */
  readonly observe: Stream.Stream<WorkerObservation, ToolFault>;
  /**
   * Delivers one message to the worker. When accepted, the worker emits the normalized `prompt`
   * `Entry` on `observe` (with `isMeta: false` and `id` matching `message.id`) and reports
   * `message.id` in `Consumed` once a turn takes it in.
   */
  readonly send: (message: WorkerMessage) => Effect.Effect<void, ToolFault>;
  /**
   * The skills this worker can be sent as modifiers, including those its model never invokes on
   * its own. Starts no turn. Fails with `SkillsUnavailable` when they cannot be listed in time.
   */
  readonly skills: Effect.Effect<ReadonlyArray<Skill>, SkillsUnavailable>;
  /**
   * Answers or dismisses the worker's currently active interaction prompt. Optional: workers that
   * do not support interactive prompts omit it.
   */
  readonly respondToPrompt?: (
    requestId: string,
    response: WorkerInteractionResponse,
  ) => Effect.Effect<void, InteractionError | ToolFault>;
}

/**
 * The main agent's top-level text entries after the last top-level non-meta `prompt`, in order.
 * Subagent entries and meta prompts are skipped.
 */
export const turnTexts = (history: ReadonlyArray<WorkerEntry>): ReadonlyArray<string> => {
  const start = history.findLastIndex(
    (entry) => entry._tag === 'prompt' && entry.parentToolUseId === null && !entry.isMeta,
  );
  return history
    .slice(start + 1)
    .flatMap((entry) =>
      entry._tag === 'text' && entry.parentToolUseId === null ? [entry.text] : [],
    );
};

/**
 * Converts a snapshot's `WorkerEntry` history to wire `TranscriptEntry`s: drops meta prompts
 * (`isMeta: true`), maps remaining prompts to `source: 'earlier'`, and collapses any thinking
 * markers that become adjacent once meta prompts are removed.
 */
export const visibleHistory = (
  history: ReadonlyArray<WorkerEntry>,
): ReadonlyArray<TranscriptEntry> =>
  oneThinkingPerStretch(
    history.flatMap((entry): ReadonlyArray<TranscriptEntry> => {
      if (entry._tag !== 'prompt') return [entry];
      if (entry.isMeta) return [];
      return [
        {
          _tag: 'prompt',
          parentToolUseId: entry.parentToolUseId,
          source: 'earlier',
          text: entry.text,
        },
      ];
    }),
  );
