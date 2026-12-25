/**
 * The effectful side of a Codex worker, with the app-server transport as a parameter so it can be
 * driven by synthetic frames. Internal: the `./codex` entry builds `codexWorker` from it.
 */
import { type Cause, Effect, PubSub, Queue, Schema, Stream } from 'effect';

import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import type { WorkerEvent } from '@yourtechbudstudio/fluidcast-tool-agent';
import {
  InteractionError,
  type ApprovalOption,
  type QuestionItem,
  type QuestionOption,
  type WorkerApprovalInteraction,
  type WorkerInteractionResponse,
  type WorkerQuestionInteraction,
} from '@yourtechbudstudio/fluidcast-tool-agent/schema';

import type { LiveConnection } from '../live.ts';
import { recommendedOptionLabel, type InternalMessage } from '../shared.ts';
import type { OpenTransport } from './process.ts';
import { frameOf, ThreadResponse, type Item, type Notification } from './protocol.ts';
import {
  declineReply,
  initialize,
  isNotSteerable,
  makeRpc,
  type Rpc,
  type RpcFailure,
  type ServerRequest,
  type ServerRequestReply,
} from './rpc.ts';
import { initialTurnState, step, type TrackerOutput, type TurnState } from './turn.ts';

export interface ConnectOptions {
  /** A new thread's model; a resumed thread keeps its recorded one. */
  readonly model?: string | undefined;
  /** Sent with every message (Codex keeps it for later turns); levels vary by model. */
  readonly effort?: string | undefined;
  /** Per-thread host instrumentation; default: none. */
  readonly thread?: CodexThreadOptions | undefined;
}

/**
 * Per-thread options for per-invocation host instrumentation (e.g. hooks that report the thread to
 * the host), without touching the user's or project's Codex configuration.
 */
export interface CodexThreadOptions {
  /**
   * Configuration overrides sent on both `thread/start` and `thread/resume`, for settings Codex
   * honors only per thread (e.g. hook trust). Process-wide overrides go in the launch's `args`.
   * Default: none.
   */
  readonly config?: Readonly<Record<string, unknown>>;
  /**
   * Sent on `thread/start` only, so a new thread's `SessionStart` hooks run; `thread/resume` takes
   * no source. Default: none.
   */
  readonly sessionStartSource?: 'startup';
}

export interface WorkerConnection {
  readonly cwd: string;
  /** The thread to continue; `undefined`: a new thread, whose ID Codex chooses. */
  readonly resume: string | undefined;
}

/** Interactive permission mode: Codex sends approval requests to the client for the user to review. */
const approvals = { approvalPolicy: 'on-request', approvalsReviewer: 'user' } as const;

const interactiveApprovalMethods: ReadonlySet<string> = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
]);

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const stripNullFields = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(stripNullFields);
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v !== null && v !== undefined) {
      out[k] = stripNullFields(v);
    }
  }
  return out;
};

const formatNetworkApprovalContext = (value: unknown): string | null => {
  if (!isRecord(value)) return null;
  const host = typeof value['host'] === 'string' && value['host'].length > 0 ? value['host'] : null;
  const protocol =
    typeof value['protocol'] === 'string' && value['protocol'].length > 0
      ? value['protocol']
      : null;
  if (host === null) return null;
  return protocol !== null ? `Network access: ${protocol}://${host}` : `Network access: ${host}`;
};

const formatFileChanges = (changes: Item['changes']): string | null => {
  if (!Array.isArray(changes) || changes.length === 0) return null;
  return changes
    .map((change) => {
      const kind = change.kind?.type;
      const movePath = change.kind?.move_path;
      const target =
        typeof movePath === 'string' && movePath.length > 0
          ? `${change.path} → ${movePath}`
          : change.path;
      const header = kind ? `[${kind}] ${target}` : target;
      return change.diff ? `${header}\n${change.diff}` : header;
    })
    .join('\n\n');
};

/** Maps a Codex blocking approval server request to a `WorkerApprovalInteraction`. */
export const mapCodexApprovalRequest = (
  requestId: string,
  method: string,
  params: unknown,
  fileChanges?: Item['changes'],
  nowMs = Date.now(),
): WorkerApprovalInteraction => {
  const rec = isRecord(params) ? params : {};
  const isCommand = method === 'item/commandExecution/requestApproval';
  const isFileChange = method === 'item/fileChange/requestApproval';
  const isWriteStdin = isCommand && rec['kind'] === 'writeStdin';
  const toolName = isCommand ? 'commandExecution' : isFileChange ? 'fileChange' : 'permissions';
  const command =
    typeof rec['command'] === 'string'
      ? rec['command']
      : Array.isArray(rec['command'])
        ? rec['command'].map(String).join(' ')
        : null;
  const cwd = typeof rec['cwd'] === 'string' ? rec['cwd'] : null;
  const reason = typeof rec['reason'] === 'string' ? rec['reason'] : null;
  const networkSummary = isCommand
    ? formatNetworkApprovalContext(rec['networkApprovalContext'])
    : null;
  const grantRoot =
    isFileChange && typeof rec['grantRoot'] === 'string' && rec['grantRoot'].length > 0
      ? `Allow writes under: ${rec['grantRoot']}`
      : null;
  const changesSummary = isFileChange ? formatFileChanges(fileChanges) : null;
  const permissionsSummary =
    toolName === 'permissions' && isRecord(rec['permissions'])
      ? JSON.stringify(rec['permissions'], null, 2)
      : null;
  const detail =
    [reason, networkSummary, grantRoot, changesSummary, permissionsSummary]
      .filter((s): s is string => s !== null && s.length > 0)
      .join('\n\n') || null;
  const options: Array<ApprovalOption> = [
    { id: 'accept', label: 'Allow once', kind: 'allow_once', shortcutDigit: 1 },
    { id: 'acceptForSession', label: 'Always allow', kind: 'allow_always', shortcutDigit: 2 },
    { id: 'decline', label: 'Deny', kind: 'deny', shortcutDigit: 3 },
  ];
  return {
    kind: 'approval',
    requestId,
    toolName,
    title: isWriteStdin
      ? 'Codex wants to send input to a running command'
      : isCommand
        ? 'Codex wants to run a command'
        : isFileChange
          ? 'Codex wants to edit files'
          : 'Codex requests additional permissions',
    command,
    cwd,
    detail,
    options,
    requestedAt: nowMs,
  };
};

/** Maps a Codex blocking `item/tool/requestUserInput` server request to a `WorkerQuestionInteraction`. */
export const mapCodexBlockingQuestion = (
  requestId: string,
  params: unknown,
  nowMs = Date.now(),
): WorkerQuestionInteraction => {
  const rec = isRecord(params) ? params : {};
  const toolUseId = typeof rec['itemId'] === 'string' ? rec['itemId'] : null;
  const rawQuestions = Array.isArray(rec['questions']) ? rec['questions'] : [];
  const questions: Array<QuestionItem> = rawQuestions.map((raw, idx) => {
    const q = isRecord(raw) ? raw : {};
    const id = typeof q['id'] === 'string' ? q['id'] : `q${idx + 1}`;
    const header =
      typeof q['header'] === 'string' && q['header'].length > 0 ? q['header'] : `Q${idx + 1}`;
    const question = typeof q['question'] === 'string' ? q['question'] : `Question ${idx + 1}`;
    const rawOptions = Array.isArray(q['options']) ? q['options'] : [];
    const options: Array<QuestionOption> = rawOptions.map((opt, oIdx) => {
      const o = isRecord(opt) ? opt : {};
      const label = typeof o['label'] === 'string' ? o['label'] : `Option ${oIdx + 1}`;
      const description = typeof o['description'] === 'string' ? o['description'] : null;
      return { id: label, ...recommendedOptionLabel(label), description };
    });
    return {
      id,
      tabLabel: header,
      question,
      multiSelect: false,
      allowCustomAnswer: q['isOther'] === true || options.length === 0,
      isSecret: q['isSecret'] === true,
      options,
    };
  });
  return {
    kind: 'question',
    requestId,
    toolUseId,
    title: questions[0]?.tabLabel ?? 'Codex has a question',
    questions,
    requestedAt: nowMs,
  };
};

interface PendingBlockingServerRequest {
  readonly kind: 'approval' | 'question';
  readonly method: string;
  readonly requestedPermissions?: unknown;
  readonly respond: (reply: ServerRequestReply) => Effect.Effect<void>;
}

/** The request that opens the worker's thread: a new one, or the stored one without a model. */
export const threadRequest = (
  options: ConnectOptions,
  worker: WorkerConnection,
): readonly [method: string, params: Readonly<Record<string, unknown>>] => {
  const config = options.thread?.config;
  const withConfig = config === undefined ? {} : { config };
  const source = options.thread?.sessionStartSource;
  return worker.resume === undefined
    ? [
        'thread/start',
        {
          cwd: worker.cwd,
          ...(options.model === undefined ? {} : { model: options.model }),
          ...approvals,
          ...withConfig,
          ...(source === undefined ? {} : { sessionStartSource: source }),
        },
      ]
    : ['thread/resume', { threadId: worker.resume, cwd: worker.cwd, ...approvals, ...withConfig }];
};

/**
 * One message as `turn/start`: it starts a turn when the thread is idle and joins the running one
 * otherwise. Codex echoes `clientUserMessageId` when the turn takes the message in.
 */
export const turnStartParams = (
  threadId: string,
  message: InternalMessage,
  effort: string | undefined,
) => ({
  threadId,
  input: [{ type: 'text', text: message.text, text_elements: [] }],
  clientUserMessageId: message.id,
  ...(effort === undefined ? {} : { effort }),
  // Without a summary requested, Codex reports a reasoning item only when it ends, so a thinking
  // stretch could not be marked at its start. The summary text itself is not used.
  summary: 'concise',
});

/**
 * Sends one message. A running turn that cannot be steered (a review or compaction) holds it until
 * the next main-thread turn completes, then it is sent once more. Any other refusal, or a second
 * one, is a fault: a dropped message would leave the session waiting for its `Consumed`.
 *
 * A process that ends before replying is not this side's to report: sending stops for good, and
 * the notifications report `CodexExited` once every frame received before the end is processed.
 * Failing here would interrupt them and lose those frames.
 */
const sendMessage = (
  rpc: Rpc,
  completions: PubSub.PubSub<void>,
  params: ReturnType<typeof turnStartParams>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      // Subscribed before sending, so the completion that ends the refusing turn is not missed.
      const completed = yield* PubSub.subscribe(completions);
      const start = rpc.request('turn/start', params);
      yield* start.pipe(
        Effect.catchIf(isNotSteerable, () => PubSub.take(completed).pipe(Effect.andThen(start))),
      );
    }),
  ).pipe(
    Effect.catchTag('RpcClosed', () => Effect.never),
    Effect.mapError((_: RpcFailure) => new ToolFault({ reason: 'CodexMessageRejected' })),
  );

const isWorkerEvent = (output: TrackerOutput): output is WorkerEvent =>
  output._tag !== 'MainTurnCompleted';

/**
 * Notifications through the turn tracker, in order. A failure of `notifications` fails the stream
 * after every earlier notification is processed. Each main-thread turn completion is published to
 * `completions`, where a held message waits.
 */
export const runTracker = (
  notifications: Stream.Stream<Notification, ToolFault>,
  initial: TurnState,
  completions: PubSub.PubSub<void>,
): Stream.Stream<WorkerEvent, ToolFault> =>
  Stream.suspend(() => {
    let state = initial;
    return notifications.pipe(
      Stream.mapEffect((notification) => {
        const [next, outputs] = step(state, notification);
        state = next;
        const completed = outputs.some((output) => output._tag === 'MainTurnCompleted');
        return (completed ? PubSub.publish(completions, undefined) : Effect.void).pipe(
          Effect.as(outputs.filter(isWorkerEvent)),
        );
      }),
      Stream.flattenIterable,
    );
  });

/**
 * One worker process for as long as the stream is consumed: `initialize`, then `thread/start` (a
 * new thread, reported with `SessionStarted`) or `thread/resume`, then `input` as `turn/start`s, one
 * at a time and in order. Failing to start is `CodexStartup`; the end of the process is
 * `CodexExited`; a refused message is `CodexMessageRejected`. Interruption is teardown and records
 * nothing; the scope's release closes the process's stdin.
 */
export const connectWith =
  (open: OpenTransport, options: ConnectOptions) =>
  (worker: WorkerConnection, input: Stream.Stream<InternalMessage>): LiveConnection => {
    const blockingRequests = new Map<string, PendingBlockingServerRequest>();
    const fileChangesByItemId = new Map<string, Item['changes']>();
    let sideQueue: Queue.Queue<WorkerEvent, Cause.Done> | undefined;

    const emitSideEvent = (event: WorkerEvent): Effect.Effect<void> =>
      sideQueue === undefined ? Effect.void : Queue.offer(sideQueue, event).pipe(Effect.asVoid);

    const onServerRequest = (req: ServerRequest): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const requestId = String(req.id);
        if (interactiveApprovalMethods.has(req.method)) {
          const rec = isRecord(req.params) ? req.params : {};
          const itemId = typeof rec['itemId'] === 'string' ? rec['itemId'] : undefined;
          const fileChanges = itemId !== undefined ? fileChangesByItemId.get(itemId) : undefined;
          const interaction = mapCodexApprovalRequest(
            requestId,
            req.method,
            req.params,
            fileChanges,
          );
          blockingRequests.set(requestId, {
            kind: 'approval',
            method: req.method,
            ...(req.method === 'item/permissions/requestApproval'
              ? { requestedPermissions: isRecord(rec['permissions']) ? rec['permissions'] : {} }
              : {}),
            respond: req.respond,
          });
          yield* emitSideEvent({ _tag: 'InteractionRequested', interaction });
          return true;
        }
        if (req.method === 'item/tool/requestUserInput') {
          const interaction = mapCodexBlockingQuestion(requestId, req.params);
          blockingRequests.set(requestId, {
            kind: 'question',
            method: req.method,
            respond: req.respond,
          });
          yield* emitSideEvent({ _tag: 'InteractionRequested', interaction });
          return true;
        }
        return false;
      });

    const events = Stream.unwrap(
      Effect.gen(function* () {
        const sideEvents = yield* Queue.unbounded<WorkerEvent, Cause.Done>();
        sideQueue = sideEvents;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            blockingRequests.clear();
            fileChangesByItemId.clear();
            sideQueue = undefined;
          }).pipe(Effect.andThen(Queue.end(sideEvents)), Effect.asVoid),
        );

        const startup = () => new ToolFault({ reason: 'CodexStartup' });
        const transport = yield* open.pipe(Effect.mapError(startup));
        const onNotification = (notification: Notification): Effect.Effect<void> => {
          const frame = frameOf(notification.method, notification.params);
          if (frame?._tag === 'ItemStarted' && frame.item.type === 'fileChange') {
            fileChangesByItemId.set(frame.item.id, frame.item.changes);
          } else if (frame?._tag === 'ItemCompleted' && frame.item.type === 'fileChange') {
            fileChangesByItemId.delete(frame.item.id);
          }
          return Effect.void;
        };
        const rpc = yield* makeRpc(transport, { onServerRequest, onNotification });
        // Registered after `open` and `makeRpc` so LIFO teardown declines open requests while the
        // transport is still writable.
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            const pending = [...blockingRequests.values()];
            blockingRequests.clear();
            for (const req of pending) {
              yield* req
                .respond(
                  req.method === 'item/permissions/requestApproval'
                    ? { result: { permissions: {}, scope: 'turn' } }
                    : declineReply(req.method),
                )
                .pipe(Effect.catch(() => Effect.void));
            }
          }),
        );
        const [method, params] = threadRequest(options, worker);
        const { thread } = yield* initialize(rpc).pipe(
          Effect.andThen(rpc.request(method, params)),
          Effect.flatMap(Schema.decodeUnknownEffect(ThreadResponse)),
          Effect.mapError(startup),
        );
        const completions = yield* PubSub.unbounded<void>();
        // Starts only now: nothing is sent before the thread ID is known.
        const sending = Stream.fromEffect(
          Stream.runForEach(input, (message) =>
            sendMessage(rpc, completions, turnStartParams(thread.id, message, options.effort)),
          ),
        ).pipe(Stream.drain);
        const exited = new ToolFault({ reason: 'CodexExited' });
        const notifications = rpc.notifications.pipe(
          Stream.tap((notification) => {
            const frame = frameOf(notification.method, notification.params);
            if (frame?._tag !== 'ServerRequestResolved') return Effect.void;
            if (!blockingRequests.delete(frame.requestId)) return Effect.void;
            return emitSideEvent({ _tag: 'InteractionResolved', requestId: frame.requestId });
          }),
          Stream.concat(Stream.fail(exited)),
        );
        const frames = Stream.merge(notifications, sending);
        const started: Stream.Stream<WorkerEvent> =
          worker.resume === undefined
            ? Stream.make({ _tag: 'SessionStarted', sessionId: thread.id })
            : Stream.empty;
        const tracked = Stream.concat(
          started,
          runTracker(frames, initialTurnState(thread.id), completions),
        );
        return Stream.merge(tracked, Stream.fromQueue(sideEvents));
      }),
    );

    const respondToPrompt = (
      requestId: string,
      response: WorkerInteractionResponse,
    ): Effect.Effect<void, InteractionError | ToolFault> =>
      Effect.gen(function* () {
        const blocking = blockingRequests.get(requestId);
        if (blocking === undefined) {
          return yield* Effect.fail(new InteractionError({ reason: 'StaleRequest' }));
        }
        if (response.kind !== blocking.kind) {
          return yield* Effect.fail(new InteractionError({ reason: 'InvalidResponse' }));
        }
        if (response.kind === 'approval') {
          if (
            response.optionId !== 'accept' &&
            response.optionId !== 'acceptForSession' &&
            response.optionId !== 'decline'
          ) {
            return yield* Effect.fail(new InteractionError({ reason: 'InvalidResponse' }));
          }
          blockingRequests.delete(requestId);
          if (blocking.method === 'item/permissions/requestApproval') {
            const granted =
              response.optionId === 'accept' || response.optionId === 'acceptForSession';
            const scope = response.optionId === 'acceptForSession' ? 'session' : 'turn';
            yield* blocking.respond({
              result: {
                permissions: granted ? stripNullFields(blocking.requestedPermissions ?? {}) : {},
                scope,
              },
            });
          } else {
            yield* blocking.respond({ result: { decision: response.optionId } });
          }
          yield* emitSideEvent({ _tag: 'InteractionResolved', requestId });
          return;
        }

        blockingRequests.delete(requestId);
        const answersObj: Record<string, { readonly answers: ReadonlyArray<string> }> = {};
        if (!response.cancelled) {
          for (const [k, v] of Object.entries(response.answers)) {
            answersObj[k] = { answers: v };
          }
        }
        yield* blocking.respond({ result: { answers: answersObj } });
        yield* emitSideEvent({ _tag: 'InteractionResolved', requestId });
      });

    return { events, respondToPrompt };
  };
