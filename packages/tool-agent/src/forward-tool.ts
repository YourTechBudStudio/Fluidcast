import { Effect, type Schedule, type Scope, type Stream } from 'effect';
import { LanguageModel } from 'effect/ai';

import type { ToolDefinition } from '@yourtechbudstudio/fluidcast-core/generation';
import { summaryModel, type Tool, type ToolFault } from '@yourtechbudstudio/fluidcast-harness';

import type { Handoff, HandoffPrompt } from './handoff.ts';
import { defaultProgressPrompt, defaultProgressSchedule } from './progress.ts';
import {
  ForwardInput,
  ForwardResult,
  forwardToolName,
  type InteractionError,
  type Skill,
  type SkillsUnavailable,
  type TranscriptMessage,
  type WorkerInteractionResponse,
  type WorkerSummary,
} from './schema.ts';
import { makeWorkerSession } from './session.ts';
import type { Worker } from './worker.ts';

const defaultContinuePrompt = 'Walk me through your last answer.';
const defaultContinueLabel = 'Your last answer in this session';

export interface ForwardAgentToolOptions {
  /** The live, host-owned worker that does the thinking and the work. */
  readonly worker: Worker;
  /**
   * User message used when automatically starting on an idle worker with a last answer or a busy
   * mid-turn worker. Defaults to `'Walk me through your last answer.'`.
   */
  readonly continuePrompt?: string;
  /**
   * Label for the preloaded `forward_agent` call on idle continuation or mid-turn attach.
   * Defaults to `'Your last answer in this session'`.
   */
  readonly continueLabel?: string;
  /**
   * Progress snapshots while the worker is busy: when to write one (default
   * `defaultProgressSchedule`) and the writer's system prompt (default `defaultProgressPrompt`; a
   * preset may supply its own).
   */
  readonly progress?: {
    readonly schedule?: Schedule.Schedule<unknown>;
    readonly prompt?: string;
  };
  /**
   * Reshapes each hand-off. It receives the modifier the listener typed as a leading `/name`
   * (`handoff.modifiers`) and the ready-made text for it (`handoff.rendered`), and has the final
   * say: it may keep, replace or drop the modifiers. Synchronous and pure; a throw halts the
   * conversation. Default: `{ prompt: handoff.rendered, modifiers: handoff.modifiers }`.
   */
  readonly hook?: (handoff: Handoff) => HandoffPrompt;
}

/** A read-only view of the worker for applications (the reference apps' Worker view). */
export interface WorkerHandle {
  /** The worker's summary now, then again whenever its status, session ID or background-task count changes. */
  readonly status: Stream.Stream<WorkerSummary>;
  /** The worker's transcript: a snapshot, then appended entries. */
  readonly transcript: Stream.Stream<TranscriptMessage>;
  /**
   * Completes once, with the fault, when the worker's stream or send faults; never otherwise. A
   * turn that fails without faulting the worker is not a fault. Unlike the tool's `faults`, it
   * also reports a fault that ended an open forward, so a host can tell when the worker failed.
   */
  readonly fault: Effect.Effect<ToolFault>;
  /**
   * The native session ID the worker knows now: the snapshot's ID, or the one `SessionStarted`
   * reported; `null` before either. A plain read, so a host can read the final ID after the
   * session's scope has closed, which `status` cannot give.
   */
  readonly sessionId: Effect.Effect<string | null>;
  /**
   * The worker's skills, for suggestions. Listed on the first read and kept for the session, a
   * failure included: a skill added later appears in the next session. An interrupted read is not
   * kept.
   */
  readonly skills: Effect.Effect<ReadonlyArray<Skill>, SkillsUnavailable>;
  /**
   * Answers or dismisses the worker's currently active interaction prompt. Fails with
   * `InteractionError` when the worker does not support prompts or the request/response is stale
   * or invalid, or with `ToolFault` if the worker faults while handling it.
   */
  readonly respondToPrompt: (
    requestId: string,
    response: WorkerInteractionResponse,
  ) => Effect.Effect<void, InteractionError | ToolFault>;
}

export interface ForwardAgentTool {
  /** Accepts no client commands (it has no `command`), so the Harness rejects every one. */
  readonly tool: Tool<ForwardInput, ForwardResult>;
  readonly worker: WorkerHandle;
}

/** What the model reads for a result: the agent's messages as it wrote them, never split or summarised. */
const renderForwardResult = ({ messages }: ForwardResult): string =>
  messages.length === 0 ? '(No reply was written.)' : messages.join('\n\n');

/**
 * The half of the Forward Agent tool the model sees, without a worker: its mechanics only. When to
 * forward, what to say while waiting and how to present the agent's replies are the
 * configuration's (a preset's). For rendering prompts without starting a worker.
 */
export const forwardAgentDefinition: ToolDefinition<ForwardInput, ForwardResult> = {
  name: forwardToolName,
  input: ForwardInput,
  guidelines: [
    `\`${forwardToolName}\` (just \`{"type":"${forwardToolName}"}\`, no fields) hands the agent your conversation since the last \`${forwardToolName}\`, including the listener's answers.`,
  ],
  result: ForwardResult,
  renderResult: renderForwardResult,
  // Every earlier call reads back with no fields, so a field the model added once never
  // becomes the precedent for the next.
  renderCall: () => ({}),
};

/**
 * The Forward Agent tool: one host-owned worker (the agent) behind one model-facing `forward_agent`
 * action with no fields. Immediately attaches to `worker.observe` in the current scope (which must
 * outlive the Harness session: acquire it first) and derives `tool.initialStart` from the worker's
 * initial `WorkerSnapshot`. The Harness session must not also set `SessionConfig.start`, because
 * overriding `tool.initialStart` on a busy attach would leave the pre-opened execution unknown to
 * the Harness. The Harness's `SummaryModel` writes progress snapshots when it is provided, else the
 * `LanguageModel`. A call starts an episode for history summaries.
 */
export const forwardAgentTool = (
  options: ForwardAgentToolOptions,
): Effect.Effect<ForwardAgentTool, ToolFault, LanguageModel.LanguageModel | Scope.Scope> =>
  Effect.gen(function* () {
    const session = yield* makeWorkerSession({
      worker: options.worker,
      continuePrompt: options.continuePrompt ?? defaultContinuePrompt,
      continueLabel: options.continueLabel ?? defaultContinueLabel,
      hook:
        options.hook ?? ((handoff) => ({ prompt: handoff.rendered, modifiers: handoff.modifiers })),
      schedule: options.progress?.schedule ?? defaultProgressSchedule,
      progressPrompt: options.progress?.prompt ?? defaultProgressPrompt,
      model: yield* summaryModel,
    });
    const tool: Tool<ForwardInput, ForwardResult> = {
      ...forwardAgentDefinition,
      policy: { blocking: false, response: 'all', replay: false, startsEpisode: true },
      ...(session.initialStart === undefined ? {} : { initialStart: session.initialStart }),
      assign: session.assign,
      context: session.context,
      faults: session.faults,
      run: session.run,
    };
    return {
      tool,
      worker: {
        status: session.status,
        transcript: session.transcript,
        fault: session.fault,
        sessionId: session.sessionId,
        skills: session.skills,
        respondToPrompt: session.respondToPrompt,
      },
    };
  });
