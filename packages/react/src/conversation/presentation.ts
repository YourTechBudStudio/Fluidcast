import { absurd } from 'effect/Function';

import type { TransportError } from '@yourtechbudstudio/fluidcast-client';
import type { Execution, ExecutionId } from '@yourtechbudstudio/fluidcast-harness/protocol';
import { forwardErrorParts, forwardToolName } from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import type { AskCommand, AskInput } from '@yourtechbudstudio/fluidcast-tool-ask/schema';
import type { ShowInput } from '@yourtechbudstudio/fluidcast-tool-show/schema';

import type { PlaybackFailure, PlaybackStatus, SubtitleLine } from '../playback';
import type { AskCardState, Correction } from '../tools';
import type { VisualState } from '../visuals';
import type { Action, Connection, ConversationView, Speaker } from './model';
import {
  answerFor,
  askOf,
  findCall,
  forwardResultOf,
  forwardThinkingSince,
  isForward,
  latestShowHandle,
  openAsk,
  pendingAnswer,
  showOf,
  toolErrorOf,
  turnBoundary,
} from './tools';

/**
 * The moment the player is in. One value decides the status copy, the composer, the visual and part of the subtitle, so
 * those can never disagree.
 */
export type Moment =
  | 'ready'
  | 'connecting'
  | 'reconnecting'
  | 'superseded'
  | 'held'
  | 'audioFailed'
  | 'generationFailed'
  | 'halted'
  | 'speaking'
  | 'asking'
  | 'thinking'
  | 'waiting'
  | 'fresh'
  | 'complete'
  | 'interrupted';

/**
 * A failure the status line explains by its cause, so the listener learns what went wrong rather than only that
 * something did:
 * - `audioMissing`: the line is no longer in the conversation (`SpeechNotFound`);
 * - `voiceFailed`: the speech provider could not voice the line (`SpeechError`);
 * - `audioUnreachable` / `sendUnreachable`: the backend could not be reached;
 * - `audioUnplayable`: the browser could not play a clip it had fully received;
 * - `audioStreamFailed`: a streamed clip failed, and the browser does not say whether the network, the backend or
 *   the clip was at fault;
 * - `serverFailed`: the backend failed while handling the request;
 * - `outOfSync`: the backend could not accept the request, or replied outside the protocol.
 */
export type FailureStatus =
  | 'audioMissing'
  | 'voiceFailed'
  | 'audioUnreachable'
  | 'audioUnplayable'
  | 'audioStreamFailed'
  | 'sendUnreachable'
  | 'serverFailed'
  | 'outOfSync';

/**
 * What the status line speaks to: the moment, with an audio failure refined to its cause, or a command that could
 * not reach the backend. A failed send changes nothing else, because the conversation did not change; connection
 * moments still take priority. One refinement only changes the copy: `askingText`, `asking` for a question answered
 * in the listener's own words.
 */
export type StatusMoment =
  | Exclude<Moment, 'audioFailed'>
  | FailureStatus
  | 'askingText'
  | PausedStatus;

/**
 * What only a pause shows: `paused` for a selected line held silent; `workerFinished` and `resultsReady` when the pause
 * alone holds back finished outcomes (the worker's, or another tool's), which Play or a message submits.
 */
export type PausedStatus = 'paused' | 'workerFinished' | 'resultsReady';

const ERROR_MOMENTS = [
  'generationFailed',
  'halted',
  'audioMissing',
  'voiceFailed',
  'audioUnreachable',
  'audioUnplayable',
  'audioStreamFailed',
  'sendUnreachable',
  'serverFailed',
  'outOfSync',
] as const satisfies ReadonlyArray<StatusMoment>;

/** The moments whose status line reports a failure. */
export type ErrorMoment = (typeof ERROR_MOMENTS)[number];

const ERRORS: ReadonlySet<StatusMoment> = new Set(ERROR_MOMENTS);

/** Whether the status line reports a failure: its line reads red. */
export const isErrorMoment = (moment: StatusMoment): moment is ErrorMoment => ERRORS.has(moment);

const MUST_SHOW: ReadonlySet<StatusMoment> = new Set<StatusMoment>([
  'paused',
  'workerFinished',
  'resultsReady',
  'held',
  'superseded',
  'connecting',
  'reconnecting',
]);

/**
 * Whether the status line must be shown, even while the worker strip has activity to show: a failure, a pause outcome
 * or a held line the listener must act on, or a conversation that is not live or not this tab's.
 */
export const statusLineMustShow = (moment: StatusMoment): boolean =>
  isErrorMoment(moment) || MUST_SHOW.has(moment);

/**
 * Which controls the composer offers. `redirect` and `redirectClip` are `busy` and `retryClip` that still take a
 * message, which interrupts first: the player offers them while a worker prompt is open.
 */
export type ComposerMode =
  | 'compose'
  | 'busy'
  | 'redirect'
  | 'retry'
  | 'retryClip'
  | 'redirectClip'
  | 'offline';

export type TimelineRow =
  /**
   * A message the listener sent. A submitted preloaded start's message keeps the label of the context or answered
   * call sent with it; that call and its result make no rows of their own, since nothing was forwarded.
   */
  | {
      readonly kind: 'user';
      readonly id: string;
      readonly text: string;
      readonly contextLabel: string | null;
    }
  /**
   * A preloaded start waiting for Tap to start: its message, and the label of the context or answered call sent with
   * it. Their text is for the model only. After the tap, the message is an ordinary `user` row with the same ID.
   */
  | {
      readonly kind: 'preloaded';
      readonly id: string;
      readonly text: string;
      readonly contextLabel: string | null;
    }
  | {
      readonly kind: 'speak';
      readonly id: string;
      readonly speaker: Speaker;
      readonly tone: number;
      readonly text: string;
      /** Same speaker as the previous row: drawn as a continuation. */
      readonly continued: boolean;
      /** The next action interrupted this line while it played. */
      readonly interrupted: boolean;
      /** Set on the line at the cursor. */
      readonly now: 'playing' | 'paused' | 'audioFailed' | 'held' | 'queued' | null;
    }
  /** `speech`: a playing line was cut. `wait`: the listener cut in while nothing played. */
  | { readonly kind: 'interrupted'; readonly id: string; readonly during: 'speech' | 'wait' }
  | { readonly kind: 'failed'; readonly id: string; readonly tag: string; readonly message: string }
  | {
      readonly kind: 'show';
      readonly id: string;
      readonly handle: string;
      readonly input: ShowInput;
      /** Why it did not render, once its error is known (submitted or pending). */
      readonly failure: string | null;
      /** The previous Show failed, and this one replaced it. */
      readonly corrects: boolean;
    }
  | {
      readonly kind: 'ask';
      readonly id: string;
      readonly handle: string;
      readonly input: AskInput;
      readonly answer: AskCommand | null;
      readonly state: AskCardState;
    }
  | {
      /** A tool call that is valid for no tool: its error goes back to the model. */
      readonly kind: 'invalidCall';
      readonly id: string;
      readonly handle: string;
      readonly tool: string;
      readonly error: string | null;
      /**
       * `sent` once the model has read the error; `pending` while it waits to be submitted; `null` before the cursor
       * reaches the call, and for a pending error after a halt, because nothing is submitted after a halt.
       */
      readonly correction: Correction;
    }
  | {
      /** The listener's words forwarded to the worker. */
      readonly kind: 'forward';
      readonly id: string;
      readonly handle: string;
      /**
       * `working` while an open execution holds the call; `answered` or `failed` once an outcome that includes it is
       * known (submitted or pending); `null` otherwise, for example after a halt.
       */
      readonly state: 'working' | 'answered' | 'failed' | null;
      /** The call joined the busy worker's execution, so it steered the current work. */
      readonly joined: boolean;
      /** The other calls the same execution or outcome answers. */
      readonly together: readonly string[];
    }
  | {
      /** What the model read back from the worker, at the position in the log where it read it. */
      readonly kind: 'forwardResult';
      readonly id: string;
      readonly handles: readonly string[];
      readonly outcome:
        | { readonly _tag: 'result'; readonly messages: readonly string[] }
        | { readonly _tag: 'error'; readonly error: string; readonly written: string | null };
    }
  /** The worker's progress, as the model read it. */
  | { readonly kind: 'progress'; readonly id: string; readonly text: string }
  | { readonly kind: 'faulted'; readonly id: string; readonly message: string }
  | { readonly kind: 'pending'; readonly label: string };

/**
 * The question in place of the composer: `open` while its execution waits for an answer; `sent` while the answer
 * waits for narration or the continuation to take it to the model.
 */
export type AskPresence =
  | { readonly mode: 'open'; readonly execution: Execution; readonly input: AskInput }
  | {
      readonly mode: 'sent';
      readonly handle: string;
      readonly input: AskInput;
      readonly answer: AskCommand;
    };

/**
 * Back, Play/Pause and Forward. Each is available only with a connection, and only when the
 * Harness says it does something now (`view.controls`). The middle button `shows` Play or Pause and says what pressing
 * it `does`: `null` while unavailable; `resume` is the local gesture for audio the browser held, not a session command.
 */
export interface TransportState {
  readonly back: boolean;
  readonly forward: boolean;
  readonly middle: {
    readonly shows: 'play' | 'pause';
    readonly does: 'play' | 'pause' | 'resume' | null;
  };
}

export interface Presentation {
  readonly moment: Moment;
  readonly status: StatusMoment;
  /**
   * The session is paused (`view.paused`): orthogonal to the moment. The status line leads with it, except where a
   * failure or the connection speaks first.
   */
  readonly paused: boolean;
  readonly composer: ComposerMode;
  readonly visual: VisualState;
  /** Playback waits for a gesture; the visual dims. */
  readonly held: boolean;
  readonly subtitle: SubtitleLine | null;
  readonly timeline: readonly TimelineRow[];
  readonly ask: AskPresence | null;
  /**
   * Esc and Interrupt act: something is playing or on its way, or a question is open. Interrupting an
   * open question closes it unanswered, as the Ask card's Interrupt does.
   */
  readonly interruptible: boolean;
  readonly transport: TransportState;
  /** Why a tool halted the conversation, if one did. */
  readonly fault: string | null;
  /** The Show the Show button opens, if there has been one. */
  readonly latestShow: string | null;
  /**
   * When the open Forward execution started (epoch milliseconds), whatever the moment, so the status line (while
   * thinking) and the worker strip count the whole time the worker has been busy; `null` when none is open.
   */
  readonly forwardSince: number | null;
}

const lastIndexWhere = <A>(items: readonly A[], f: (a: A) => boolean) => {
  for (let i = items.length - 1; i >= 0; i--) if (f(items[i]!)) return i;
  return -1;
};

const isSpeak = (action: Action): action is Extract<Action, { type: 'speak' }> =>
  action.type === 'speak';

/** Whether the action at `index` is a line an interrupt cut while it played. */
const cutAt = (view: ConversationView, index: number) => {
  const next = view.actions[index + 1];
  return next?.type === 'interrupted' && next.during === 'speech';
};

/** Where the presented speak sits in the view; the end when nothing is presented. */
const presentedIndex = (view: ConversationView) =>
  view.presented
    ? view.actions.findIndex((action) => action.id === view.presented!.id)
    : view.actions.length;

/**
 * Playback status only counts for the speak being presented: at the cursor, or at the replay position after Back. A
 * status for any other action, such as a late failure for a line that was interrupted, is stale and ignored by
 * identity (ADR 0001).
 */
function playbackAtPresented(
  view: ConversationView,
  playback: PlaybackStatus,
): PlaybackStatus['kind'] {
  if (playback.kind === 'idle' || view.phase !== 'speaking') return 'idle';
  return view.presented?.id === playback.actionId ? playback.kind : 'idle';
}

export function momentOf(
  view: ConversationView,
  connection: Connection,
  playback: PlaybackStatus,
): Moment {
  if (connection !== 'connected') return connection;
  const presented = playbackAtPresented(view, playback);
  if (presented === 'held') return 'held';
  if (presented === 'failed') return 'audioFailed';
  switch (view.phase) {
    // A preloaded start waits for Tap to start.
    case 'ready':
      return 'ready';
    case 'generationFailed':
      return 'generationFailed';
    // A tool fault stopped the conversation for good.
    case 'halted':
      return 'halted';
    case 'speaking':
      return 'speaking';
    // A blocking tool holds the turn for the listener.
    case 'waiting':
      return 'asking';
    case 'working':
      // While the worker runs, the system is thinking, whatever else goes on around it.
      if (view.executions.some((execution) => execution.tool === forwardToolName))
        return 'thinking';
      // A continuation starts a new model turn too: until it speaks, the model is thinking.
      return view.actions.slice(turnBoundary(view) + 1).some(isSpeak) ? 'waiting' : 'thinking';
    case 'idle': {
      const last = view.actions.at(-1);
      if (!last) return 'fresh';
      return last.type === 'interrupted' ? 'interrupted' : 'complete';
    }
  }
}

const COMPOSER: Record<Moment, ComposerMode> = {
  ready: 'offline',
  connecting: 'offline',
  reconnecting: 'offline',
  superseded: 'offline',
  held: 'busy',
  audioFailed: 'retryClip',
  generationFailed: 'retry',
  halted: 'offline',
  speaking: 'busy',
  asking: 'busy',
  thinking: 'busy',
  waiting: 'busy',
  fresh: 'compose',
  complete: 'compose',
  interrupted: 'compose',
};

const VISUAL: Record<Moment, VisualState> = {
  ready: 'idle',
  connecting: 'offline',
  reconnecting: 'offline',
  superseded: 'offline',
  held: 'speaking',
  audioFailed: 'error',
  generationFailed: 'error',
  halted: 'error',
  speaking: 'speaking',
  asking: 'idle',
  thinking: 'thinking',
  waiting: 'thinking',
  fresh: 'idle',
  complete: 'idle',
  interrupted: 'idle',
};

/** Speaker accent tones, in configuration order. */
export const SPEAKER_TONES = ['blue', 'green', 'amber', 'violet'] as const;

function speakerOf(view: ConversationView, id: string): { speaker: Speaker; tone: number } {
  const index = view.speakers.findIndex((s) => s.id === id);
  return {
    speaker: view.speakers[index] ?? { id, name: id },
    tone: Math.max(0, index) % SPEAKER_TONES.length,
  };
}

function yourLine(view: ConversationView): SubtitleLine | null {
  const lastUser = view.actions.findLast((a) => a.type === 'user_message');
  return lastUser ? { key: lastUser.id, text: lastUser.text, tone: 'you', label: 'You' } : null;
}

function subtitleOf(
  view: ConversationView,
  moment: Moment,
  playback: PlaybackStatus,
): SubtitleLine | null {
  const multi = view.speakers.length > 1;
  const line = (
    action: Extract<Action, { type: 'speak' }>,
    tone: SubtitleLine['tone'],
    interrupted = false,
  ): SubtitleLine => ({
    key: action.id,
    text: action.text,
    tone,
    interrupted,
    ...(multi ? { label: speakerOf(view, action.speaker).speaker.name } : {}),
  });
  const lastSpeakIndex = lastIndexWhere(view.actions, isSpeak);
  const lastSpeak = view.actions[lastSpeakIndex] as Extract<Action, { type: 'speak' }> | undefined;
  const presented = view.presented;

  // While paused the selected line shows at once, whatever its audio is doing: before any clip, held by the browser or
  // failed. The status line and the composer still say what holds it and how to recover.
  if (
    presented &&
    view.paused &&
    (moment === 'speaking' || moment === 'held' || moment === 'audioFailed')
  ) {
    const selected = line(presented, 'current');
    return { ...selected, label: selected.label ? `Paused · ${selected.label}` : 'Paused' };
  }

  switch (moment) {
    case 'connecting':
    case 'superseded':
    case 'held':
    case 'fresh':
      return null;
    case 'ready': {
      // The preloaded message, under Tap to start. After the tap, your just-sent message takes over.
      const message = view.start?.message;
      return message
        ? {
            key: `preloaded:${message.id}`,
            text: `“${message.text}”`,
            tone: 'you',
            label: 'Preloaded · Tap to start says',
          }
        : null;
    }
    case 'speaking': {
      // The presented line shows at once, however it was reached: playing on, Back, Next or Play. Until its audio
      // starts it is `loading`, so the subtitle never shows a line other than the one about to be heard.
      if (presented)
        return line(
          presented,
          playbackAtPresented(view, playback) === 'idle' ? 'loading' : 'current',
        );
      // Nothing presented yet: the last line of this turn stays, or your own message if none has played.
      const before = view.actions.slice(0, presentedIndex(view));
      const turnStart = lastIndexWhere(before, (a) => a.type === 'user_message');
      const earlier = before.slice(turnStart + 1).findLast(isSpeak);
      return earlier ? line(earlier, 'current') : yourLine(view);
    }
    case 'thinking': {
      // A line said in this turn (while the worker runs) stays, dimmed. Otherwise thinking about your message shows it,
      // and thinking about a tool's outcome keeps the last line.
      const boundary = turnBoundary(view);
      if (lastSpeakIndex > boundary && lastSpeak) return line(lastSpeak, 'dim');
      return view.actions[boundary]?.type === 'user_message'
        ? yourLine(view)
        : lastSpeak
          ? line(lastSpeak, 'dim')
          : null;
    }
    case 'waiting':
      return lastSpeak ? line(lastSpeak, 'current') : null;
    // The line whose clip failed, which Retry clip plays, even when later lines are already buffered or it was replayed.
    case 'audioFailed':
      return presented ? line(presented, 'dim') : lastSpeak ? line(lastSpeak, 'dim') : null;
    case 'interrupted':
      return lastSpeak ? line(lastSpeak, 'dim', cutAt(view, lastSpeakIndex)) : null;
    default:
      return lastSpeak ? line(lastSpeak, 'dim') : null;
  }
}

function askStateOf(
  view: ConversationView,
  handle: string,
  answer: { readonly pending: boolean } | undefined,
): AskCardState {
  if (answer) return answer.pending ? 'pending' : 'answered';
  return view.executions.some((e) => e.handles.includes(handle)) ? 'live' : 'unanswered';
}

type Outcome = Extract<Action, { type: 'tool_result' | 'tool_errored' }>;

/** Where a forward call stands, and which other calls share its execution or outcome. */
function forwardStateOf(
  view: ConversationView,
  handle: string,
): Pick<Extract<TimelineRow, { kind: 'forward' }>, 'state' | 'joined' | 'together'> {
  const holds = (group: { readonly handles: readonly string[] }) => group.handles.includes(handle);
  const execution = view.executions.find(holds);
  const outcome = [...view.actions, ...view.pendingResults].find(
    (action): action is Outcome =>
      (action.type === 'tool_result' || action.type === 'tool_errored') && holds(action),
  );
  const state = execution
    ? 'working'
    : outcome?.type === 'tool_result'
      ? 'answered'
      : outcome?.type === 'tool_errored'
        ? 'failed'
        : null;
  const handles = (execution ?? outcome)?.handles ?? [handle];
  return {
    state,
    joined: handles[0] !== handle,
    together: handles.filter((other) => other !== handle),
  };
}

/** The row for a forward outcome. */
function forwardResultRowOf(
  outcome: Outcome,
): Extract<TimelineRow, { kind: 'forwardResult' }> | null {
  if (outcome.tool !== forwardToolName) return null;
  return {
    kind: 'forwardResult',
    id: outcome.id,
    handles: outcome.handles,
    outcome:
      outcome.type === 'tool_result'
        ? { _tag: 'result', messages: forwardResultOf(outcome) }
        : { _tag: 'error', ...forwardErrorParts(outcome.message) },
  };
}

function timelineOf(
  view: ConversationView,
  moment: Moment,
  playback: PlaybackStatus,
): TimelineRow[] {
  const rows: TimelineRow[] = [];
  const halted = view.phase === 'halted';
  // Whether the most recent Show so far failed, so the next one is its correction.
  let showFailed = false;
  view.actions.forEach((action, i) => {
    switch (action.type) {
      case 'user_message':
        rows.push({
          kind: 'user',
          id: action.id,
          text: action.text,
          contextLabel: action.id === view.started?.messageId ? view.started.label : null,
        });
        break;
      case 'speak': {
        const previous = view.actions[i - 1];
        const { speaker, tone } = speakerOf(view, action.speaker);
        let now: Extract<TimelineRow, { kind: 'speak' }>['now'] = null;
        if (action.id === view.presented?.id) {
          const presented = playbackAtPresented(view, playback);
          now =
            presented === 'failed'
              ? 'audioFailed'
              : presented === 'held'
                ? 'held'
                : view.paused
                  ? 'paused'
                  : presented === 'playing'
                    ? 'playing'
                    : 'queued';
        }
        rows.push({
          kind: 'speak',
          id: action.id,
          speaker,
          tone,
          text: action.text,
          continued: previous?.type === 'speak' && previous.speaker === action.speaker,
          interrupted: cutAt(view, i),
          now,
        });
        break;
      }
      case 'tool_call': {
        const show = showOf(action);
        if (show) {
          const failure = toolErrorOf(view, action.handle)?.message ?? null;
          rows.push({
            kind: 'show',
            id: action.id,
            handle: action.handle,
            input: show,
            failure,
            corrects: showFailed,
          });
          showFailed = failure !== null;
          break;
        }
        if (isForward(action)) {
          if (action.handle === view.started?.handle) break;
          rows.push({
            kind: 'forward',
            id: action.id,
            handle: action.handle,
            ...forwardStateOf(view, action.handle),
          });
          break;
        }
        const ask = askOf(action);
        if (ask) {
          const answer = answerFor(view, action.handle);
          rows.push({
            kind: 'ask',
            id: action.id,
            handle: action.handle,
            input: ask,
            answer: answer?.answer ?? null,
            state: askStateOf(view, action.handle, answer),
          });
          break;
        }
        const error = toolErrorOf(view, action.handle);
        rows.push({
          kind: 'invalidCall',
          id: action.id,
          handle: action.handle,
          tool: action.tool,
          error: error?.message ?? null,
          correction: error?.submitted ? 'sent' : error && !halted ? 'pending' : null,
        });
        break;
      }
      // A forward outcome has its own row where the model read it; other outcomes belong to their call's row.
      case 'tool_result':
      case 'tool_errored': {
        if (view.started?.handle != null && action.handles.includes(view.started.handle)) break;
        const row = forwardResultRowOf(action);
        if (row) rows.push(row);
        break;
      }
      case 'tool_progress': {
        // Only the Forward tool reports progress.
        if (isForward(findCall(view, action.handles[0])))
          rows.push({ kind: 'progress', id: action.id, text: action.text });
        break;
      }
      // Context and history summaries are for the model only.
      case 'context':
      case 'tool_context':
      case 'history_compaction':
        break;
      case 'tool_faulted':
        rows.push({ kind: 'faulted', id: action.id, message: action.error.message });
        break;
      case 'interrupted':
        rows.push({ kind: 'interrupted', id: action.id, during: action.during });
        break;
      case 'generation_failed':
        rows.push({
          kind: 'failed',
          id: action.id,
          tag: action.error.tag,
          message: action.error.message,
        });
        break;
      default:
        absurd(action);
    }
  });
  if (view.start !== null)
    rows.push({
      kind: 'preloaded',
      id: view.start.message.id,
      text: view.start.message.text,
      contextLabel: view.start.context?.label ?? view.start.call?.label ?? null,
    });
  if (moment === 'thinking') rows.push({ kind: 'pending', label: 'Thinking…' });
  if (moment === 'waiting') rows.push({ kind: 'pending', label: 'More on the way…' });
  return rows;
}

function transportStatus(error: TransportError, unreachable: FailureStatus): FailureStatus {
  switch (error.reason) {
    case 'Unreachable':
    case 'Closed':
      return unreachable;
    case 'ServerError':
      return 'serverFailed';
    case 'BadRequest':
    case 'Malformed':
      return 'outOfSync';
  }
}

function audioStatus(error: PlaybackFailure): FailureStatus {
  switch (error._tag) {
    case 'SpeechNotFound':
      return 'audioMissing';
    case 'SpeechError':
      return 'voiceFailed';
    case 'MediaError':
      return error.streamed ? 'audioStreamFailed' : 'audioUnplayable';
    case 'TransportError':
      return transportStatus(error, 'audioUnreachable');
  }
}

function statusOf(
  view: ConversationView,
  moment: Moment,
  held: HeldOutcomes,
  connection: Connection,
  playback: PlaybackStatus,
  sendFailure: TransportError | null,
  unresolvedShows: ReadonlySet<ExecutionId>,
): StatusMoment {
  if (connection === 'connected') {
    if (sendFailure) return transportStatus(sendFailure, 'sendUnreachable');
    // A Show report the Harness would not accept: out of sync for as long as that execution stays open.
    if (view.executions.some((e) => unresolvedShows.has(e.executionId))) return 'outOfSync';
  }
  if (held !== null) return held;
  switch (moment) {
    case 'audioFailed':
      // `audioFailed` is only ever derived from a failed playback status.
      return playback.kind === 'failed' ? audioStatus(playback.error) : 'audioUnplayable';
    case 'asking':
      return openAsk(view)?.input.kind === 'text' ? 'askingText' : 'asking';
    case 'speaking':
      return view.paused ? 'paused' : moment;
    default:
      return moment;
  }
}

type HeldOutcomes = Extract<PausedStatus, 'workerFinished' | 'resultsReady'> | null;

/**
 * Finished outcomes that only the pause holds back: nothing generates, plays or runs, and the Harness would take a
 * message now (`controls.send`). Kept progress alone never counts: it is not a finished result.
 */
function heldOutcomesOf(view: ConversationView): HeldOutcomes {
  if (
    !view.paused ||
    view.phase !== 'working' ||
    !view.controls.send ||
    view.executions.length > 0 ||
    view.pendingResults.length === 0
  )
    return null;
  return view.pendingResults.some((result) => result.tool === forwardToolName)
    ? 'workerFinished'
    : 'resultsReady';
}

/**
 * The moment the status line speaks to. While an earlier line replays, the frontier's own state stays in view when it
 * is a question, work under way or a failed generation: the replay does not end it.
 */
function standingMomentOf(
  view: ConversationView,
  moment: Moment,
  connection: Connection,
  playback: PlaybackStatus,
): Moment {
  if (moment !== 'speaking' || view.frontierPhase === 'speaking') return moment;
  const frontier = momentOf({ ...view, phase: view.frontierPhase }, connection, playback);
  return frontier === 'asking' ||
    frontier === 'thinking' ||
    frontier === 'waiting' ||
    frontier === 'generationFailed'
    ? frontier
    : moment;
}

/** What the transport buttons show and do: see `TransportState`. */
function transportOf(
  view: ConversationView,
  moment: Moment,
  connection: Connection,
): TransportState {
  const usable = connection === 'connected';
  const back = usable && view.controls.back;
  const forward = usable && view.controls.next;
  if (view.paused)
    return {
      back,
      forward,
      middle: { shows: 'play', does: usable && view.controls.play ? 'play' : null },
    };
  // Pause is offered only while something moves on its own: a line plays (a replay included, even over an open
  // question), the model thinks, or more is on the way. A silent open question or the end of the turn offers Play,
  // unavailable unless a preloaded start waits or the browser held the audio.
  if (moment === 'speaking' || moment === 'thinking' || moment === 'waiting')
    return {
      back,
      forward,
      middle: { shows: 'pause', does: usable && view.controls.pause ? 'pause' : null },
    };
  const does = !usable ? null : moment === 'held' ? 'resume' : view.controls.play ? 'play' : null;
  return { back, forward, middle: { shows: 'play', does } };
}

function askPresenceOf(view: ConversationView): AskPresence | null {
  if (view.phase === 'halted') return null;
  const open = openAsk(view);
  if (open) return { mode: 'open', ...open };
  // After an interrupt the answer goes with the next message, and after a generation failure Retry submits it: the
  // composer returns in both.
  const pending = pendingAnswer(view);
  if (
    pending &&
    (view.phase === 'speaking' || view.phase === 'waiting' || view.phase === 'working')
  )
    return { mode: 'sent', ...pending };
  return null;
}

export function present(
  view: ConversationView,
  connection: Connection,
  playback: PlaybackStatus,
  sendFailure: TransportError | null,
  unresolvedShows: ReadonlySet<ExecutionId>,
): Presentation {
  const moment = momentOf(view, connection, playback);
  const outcomes = connection === 'connected' ? heldOutcomesOf(view) : null;
  // A message both releases the pause and submits the held outcomes with it.
  const composer = outcomes !== null ? 'compose' : COMPOSER[moment];
  const status = statusOf(
    view,
    standingMomentOf(view, moment, connection, playback),
    outcomes,
    connection,
    playback,
    sendFailure,
    unresolvedShows,
  );
  const paused = view.paused && connection === 'connected';
  return {
    moment,
    status,
    paused,
    composer,
    // A paused line is quiet, and everything dims while paused.
    visual: paused && moment === 'speaking' ? 'idle' : VISUAL[moment],
    held: moment === 'held' || paused,
    subtitle: subtitleOf(view, moment, playback),
    timeline: timelineOf(view, moment, playback),
    // An answer only the pause holds gives way to the composer: a message would release it and go with the answer.
    // The transcript keeps the answer.
    ask: outcomes !== null ? null : askPresenceOf(view),
    interruptible: composer === 'busy' || composer === 'retryClip',
    transport: transportOf(view, moment, connection),
    fault: view.actions.findLast((a) => a.type === 'tool_faulted')?.error.message ?? null,
    latestShow: latestShowHandle(view) ?? null,
    forwardSince: forwardThinkingSince(view) ?? null,
  };
}
