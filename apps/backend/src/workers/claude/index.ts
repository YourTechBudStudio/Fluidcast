/// <reference types="node" />
/**
 * The reference backend's Claude Code live worker, over `@anthropic-ai/claude-agent-sdk`.
 */
import {
  getSessionInfo,
  getSessionMessages,
  getSubagentMessages,
  listSubagents,
  query,
  type EffortLevel,
  type PermissionMode,
} from '@anthropic-ai/claude-agent-sdk';
import { Effect, type Scope } from 'effect';

import type { Worker } from '@yourtechbudstudio/fluidcast-tool-agent';
import { modifierName, type Modifier } from '@yourtechbudstudio/fluidcast-tool-agent/schema';

import { makeLiveWorker } from '../live.ts';
import type { WorkerSetupError } from '../shared.ts';
import { attachWith, type SessionStore } from './attach.ts';
import { connectWith, type ConnectOptions } from './connect.ts';
import { listSkillsWith } from './skills.ts';

export interface ClaudeWorkerOptions {
  /** Where a new worker runs. A resumed worker runs in its session's recorded directory. */
  readonly cwd: string;
  /**
   * The installed `claude` executable, as an absolute path (the SDK checks it exists). Required: the
   * worker never runs the SDK's bundled Claude Code.
   */
  readonly executable: string;
  /** Stored Claude session ID to resume; omit for a new session. */
  readonly sessionId?: string;
  readonly model?: string;
  readonly effort?: EffortLevel;
  /** Default `'default'`. */
  readonly permissionMode?: PermissionMode;
  /** The worker process environment. Default `process.env`. The SDK replaces, never merges. */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /**
   * A settings file passed to this worker's query only, for per-invocation host instrumentation
   * (e.g. hooks that report the session to the host) without touching user or project settings.
   * Default: none.
   */
  readonly settings?: string;
}

/** One skill or command per message, for now: chaining several is not supported. */
const maxModifiers = 1;

/**
 * Claude Code recognises a command or skill only at the start of a message, as `/name <prompt>`:
 * the modifier receives the whole prompt as its arguments.
 */
export const composeClaudeMessage = (
  prompt: string,
  modifiers: ReadonlyArray<Modifier>,
): string => {
  const [modifier] = modifiers;
  if (modifier === undefined) return prompt;
  if (modifiers.length > maxModifiers) {
    throw new Error(`Claude Code takes at most ${maxModifiers} modifier, got ${modifiers.length}`);
  }
  if (!modifierName.test(modifier.name)) throw new Error('Invalid Claude Code modifier name');
  // No space before an empty prompt or one that starts on a new line.
  const separator = /^(\s|$)/.test(prompt) ? '' : ' ';
  return `/${modifier.name}${separator}${prompt}`;
};

const defaultStore: SessionStore = {
  getSessionInfo,
  getSessionMessages,
  listSubagents,
  getSubagentMessages,
};

/**
 * Creates a scoped live Claude Code `Worker`. When `options.sessionId` is set, reads the stored
 * session's recorded directory and history up front (failing with `WorkerSetupError` if missing or
 * unreadable). Spawns the underlying Claude Code query lazily on first `send()` in the worker's
 * scope.
 */
export const claudeWorker = (
  options: ClaudeWorkerOptions,
): Effect.Effect<Worker, WorkerSetupError, Scope.Scope> =>
  Effect.gen(function* () {
    const connectOptions: ConnectOptions = {
      executable: options.executable,
      model: options.model,
      effort: options.effort,
      permissionMode: options.permissionMode,
      environment: options.environment ?? process.env,
      settings: options.settings,
    };
    const attached =
      options.sessionId === undefined
        ? { cwd: options.cwd, history: [] }
        : yield* attachWith(defaultStore, options.cwd)(options.sessionId);
    return yield* makeLiveWorker({
      sessionId: options.sessionId ?? null,
      history: attached.history,
      composeMessage: composeClaudeMessage,
      connect: (input) =>
        connectWith(query, connectOptions)({ cwd: attached.cwd, resume: options.sessionId }, input),
      skills: listSkillsWith(query, connectOptions)(attached.cwd),
    });
  });
