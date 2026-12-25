import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import * as NodeServices from '@effect/platform-node/NodeServices';
import { Effect, Layer, Redacted, Stream } from 'effect';
import { LanguageModel } from 'effect/ai';

import type { StartRequest } from '@fluidcast/app-contract';
import { checkTools, outputJsonSchema } from '@yourtechbudstudio/fluidcast-core/generation';
import { SpeechSynthesizer } from '@yourtechbudstudio/fluidcast-core/speech';
import { derivePhase } from '@yourtechbudstudio/fluidcast-harness/protocol';
import {
  guidedWalkthrough,
  guidedWalkthroughContinuePrompt,
} from '@yourtechbudstudio/fluidcast-presets';
import { forwardAgentTool } from '@yourtechbudstudio/fluidcast-tool-agent';
import { forwardToolName } from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import { askToolName } from '@yourtechbudstudio/fluidcast-tool-ask/schema';
import { showTool } from '@yourtechbudstudio/fluidcast-tool-show';
import { showToolName } from '@yourtechbudstudio/fluidcast-tool-show/schema';

import { conversationConfig, fakeSources, unusedModel, voiceModels } from './fixtures.test.ts';
import {
  buildSession,
  claudeWorkerOptions,
  codexWorkerOptions,
  type ConversationConfig,
  parseSessionId,
  referenceSessionConfig,
  referenceSources,
  referenceTools,
  type SessionSources,
} from './session.ts';

const worker = conversationConfig().worker;

describe('referenceTools', () => {
  it('registers Show, Ask and Forward Agent, in that order, as a valid tool set', async () => {
    // Building the Forward Agent tool spawns nothing: the worker connects on its first message.
    const tools = await Effect.runPromise(
      Effect.gen(function* () {
        const liveWorker = yield* referenceSources.claudeWorker(claudeWorkerOptions(worker));
        const forward = yield* forwardAgentTool({ worker: liveWorker });
        return referenceTools(forward.tool);
      }).pipe(Effect.provideServiceEffect(LanguageModel.LanguageModel, unusedModel), Effect.scoped),
    );
    assert.deepEqual(
      tools.map((tool) => tool.name),
      [showToolName, askToolName, forwardToolName],
    );
    assert.doesNotThrow(() => checkTools(tools));
    // The structured-output schema of the same tools: each action by name, `forward_agent` with no fields.
    const schema = outputJsonSchema({ speakers: [{ id: 'host' }], tools });
    const defs = schema['$defs'] as Record<string, Record<string, unknown>>;
    assert.deepEqual(Object.keys(defs).sort(), ['Ask', 'ForwardAgent', 'Show']);
    assert.deepEqual(defs['ForwardAgent']?.['properties'], {
      type: { type: 'string', enum: [forwardToolName] },
    });
  });
});

describe('buildSession', () => {
  const config = (
    generationLog?: string,
    voice: ConversationConfig['llm']['voice'] = {
      type: 'chatgpt',
      model: 'm',
      credentialsPath: '/unused',
    },
  ): ConversationConfig =>
    conversationConfig({
      llm: { voice },
      ...(generationLog === undefined ? {} : { generationLog }),
    });

  const speech = Layer.succeed(
    SpeechSynthesizer,
    SpeechSynthesizer.of({ synthesize: () => Stream.die('unused') }),
  );

  /**
   * Builds `starts` sessions in one scope over a provided model that counts its builds, and returns
   * the count and the sessions. The fake worker spawns nothing.
   */
  const builds = (
    conversation: ConversationConfig,
    starts = 1,
    request: StartRequest = { mode: 'new', agent: 'claude' },
    sources: SessionSources = fakeSources({}).sources,
  ) => {
    let count = 0;
    const model = voiceModels(
      Layer.effect(
        LanguageModel.LanguageModel,
        Effect.andThen(
          Effect.sync(() => count++),
          unusedModel,
        ),
      ),
    );
    return Effect.runPromise(
      Effect.gen(function* () {
        const sessions = [];
        for (let index = 0; index < starts; index++) {
          sessions.push(yield* buildSession(conversation, 'opus', request, sources));
        }
        return { count, sessions };
      }).pipe(Effect.provide(Layer.mergeAll(model, speech, NodeServices.layer)), Effect.scoped),
    );
  };

  /** The initial state of a built session, probed via `Session.state`. */
  const initialState = (
    request: StartRequest,
    sources: SessionSources,
    conversation: ConversationConfig = conversationConfig(),
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const built = yield* buildSession(conversation, 'opus', request, sources);
        return yield* built.session.state;
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            voiceModels(Layer.effect(LanguageModel.LanguageModel, unusedModel)),
            speech,
            NodeServices.layer,
          ),
        ),
        Effect.scoped,
      ),
    );

  /** The failure of a build, or `undefined` when it succeeds. */
  const failureOf = (request: StartRequest, sources: SessionSources) =>
    Effect.runPromise(
      buildSession(conversationConfig(), 'opus', request, sources).pipe(
        Effect.flip,
        Effect.map((error) => error.reason),
        Effect.provide(
          Layer.mergeAll(
            voiceModels(Layer.effect(LanguageModel.LanguageModel, unusedModel)),
            speech,
            NodeServices.layer,
          ),
        ),
        Effect.scoped,
      ),
    );

  const storedId = '0198f1a2-3b4c-7d5e-8f60-123456789abc';
  const continueRequest = {
    mode: 'continue',
    agent: 'claude',
    sessionId: ` ${storedId} `,
  } as const;
  const codexContinue = { ...continueRequest, agent: 'codex' } as const;

  it('uses the one provided model for the Harness and the Forward Agent tool', async () => {
    assert.equal((await builds(config())).count, 1);
  });

  it("builds with each profile: the preset's examples fit the reference tools", async () => {
    for (const profile of ['compact', 'detailed'] as const) {
      const conversation = { ...config(), preset: { profile, voice: { name: 'alloy' } } };
      assert.equal((await builds(conversation)).count, 1);
    }
  });

  it('uses the one provided model with structured output on', async () => {
    const llm = {
      type: 'openai-compatible',
      model: 'm',
      connection: { apiKey: Redacted.make('unused') },
      structuredOutput: true,
    } as const;
    assert.equal((await builds(config(undefined, llm))).count, 1);
  });

  it('uses the one provided model with the generation log on', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'fluidcast-session-'));
    try {
      assert.equal((await builds(config(join(directory, 'generations.jsonl')))).count, 1);
    } finally {
      rmSync(directory, { recursive: true });
    }
  });

  it('builds a separate Harness session for each start, over the one provided model', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'fluidcast-session-'));
    try {
      const { count, sessions } = await builds(config(join(directory, 'generations.jsonl')), 2);
      assert.equal(count, 1);
      assert.notEqual(sessions[0]?.session, sessions[1]?.session);
    } finally {
      rmSync(directory, { recursive: true });
    }
  });

  it('gives a new brainstorm a fresh worker with the workers model and effort', async () => {
    const { sources, workers } = fakeSources({});
    const conversation = conversationConfig({
      worker: { ...worker, claude: { model: 'opus', effort: 'high' } },
    });
    await builds(conversation, 1, { mode: 'new', agent: 'claude' }, sources);
    assert.deepEqual(workers, [claudeWorkerOptions(conversation.worker)]);
    assert.equal(workers[0]?.model, 'opus');
  });

  it('gives a new Codex brainstorm a fresh Codex worker with its workers model and effort', async () => {
    const { sources, workers, codexWorkers } = fakeSources({});
    const conversation = conversationConfig({
      worker: { ...worker, codex: { model: 'gpt-x', effort: 'ultra' } },
    });
    await builds(conversation, 1, { mode: 'new', agent: 'codex' }, sources);
    assert.deepEqual(workers, []);
    assert.deepEqual(codexWorkers, [
      { cwd: worker.cwd, environment: worker.environment, model: 'gpt-x', effort: 'ultra' },
    ]);
  });

  it('opens a continued Claude session in ready phase with the last answer as a preloaded answered call', async () => {
    const { sources, workers } = fakeSources({ answer: 'The attached answer.' });
    const state = await initialState(continueRequest, sources);
    assert.equal(derivePhase(state), 'ready');
    assert.deepEqual(state.actions, []);
    assert.equal(state.start?.message.text, guidedWalkthroughContinuePrompt);
    assert.equal(state.start?.context, null);
    assert.equal(state.start?.call?.call.tool, 'forward_agent');
    assert.deepEqual(state.start?.call?.result.result, { messages: ['The attached answer.'] });
    // No effort is recorded under the fake config directory, and none is configured.
    assert.deepEqual(workers, [
      claudeWorkerOptions(worker, { sessionId: storedId, effort: undefined }),
    ]);
    assert.equal('model' in workers[0]!, false);
  });

  it('opens a continued Claude session with no answer cleanly in idle phase', async () => {
    const { sources } = fakeSources({
      history: [{ _tag: 'prompt', parentToolUseId: null, text: 'Question', isMeta: false }],
    });
    const state = await initialState(continueRequest, sources);
    assert.equal(derivePhase(state), 'idle');
    assert.equal(state.start, null);
  });

  it("resumes Claude with the session's recorded effort", async () => {
    const claudeConfigDir = mkdtempSync(join(tmpdir(), 'fluidcast-claude-'));
    try {
      mkdirSync(join(claudeConfigDir, 'projects', 'p'), { recursive: true });
      writeFileSync(
        join(claudeConfigDir, 'projects', 'p', `${storedId}.jsonl`),
        JSON.stringify({ type: 'assistant', effort: 'max' }),
      );
      const { sources, workers } = fakeSources({ answer: 'The answer.' });
      const conversation = conversationConfig({
        worker: { ...worker, claude: { model: 'opus', effort: 'low' }, claudeConfigDir },
      });
      await builds(conversation, 1, continueRequest, sources);
      assert.equal(workers[0]?.sessionId, storedId);
      assert.equal(workers[0]?.effort, 'max');
      assert.equal('model' in workers[0]!, false);
    } finally {
      rmSync(claudeConfigDir, { recursive: true });
    }
  });

  it('continues a Codex thread in ready phase with its last answer preloaded', async () => {
    const { sources, workers, codexWorkers } = fakeSources({ answer: 'The Codex answer.' });
    const conversation = conversationConfig({
      worker: {
        ...worker,
        environment: { PATH: '/bin' },
        codex: { model: 'gpt-y', effort: 'low' },
      },
    });
    const state = await initialState(codexContinue, sources, conversation);
    assert.equal(derivePhase(state), 'ready');
    assert.equal(state.start?.message.text, guidedWalkthroughContinuePrompt);
    assert.deepEqual(state.start?.call?.result.result, { messages: ['The Codex answer.'] });
    assert.deepEqual(workers, []);
    // Resumed thread gets sessionId, no model, and configured effort as fallback.
    assert.deepEqual(codexWorkers, [
      { cwd: worker.cwd, environment: { PATH: '/bin' }, sessionId: storedId, effort: 'low' },
    ]);
  });

  it('opens a continued Codex thread with no answer cleanly in idle phase', async () => {
    const { sources } = fakeSources({ history: [] });
    const state = await initialState(codexContinue, sources);
    assert.equal(derivePhase(state), 'idle');
    assert.equal(state.start, null);
  });

  it('maps each Codex Continue failure to its reason', async () => {
    const cases = [
      [{ ...codexContinue, sessionId: 'nope' }, fakeSources({}), 'InvalidSessionId'],
      [codexContinue, fakeSources({ attachFailure: 'SessionUnreadable' }), 'SessionUnreadable'],
    ] as const;
    for (const [request, { sources, codexWorkers }, reason] of cases) {
      assert.equal(await failureOf(request, sources), reason);
      // An invalid ID never reaches the worker factory.
      if (reason === 'InvalidSessionId') assert.deepEqual(codexWorkers, []);
    }
  });

  it('maps each Claude Continue failure to its reason', async () => {
    const cases = [
      [
        { mode: 'continue', agent: 'claude', sessionId: 'nope' },
        fakeSources({}),
        'InvalidSessionId',
      ],
      [continueRequest, fakeSources({ attachFailure: 'SessionNotFound' }), 'SessionNotFound'],
      [continueRequest, fakeSources({ attachFailure: 'SessionUnreadable' }), 'SessionUnreadable'],
    ] as const;
    for (const [request, { sources, workers }, reason] of cases) {
      assert.equal(await failureOf(request, sources), reason);
      if (reason === 'InvalidSessionId') assert.deepEqual(workers, []);
    }
  });
});

describe('parseSessionId', () => {
  const id = '0198f1a2-3b4c-7d5e-8f60-123456789abc';

  it('trims a UUID', () => {
    assert.equal(parseSessionId(`  ${id}\n`), id);
  });

  it('rejects anything else', () => {
    for (const text of ['', 'nope', `${id}x`, '../../etc/passwd', `${id} ${id}`]) {
      assert.equal(parseSessionId(text), undefined);
    }
  });
});

describe('claudeWorkerOptions', () => {
  const configured = { ...worker, claude: { model: 'opus', effort: 'high' as const } };
  const base = {
    cwd: worker.cwd,
    executable: worker.claudeExecutable,
    permissionMode: 'default',
    environment: worker.environment,
  };

  it('gives a new session the installed claude and the workers model and effort, in default permission mode', () => {
    assert.deepEqual(claudeWorkerOptions(configured), { ...base, model: 'opus', effort: 'high' });
    assert.deepEqual(claudeWorkerOptions(worker), base);
  });

  it('gives a continued session its sessionId, no model, and its recorded effort, else the configured one', () => {
    assert.deepEqual(claudeWorkerOptions(configured, { sessionId: 's1', effort: 'max' }), {
      ...base,
      sessionId: 's1',
      effort: 'max',
    });
    assert.deepEqual(claudeWorkerOptions(configured, { sessionId: 's1', effort: undefined }), {
      ...base,
      sessionId: 's1',
      effort: 'high',
    });
    assert.deepEqual(claudeWorkerOptions(worker, { effort: undefined }), base);
  });
});

describe('codexWorkerOptions', () => {
  const configured = { ...worker, codex: { model: 'gpt-x', effort: 'ultra' } };
  const base = { cwd: worker.cwd, environment: worker.environment };

  it('gives a new session the workers model and effort, which is any string', () => {
    assert.deepEqual(codexWorkerOptions(configured), { ...base, model: 'gpt-x', effort: 'ultra' });
    assert.deepEqual(codexWorkerOptions(worker), base);
  });

  it('gives a continued session its sessionId, no model, and the configured effort as fallback', () => {
    assert.deepEqual(codexWorkerOptions(configured, 't1'), {
      ...base,
      sessionId: 't1',
      effort: 'ultra',
    });
    assert.deepEqual(codexWorkerOptions(worker, 't1'), { ...base, sessionId: 't1' });
  });
});

describe('referenceSessionConfig', () => {
  // Passed through untouched, so any tools will do.
  const tools = [showTool()];
  const voice = { name: 'alloy', instructions: 'calm' };

  it('takes the instructions, examples, speakers and reminders from the configured profile, with no start override', () => {
    for (const profile of ['compact', 'detailed'] as const) {
      const session = referenceSessionConfig({ profile, voice }, 'opus', tools);
      const preset = guidedWalkthrough({ profile, voice });
      assert.deepEqual(session, { ...preset, speechFormat: 'opus', tools });
      assert.equal(session.reminders, preset.reminders);
      assert.equal(session.start, undefined);
    }
  });

  it('carries worked examples with the detailed profile (the default) and none with compact', () => {
    assert.ok((referenceSessionConfig({ voice }, 'opus', tools).examples ?? []).length > 0);
    assert.deepEqual(
      referenceSessionConfig({ profile: 'compact', voice }, 'opus', tools).examples,
      [],
    );
  });

  it("gives the preset's speaker the configured voice", () => {
    const { speakers } = referenceSessionConfig({ voice }, 'opus', tools);
    assert.deepEqual(
      speakers.map((speaker) => speaker.voice),
      [voice],
    );
  });
});
