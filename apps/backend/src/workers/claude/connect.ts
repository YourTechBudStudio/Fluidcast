/**
 * The effectful side of a Claude Code worker, with the SDK's `query` as a parameter so it can be
 * driven by synthetic frames. Internal: the `./claude` entry builds `claudeWorker` from it.
 */
import type {
  CanUseTool,
  EffortLevel,
  Options,
  PermissionMode,
  PermissionResult,
  PermissionUpdate,
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { type Cause, Effect, FiberHandle, Queue, Stream } from 'effect';

import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import type { WorkerEvent } from '@yourtechbudstudio/fluidcast-tool-agent';
import {
  InteractionError,
  type ApprovalOption,
  type QuestionItem,
  type QuestionOption,
  type WorkerApprovalInteraction,
  type WorkerInteraction,
  type WorkerInteractionResponse,
  type WorkerQuestionInteraction,
} from '@yourtechbudstudio/fluidcast-tool-agent/schema';

import type { LiveConnection } from '../live.ts';
import { recommendedOptionLabel, type InternalMessage } from '../shared.ts';
import { initialTurnState, step, type TrackerInput, type TurnState } from './turn.ts';

/** What the adapter needs of the SDK's `query`: frames to iterate, and a way to close them. */
export type QueryFunction = (params: {
  readonly prompt: AsyncIterable<SDKUserMessage>;
  readonly options: Options;
}) => AsyncIterable<SDKMessage> & { readonly close: () => void };

export interface ConnectOptions {
  /**
   * The installed `claude` executable, absolute: the SDK checks that it exists. Required, so the SDK
   * never falls back to its bundled one.
   */
  readonly executable: string;
  readonly model?: string | undefined;
  readonly effort?: EffortLevel | undefined;
  readonly permissionMode?: PermissionMode | undefined;
  /** The whole worker environment: the SDK replaces the process environment, never merges. */
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** A settings file for this query only (per-invocation host instrumentation); default: none. */
  readonly settings?: string | undefined;
}

export interface WorkerConnection {
  readonly cwd: string;
  /** The session to continue; `undefined`: a new session, whose ID Claude Code chooses. */
  readonly resume: string | undefined;
}

/** The query options of one worker. */
export const queryOptions = (
  options: ConnectOptions,
  worker: WorkerConnection,
  canUseTool?: CanUseTool,
): Options => ({
  cwd: worker.cwd,
  pathToClaudeCodeExecutable: options.executable,
  ...(worker.resume === undefined ? {} : { resume: worker.resume }),
  ...(options.model === undefined ? {} : { model: options.model }),
  ...(options.effort === undefined ? {} : { effort: options.effort }),
  ...(options.settings === undefined ? {} : { settings: options.settings }),
  ...(canUseTool === undefined ? {} : { canUseTool }),
  permissionMode: options.permissionMode ?? 'default',
  settingSources: ['user', 'project', 'local'],
  forwardSubagentText: true,
  agentProgressSummaries: true,
  env: {
    ...options.environment,
    // Session state events carry the authoritative `idle`; startup failure results name known
    // startup failures instead of ending with stderr alone.
    CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
    CLAUDE_CODE_STARTUP_FAILURE_RESULTS: '1',
  },
});

/** Rewrites every `PermissionUpdate.destination` to `'session'` so user/project config is never mutated. */
export const rewritePermissionsToSessionOnly = (
  suggestions: ReadonlyArray<PermissionUpdate> | undefined,
): Array<PermissionUpdate> => {
  if (!suggestions || suggestions.length === 0) return [];
  return suggestions.map((update) => ({ ...update, destination: 'session' }));
};

/** Maps a Claude `AskUserQuestion` tool input to a `WorkerQuestionInteraction`. */
export const mapClaudeAskUserQuestion = (
  requestId: string,
  toolUseId: string | null,
  input: Readonly<Record<string, unknown>>,
  nowMs = Date.now(),
): WorkerQuestionInteraction => {
  const rawQuestions = Array.isArray(input['questions']) ? input['questions'] : [];
  const questions: Array<QuestionItem> = rawQuestions.map((raw, idx) => {
    const rec =
      typeof raw === 'object' && raw !== null ? (raw as Readonly<Record<string, unknown>>) : {};
    const rawOptions = Array.isArray(rec['options']) ? rec['options'] : [];
    const options: Array<QuestionOption> = rawOptions.map((opt, optIdx) => {
      const o =
        typeof opt === 'object' && opt !== null ? (opt as Readonly<Record<string, unknown>>) : {};
      const label = typeof o['label'] === 'string' ? o['label'] : `Option ${optIdx + 1}`;
      const description = typeof o['description'] === 'string' ? o['description'] : null;
      return { id: label, ...recommendedOptionLabel(label), description };
    });
    const questionText =
      typeof rec['question'] === 'string' ? rec['question'] : `Question ${idx + 1}`;
    const header =
      typeof rec['header'] === 'string' && rec['header'].length > 0 ? rec['header'] : `Q${idx + 1}`;
    return {
      id: questionText,
      tabLabel: header,
      question: questionText,
      multiSelect: rec['multiSelect'] === true,
      allowCustomAnswer: true,
      isSecret: rec['isSecret'] === true,
      options,
    };
  });
  return {
    kind: 'question',
    requestId,
    toolUseId,
    title: questions[0]?.tabLabel ?? 'Claude has a question',
    questions,
    requestedAt: nowMs,
  };
};

/** Maps a Claude tool permission callback into a `WorkerApprovalInteraction`. */
export const mapClaudeApprovalInteraction = (
  requestId: string,
  toolName: string,
  input: Readonly<Record<string, unknown>>,
  opts: {
    readonly title?: string | undefined;
    readonly description?: string | undefined;
    readonly decisionReason?: string | undefined;
    readonly suggestions?: ReadonlyArray<PermissionUpdate> | undefined;
    readonly suppressAlwaysAllowRule?: boolean | undefined;
    readonly defaultToNo?: boolean | undefined;
  },
  nowMs = Date.now(),
): WorkerApprovalInteraction => {
  const canAlwaysAllow =
    Array.isArray(opts.suggestions) &&
    opts.suggestions.length > 0 &&
    opts.suppressAlwaysAllowRule !== true;
  const options: Array<ApprovalOption> = opts.defaultToNo
    ? [
        { id: 'deny', label: 'Deny', kind: 'deny', shortcutDigit: 1 },
        { id: 'allow_once', label: 'Allow once', kind: 'allow_once', shortcutDigit: 2 },
        ...(canAlwaysAllow
          ? [
              {
                id: 'allow_always',
                label: 'Always allow',
                kind: 'allow_always' as const,
                shortcutDigit: 3 as const,
              },
            ]
          : []),
      ]
    : [
        { id: 'allow_once', label: 'Allow once', kind: 'allow_once', shortcutDigit: 1 },
        ...(canAlwaysAllow
          ? [
              {
                id: 'allow_always',
                label: 'Always allow',
                kind: 'allow_always' as const,
                shortcutDigit: 2 as const,
              },
            ]
          : []),
        { id: 'deny', label: 'Deny', kind: 'deny', shortcutDigit: canAlwaysAllow ? 3 : 2 },
      ];
  const command = typeof input['command'] === 'string' ? input['command'] : null;
  const cwd = typeof input['cwd'] === 'string' ? input['cwd'] : null;
  const baseTitle = opts.title ?? `Claude wants to use ${toolName}`;
  const reasonNote = opts.decisionReason ?? opts.description;
  // For non-command tools, keep `detail` as raw input JSON so the shelf's `approvalPreview` can
  // render Edit/MultiEdit/Write diffs and MCP arguments; surface the reason in `title` instead.
  const title =
    command === null && reasonNote && reasonNote !== baseTitle
      ? `${baseTitle} — ${reasonNote}`
      : baseTitle;
  const detail =
    command !== null
      ? [opts.decisionReason, opts.description]
          .filter((s): s is string => typeof s === 'string' && s.length > 0)
          .join('\n') || null
      : JSON.stringify(input, null, 2);
  return {
    kind: 'approval',
    requestId,
    toolName,
    title,
    command,
    cwd,
    detail,
    options,
    requestedAt: nowMs,
  };
};

/** Builds Claude's `PermissionResult` for answered `AskUserQuestion` responses. */
export const buildClaudeQuestionAllowResult = (
  input: Record<string, unknown>,
  answers: Readonly<Record<string, ReadonlyArray<string>>>,
): PermissionResult => {
  const formatted: Record<string, string> = {};
  for (const [key, values] of Object.entries(answers)) {
    formatted[key] = values.join(', ');
  }
  return {
    behavior: 'allow',
    updatedInput: { ...input, answers: formatted },
  };
};

interface PendingResponder {
  readonly kind: WorkerInteraction['kind'];
  readonly input: Record<string, unknown>;
  readonly suggestions: ReadonlyArray<PermissionUpdate> | undefined;
  readonly resolve: (result: PermissionResult) => void;
}

/** An ordinary user message with default priority: it folds into a running turn. */
const userMessage = ({ id, text }: InternalMessage): SDKUserMessage => ({
  type: 'user',
  message: { role: 'user', content: text },
  parent_tool_use_id: null,
  // The pool's message IDs are UUIDs.
  uuid: id as NonNullable<SDKUserMessage['uuid']>,
});

/**
 * The frames without the iterator's `return`. Effect awaits `return()` when the stream closes, and
 * an async generator's `return()` waits behind a pending `next()`, so an idle worker would hang
 * teardown. `close()` in the query's release is the teardown instead.
 */
const readOnly = <A>(iterable: AsyncIterable<A>): AsyncIterable<A> => ({
  [Symbol.asyncIterator]: () => {
    const iterator = iterable[Symbol.asyncIterator]();
    return { next: () => iterator.next() };
  },
});

const graceDelay = '1 second';

/**
 * Frames through the turn tracker, one input at a time: one processing fiber over one queue of
 * frames and elapsed grace timers, the timer in a `FiberHandle`. A failure of `frames` (the
 * process ended or crashed) fails the stream after every earlier frame is processed; a fault a
 * frame reports fails it at once.
 */
export const runTracker = (
  frames: Stream.Stream<SDKMessage, ToolFault>,
  initial: TurnState,
): Stream.Stream<WorkerEvent, ToolFault> =>
  Stream.callback<WorkerEvent, ToolFault>((events) =>
    Effect.gen(function* () {
      const inputs = yield* Queue.unbounded<
        TrackerInput | { readonly _tag: 'Ended'; readonly fault: ToolFault }
      >();
      const timer = yield* FiberHandle.make<void, never>();
      yield* frames.pipe(
        Stream.runForEach((frame) => Queue.offer(inputs, { _tag: 'Frame', frame })),
        Effect.catch((fault) => Queue.offer(inputs, { _tag: 'Ended', fault })),
        Effect.forkScoped,
      );

      const loop = (state: TurnState): Effect.Effect<void> =>
        Effect.gen(function* () {
          const input = yield* Queue.take(inputs);
          if (input._tag === 'Ended') return yield* Queue.fail(events, input.fault);
          const [next, outputs] = step(state, input);
          for (const output of outputs) {
            switch (output._tag) {
              case 'StartGrace':
                yield* FiberHandle.run(
                  timer,
                  Effect.sleep(graceDelay).pipe(
                    Effect.andThen(
                      Queue.offer(inputs, { _tag: 'GraceElapsed', grace: output.grace }),
                    ),
                    Effect.asVoid,
                  ),
                );
                break;
              case 'CancelGrace':
                yield* FiberHandle.clear(timer);
                break;
              case 'Fault':
                return yield* Queue.fail(events, output.fault);
              default:
                yield* Queue.offer(events, output);
            }
          }
          return yield* loop(next);
        });
      yield* loop(initial);
    }),
  );

/**
 * One worker process for as long as the stream is consumed. Its input is `input` as ordinary user
 * messages; the scope's release closes the query and denies any pending `canUseTool` prompts. The
 * end of the frames is a crash (`ClaudeExited`); interruption is teardown and records nothing.
 * `interrupt()` and `backgroundTasks()` are never used.
 */
export const connectWith =
  (query: QueryFunction, options: ConnectOptions) =>
  (worker: WorkerConnection, input: Stream.Stream<InternalMessage>): LiveConnection => {
    const pendingResponders = new Map<string, PendingResponder>();
    let sideQueue: Queue.Queue<WorkerEvent, Cause.Done> | undefined;
    let nextRequestSeq = 0;

    const emitFromCallback = (event: WorkerEvent): void => {
      if (sideQueue !== undefined) {
        Queue.offerUnsafe(sideQueue, event);
      }
    };

    const canUseTool: CanUseTool = (toolName, toolInput, opts) => {
      if (toolName === 'EnterPlanMode') {
        return Promise.resolve({
          behavior: 'deny',
          message:
            'Plan mode is not supported in this session. Continue without entering plan mode.',
        });
      }
      if (toolName === 'ExitPlanMode') {
        return Promise.resolve({
          behavior: 'deny',
          message: 'Plan mode is not supported in this session.',
        });
      }
      return new Promise<PermissionResult>((resolve) => {
        const requestId = `claude-req-${++nextRequestSeq}`;
        const nowMs = Date.now();
        let settled = false;
        let onAbort: (() => void) | null = null;
        const finish = (result: PermissionResult) => {
          if (settled) return;
          settled = true;
          if (onAbort !== null) opts.signal.removeEventListener('abort', onAbort);
          pendingResponders.delete(requestId);
          resolve(result);
        };

        const interaction: WorkerInteraction =
          toolName === 'AskUserQuestion'
            ? mapClaudeAskUserQuestion(requestId, opts.toolUseID ?? null, toolInput, nowMs)
            : mapClaudeApprovalInteraction(
                requestId,
                toolName,
                toolInput,
                {
                  ...(opts.title !== undefined ? { title: opts.title } : {}),
                  ...(opts.description !== undefined ? { description: opts.description } : {}),
                  ...(opts.decisionReason !== undefined
                    ? { decisionReason: opts.decisionReason }
                    : {}),
                  ...(opts.suggestions !== undefined ? { suggestions: opts.suggestions } : {}),
                  ...(opts.suppressAlwaysAllowRule !== undefined
                    ? { suppressAlwaysAllowRule: opts.suppressAlwaysAllowRule }
                    : {}),
                  ...(opts.defaultToNo !== undefined ? { defaultToNo: opts.defaultToNo } : {}),
                },
                nowMs,
              );

        pendingResponders.set(requestId, {
          kind: interaction.kind,
          input: toolInput,
          suggestions: opts.suggestions,
          resolve: finish,
        });

        emitFromCallback({ _tag: 'InteractionRequested', interaction });

        onAbort = () => {
          if (settled) return;
          emitFromCallback({ _tag: 'InteractionResolved', requestId });
          finish({ behavior: 'deny', message: 'Request aborted.' });
        };

        if (opts.signal.aborted) {
          onAbort();
        } else {
          opts.signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    };

    const events = Stream.unwrap(
      Effect.gen(function* () {
        const sideEvents = yield* Queue.unbounded<WorkerEvent, Cause.Done>();
        sideQueue = sideEvents;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const pending of [...pendingResponders.values()]) {
              pending.resolve({ behavior: 'deny', message: 'Session closed.' });
            }
            pendingResponders.clear();
            sideQueue = undefined;
          }).pipe(Effect.andThen(Queue.end(sideEvents)), Effect.asVoid),
        );

        const prompt = Stream.toAsyncIterable(input.pipe(Stream.map(userMessage)));
        const frames = yield* Effect.acquireRelease(
          Effect.try({
            try: () =>
              query({
                prompt,
                options: queryOptions(options, worker, canUseTool),
              }),
            catch: () => new ToolFault({ reason: 'ClaudeStartup' }),
          }),
          (opened) => Effect.sync(() => opened.close()),
        );
        const exited = () => new ToolFault({ reason: 'ClaudeExited' });
        const tracked = runTracker(
          Stream.fromAsyncIterable(readOnly(frames), exited).pipe(
            Stream.concat(Stream.fail(exited())),
          ),
          initialTurnState(worker.resume === undefined),
        );
        return Stream.merge(tracked, Stream.fromQueue(sideEvents));
      }),
    );

    const respondToPrompt = (
      requestId: string,
      response: WorkerInteractionResponse,
    ): Effect.Effect<void, InteractionError | ToolFault> =>
      Effect.gen(function* () {
        const pending = pendingResponders.get(requestId);
        if (pending === undefined) {
          return yield* Effect.fail(new InteractionError({ reason: 'StaleRequest' }));
        }
        if (response.kind !== pending.kind) {
          return yield* Effect.fail(new InteractionError({ reason: 'InvalidResponse' }));
        }
        if (response.kind === 'approval') {
          if (response.optionId === 'allow_once') {
            emitFromCallback({ _tag: 'InteractionResolved', requestId });
            pending.resolve({ behavior: 'allow', updatedInput: pending.input });
            return;
          }
          if (response.optionId === 'allow_always') {
            const sessionPermissions = rewritePermissionsToSessionOnly(pending.suggestions);
            emitFromCallback({ _tag: 'InteractionResolved', requestId });
            pending.resolve({
              behavior: 'allow',
              updatedInput: pending.input,
              ...(sessionPermissions.length > 0 ? { updatedPermissions: sessionPermissions } : {}),
            });
            return;
          }
          if (response.optionId === 'deny') {
            emitFromCallback({ _tag: 'InteractionResolved', requestId });
            pending.resolve({ behavior: 'deny', message: 'User denied permission.' });
            return;
          }
          return yield* Effect.fail(new InteractionError({ reason: 'InvalidResponse' }));
        }

        emitFromCallback({ _tag: 'InteractionResolved', requestId });
        if (response.cancelled) {
          pending.resolve({ behavior: 'deny', message: 'User cancelled question.' });
        } else {
          pending.resolve(buildClaudeQuestionAllowResult(pending.input, response.answers));
        }
      });

    return { events, respondToPrompt };
  };
