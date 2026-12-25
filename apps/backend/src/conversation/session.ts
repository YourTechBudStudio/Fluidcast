import { Context, Effect, type FileSystem, Layer, type Path, Schema, type Scope } from 'effect';
import { LanguageModel } from 'effect/ai';

import { type Agent, StartFailed, type StartRequest } from '@fluidcast/app-contract';
import { outputJsonSchema } from '@yourtechbudstudio/fluidcast-core/generation';
import type { AudioFormat, SpeechSynthesizer } from '@yourtechbudstudio/fluidcast-core/speech';
import {
  layer as harnessLayer,
  Session,
  type SessionConfig,
  SummaryModel,
  type Tool,
} from '@yourtechbudstudio/fluidcast-harness';
import {
  guidedWalkthrough,
  guidedWalkthroughContinuePrompt,
  guidedWalkthroughProgressPrompt,
  guidedWalkthroughSummaryPrompt,
} from '@yourtechbudstudio/fluidcast-presets';
import {
  forwardAgentTool,
  type Worker,
  type WorkerHandle,
} from '@yourtechbudstudio/fluidcast-tool-agent';
import { askTool } from '@yourtechbudstudio/fluidcast-tool-ask';
import { showTool } from '@yourtechbudstudio/fluidcast-tool-show';

import { claudeWorker, type ClaudeWorkerOptions } from '../workers/claude/index.ts';
import { codexWorker, type CodexWorkerOptions } from '../workers/codex/index.ts';
import type { WorkerSetupError } from '../workers/shared.ts';
import { recordedEffort } from './claude-session.ts';
import type { ClaudeEffort, PresetSection } from './config.ts';
import { withGenerationLog } from './generation-log.ts';
import type { LlmConfigs } from './language-model.ts';
import { brainstormHook } from './modes.ts';
import { withStructuredOutput } from './structured-output.ts';

/** The conversation slice's resolved config. */
export interface ConversationConfig {
  /** `llm.voice`, and the optional `llm.summary` that writes progress sentences and summaries. */
  readonly llm: LlmConfigs;
  /**
   * `history.compaction`, present only when enabled, with the threshold's default applied: the
   * input tokens above which a forward's generation summarizes the history before its episode.
   */
  readonly history?: { readonly compaction: { readonly aboveInputTokens: number } };
  /** The `preset` section: the Guided Walkthrough's profile and the speaker's voice. */
  readonly preset: PresetSection;
  /** The workers behind the Forward Agent tool, from the `workers` section. */
  readonly worker: {
    /** Where a new worker runs: `workers.cwd`, resolved, else the config file's directory. */
    readonly cwd: string;
    /** The worker process environment: the real one minus the provider-key variables, never `.env` values. */
    readonly environment: Readonly<Record<string, string | undefined>>;
    /** `workers.claude`: for new sessions; `effort` is also a continued session's fallback. */
    readonly claude: { readonly model?: string; readonly effort?: ClaudeEffort };
    /** `workers.codex`: for new sessions; `effort` is also a continued session's fallback. */
    readonly codex: { readonly model?: string; readonly effort?: string };
    /** Where Claude Code keeps sessions: `CLAUDE_CONFIG_DIR`, else `<home>/.claude`. */
    readonly claudeConfigDir: string;
    /** The installed `claude`, found on the real environment's `PATH`, else the bare name. */
    readonly claudeExecutable: string;
  };
  /** An absolute path to append each generation to (`debug.generationLog`). Off when absent. */
  readonly generationLog?: string;
}

/** Where `buildSession` gets the live workers; tests pass fakes. */
export interface SessionSources {
  readonly claudeWorker: (
    options: ClaudeWorkerOptions,
  ) => Effect.Effect<Worker, WorkerSetupError, Scope.Scope>;
  readonly codexWorker: (
    options: CodexWorkerOptions,
  ) => Effect.Effect<Worker, WorkerSetupError, Scope.Scope>;
}

/** The real sources: Claude Code and Codex live workers. */
export const referenceSources: SessionSources = {
  claudeWorker,
  codexWorker,
};

const isUuid = Schema.is(Schema.String.check(Schema.isUUID()));

/**
 * Trimmed; a UUID, or `undefined`. Both agents' session IDs are UUIDs. Runs before the ID reaches
 * any reader or path.
 */
export const parseSessionId = (text: string): string | undefined => {
  const id = text.trim();
  return isUuid(id) ? id : undefined;
};

/**
 * An agent's model and effort, the same rule for both: a new session gets the configured ones. A
 * continued session gets no model (the agent restores the session's own) and its recorded effort,
 * else the configured one.
 */
const modelAndEffort = <Effort extends string>(
  configured: { readonly model?: string; readonly effort?: Effort },
  continued: { readonly effort: Effort | undefined } | undefined,
): { readonly model?: string; readonly effort?: Effort } => {
  const model = continued === undefined ? configured.model : undefined;
  const effort = continued?.effort ?? configured.effort;
  return {
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  };
};

/**
 * The Claude worker's options: the installed `claude` in default permission mode, with
 * `modelAndEffort`. `cwd` is always passed, but a resumed worker runs in its recorded directory.
 */
export const claudeWorkerOptions = (
  worker: ConversationConfig['worker'],
  continued?: { readonly sessionId?: string; readonly effort: ClaudeEffort | undefined },
): ClaudeWorkerOptions => ({
  cwd: worker.cwd,
  executable: worker.claudeExecutable,
  permissionMode: 'default',
  environment: worker.environment,
  ...(continued?.sessionId === undefined ? {} : { sessionId: continued.sessionId }),
  ...modelAndEffort(worker.claude, continued),
});

/**
 * The Codex worker's options: a new session gets the configured model and effort; a continued
 * session gets `sessionId`, no model (the thread keeps its own), and the configured effort as the
 * fallback when the stored thread recorded none.
 */
export const codexWorkerOptions = (
  worker: ConversationConfig['worker'],
  sessionId?: string,
): CodexWorkerOptions => ({
  cwd: worker.cwd,
  environment: worker.environment,
  ...(sessionId === undefined ? {} : { sessionId }),
  ...modelAndEffort(worker.codex, sessionId === undefined ? undefined : { effort: undefined }),
});

/** The tools the reference session registers, in prompt order: Show, Ask and Forward Agent. */
export const referenceTools = (forward: Tool): ReadonlyArray<Tool> => [
  showTool(),
  askTool(),
  forward,
];

/**
 * The Harness session config: the Guided Walkthrough preset in the configured profile and voice,
 * plus the speech format and tools. The preset is the only source of instructions, examples and
 * speakers. Continuation starts are supplied by the Forward Agent tool via `tool.initialStart`.
 * `history`, when set, turns on history summaries with the preset's summary prompt.
 */
export const referenceSessionConfig = (
  preset: PresetSection,
  speechFormat: AudioFormat,
  tools: ReadonlyArray<Tool>,
  history?: ConversationConfig['history'],
): SessionConfig => {
  const walkthrough = guidedWalkthrough(preset);
  return {
    ...walkthrough,
    speechFormat,
    tools,
    ...(history && {
      history: {
        compaction: {
          enabled: true,
          aboveInputTokens: history.compaction.aboveInputTokens,
          prompt: guidedWalkthroughSummaryPrompt,
        },
      },
    }),
  };
};

/**
 * The voice's model: the session's built `model`, constrained to the output's JSON Schema when the
 * `openai-compatible` provider sets `structuredOutput`, and recording each generation when
 * `debug.generationLog` is set. The schema is built once, from the same speakers and tools as the
 * prompt.
 */
const interfaceModel = (
  config: ConversationConfig,
  { speakers, tools }: SessionConfig,
  model: Context.Context<LanguageModel.LanguageModel>,
) => {
  const voice =
    config.llm.voice.type === 'openai-compatible' && config.llm.voice.structuredOutput
      ? Context.make(
          LanguageModel.LanguageModel,
          withStructuredOutput(
            Context.get(model, LanguageModel.LanguageModel),
            outputJsonSchema({ speakers, tools }),
          ),
        )
      : model;
  return config.generationLog === undefined
    ? Layer.succeedContext(voice)
    : withGenerationLog(
        config.generationLog,
        config.llm.voice.model,
        new Set(speakers.map((speaker) => speaker.id)),
      ).pipe(Layer.provide(Layer.succeedContext(voice)));
};

/** One built session: the Harness session and its worker, for the routes. */
export interface BuiltSession {
  readonly session: Session['Service'];
  readonly worker: WorkerHandle;
}

/**
 * Builds one session in the current scope: the live worker first, then `forwardAgentTool`, then the
 * Harness session so teardown runs in reverse order. `request.agent` picks the worker; everything
 * from `forwardAgentTool` on is agent-neutral. A new brainstorm gets a fresh worker with the
 * brainstorming hook; Continue resumes a stored session, and `forwardAgentTool` derives `ready` vs
 * `idle` startup automatically from the worker's initial snapshot.
 */
export const buildSession = (
  config: ConversationConfig,
  speechFormat: AudioFormat,
  request: StartRequest,
  sources: SessionSources,
): Effect.Effect<
  BuiltSession,
  StartFailed,
  | Scope.Scope
  | LanguageModel.LanguageModel
  | SummaryModel
  | SpeechSynthesizer
  | FileSystem.FileSystem
  | Path.Path
> =>
  Effect.gen(function* () {
    // Both plain. Only the voice is wrapped below, with structured output and the generation log;
    // the progress writer and the summarizer use the summary model as it is.
    const model = yield* Effect.context<LanguageModel.LanguageModel>();
    const summaryModel = yield* SummaryModel;
    const progress = { prompt: guidedWalkthroughProgressPrompt };
    const worker =
      request.mode === 'continue'
        ? yield* openStoredWorker(config.worker, request.agent, request.sessionId, sources)
        : yield* openNewWorker(config.worker, request.agent, sources);
    const forward = yield* forwardAgentTool({
      worker,
      ...(request.mode === 'new' ? { hook: brainstormHook } : {}),
      progress,
      continuePrompt: guidedWalkthroughContinuePrompt,
    }).pipe(
      Effect.provideContext(model),
      Effect.provideService(SummaryModel, summaryModel),
      Effect.mapError(() => new StartFailed({ reason: 'SessionUnreadable' })),
    );
    const sessionConfig = referenceSessionConfig(
      config.preset,
      speechFormat,
      referenceTools(forward.tool),
      config.history,
    );
    // These layers must be built fresh for each start: layers are memoized by identity, so hoisting
    // them to module constants would share one Harness session and generation log between starts.
    const context = yield* Layer.build(
      harnessLayer(sessionConfig).pipe(
        Layer.provide(
          Layer.merge(
            interfaceModel(config, sessionConfig, model),
            Layer.succeed(SummaryModel, summaryModel),
          ),
        ),
      ),
    );
    return { session: Context.get(context, Session), worker: forward.worker };
  });

/** Creates a fresh live worker for `agent`, with the configured model and effort. */
const openNewWorker = (
  worker: ConversationConfig['worker'],
  agent: Agent,
  sources: SessionSources,
): Effect.Effect<Worker, StartFailed, Scope.Scope> =>
  (agent === 'claude'
    ? sources.claudeWorker(claudeWorkerOptions(worker))
    : sources.codexWorker(codexWorkerOptions(worker))
  ).pipe(Effect.mapError((error) => new StartFailed({ reason: error.reason })));

/**
 * Validates `rawId` and opens a resumed live worker for `agent`. Logs identifiers and reason tags
 * only, never message content.
 */
const openStoredWorker = (
  worker: ConversationConfig['worker'],
  agent: Agent,
  rawId: string,
  sources: SessionSources,
): Effect.Effect<Worker, StartFailed, Scope.Scope | FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const sessionId = parseSessionId(rawId);
    if (sessionId === undefined) {
      return yield* Effect.fail(new StartFailed({ reason: 'InvalidSessionId' }));
    }
    return yield* agent === 'claude'
      ? openClaudeSession(worker, sessionId, sources)
      : openCodexSession(worker, sessionId, sources);
  });

/** Opens a resumed Claude Code worker with its recorded effort (or configured fallback). */
const openClaudeSession = (
  worker: ConversationConfig['worker'],
  sessionId: string,
  sources: SessionSources,
) =>
  Effect.gen(function* () {
    const effort = yield* recordedEffort(worker.claudeConfigDir, sessionId);
    if (effort._tag === 'Failure') {
      yield* Effect.logInfo('continue: no recorded effort').pipe(
        Effect.annotateLogs({ agent: 'claude', sessionId, reason: effort.failure }),
      );
    }
    const continued = {
      sessionId,
      effort: effort._tag === 'Success' ? effort.success : undefined,
    };
    return yield* sources
      .claudeWorker(claudeWorkerOptions(worker, continued))
      .pipe(Effect.mapError((error) => new StartFailed({ reason: error.reason })));
  });

/**
 * Opens a resumed Codex worker: reads the stored thread's directory, recorded effort, and history
 * in a single short-lived app-server. Any read failure is `SessionUnreadable`.
 */
const openCodexSession = (
  worker: ConversationConfig['worker'],
  sessionId: string,
  sources: SessionSources,
) =>
  sources
    .codexWorker(codexWorkerOptions(worker, sessionId))
    .pipe(Effect.mapError((error) => new StartFailed({ reason: error.reason })));
