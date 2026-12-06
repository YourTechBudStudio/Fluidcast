/// <reference types="node" />
/**
 * The reference backend's Codex live worker, over the user's installed `codex app-server`
 * (JSON-RPC over stdio), found on `PATH`. No version is pinned or checked.
 */
import { Effect, type Scope } from 'effect';

import type { Worker } from '@yourtechbudstudio/fluidcast-tool-agent';
import { modifierName, type Modifier } from '@yourtechbudstudio/fluidcast-tool-agent/schema';

import { makeLiveWorker } from '../live.ts';
import type { WorkerSetupError } from '../shared.ts';
import { attachWith } from './attach.ts';
import { connectWith, type CodexThreadOptions } from './connect.ts';
import { defaultAppServerLaunch, openAppServer, type AppServerLaunch } from './process.ts';
import { listSkillsWith } from './skills.ts';

export type { AttachedCodexThread } from './attach.ts';
export type { CodexThreadOptions } from './connect.ts';

/** How a Codex app-server is launched. */
export interface CodexLaunchOptions {
  /** The app-server process environment. Default `process.env`. It replaces, never merges. */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /** The `codex` executable, resolved on the environment's `PATH` when not absolute. Default `codex`. */
  readonly executable?: string;
  /**
   * Extra app-server arguments for per-invocation host instrumentation (e.g. enabling hooks and
   * registering them with `-c` overrides), without touching the user's Codex configuration.
   * Default: none.
   */
  readonly args?: {
    /** Before the `app-server` subcommand, e.g. global flags. */
    readonly beforeSubcommand?: ReadonlyArray<string>;
    /** After `app-server --listen stdio://`. The transport is fixed: never pass `--listen`. */
    readonly appServer?: ReadonlyArray<string>;
  };
}

export interface CodexWorkerOptions extends CodexLaunchOptions {
  /** Where a new worker runs. A resumed worker runs in its thread's recorded directory. */
  readonly cwd: string;
  /** Stored Codex thread ID to resume; omit for a new thread. */
  readonly sessionId?: string;
  /** A new thread's model; default: Codex's. A resumed thread keeps its recorded model. */
  readonly model?: string;
  /** Reasoning effort, sent with every message; on resume, used as fallback if the thread recorded none. */
  readonly effort?: string;
  /**
   * Per-thread options for per-invocation host instrumentation: settings Codex honors only per
   * thread, which process-wide `args` cannot set. Default: none.
   */
  readonly thread?: CodexThreadOptions;
}

/** One app-server opener for a worker's connection, attach and skill listing alike. */
const appServer = (options: CodexLaunchOptions) => {
  const launch: AppServerLaunch = {
    executable: options.executable ?? defaultAppServerLaunch.executable,
    beforeSubcommand: options.args?.beforeSubcommand ?? defaultAppServerLaunch.beforeSubcommand,
    appServer: options.args?.appServer ?? defaultAppServerLaunch.appServer,
  };
  return openAppServer(options.environment ?? process.env, launch);
};

/** One skill per message, for now: chaining several is not supported. */
const maxModifiers = 1;

/** Codex invokes a skill named in the text as `$name`; the skill receives the whole prompt. */
export const composeCodexMessage = (prompt: string, modifiers: ReadonlyArray<Modifier>): string => {
  const [modifier] = modifiers;
  if (modifier === undefined) return prompt;
  if (modifiers.length > maxModifiers) {
    throw new Error(`Codex takes at most ${maxModifiers} modifier, got ${modifiers.length}`);
  }
  if (!modifierName.test(modifier.name)) throw new Error('Invalid Codex modifier name');
  // No space before an empty prompt or one that starts on a new line.
  const separator = /^(\s|$)/.test(prompt) ? '' : ' ';
  return `$${modifier.name}${separator}${prompt}`;
};

/**
 * Creates a scoped live Codex `Worker`. When `options.sessionId` is set, reads the stored thread's
 * directory, recorded effort, and history in one short-lived app-server up front (failing with
 * `WorkerSetupError` if unreadable), and resumes with `attached.effort ?? options.effort` and no
 * model override. Spawns the live app-server lazily on first `send()` in the worker's scope.
 */
export const codexWorker = (
  options: CodexWorkerOptions,
): Effect.Effect<Worker, WorkerSetupError, Scope.Scope> =>
  Effect.gen(function* () {
    const open = appServer(options);
    const attached =
      options.sessionId === undefined
        ? { cwd: options.cwd, effort: undefined, history: [] }
        : yield* attachWith(open)(options.sessionId);
    const effort = attached.effort ?? options.effort;
    const model = options.sessionId === undefined ? options.model : undefined;
    return yield* makeLiveWorker({
      sessionId: options.sessionId ?? null,
      history: attached.history,
      composeMessage: composeCodexMessage,
      connect: (input) =>
        connectWith(open, { model, effort, thread: options.thread })(
          { cwd: attached.cwd, resume: options.sessionId },
          input,
        ),
      skills: listSkillsWith(open)(attached.cwd),
    });
  });
