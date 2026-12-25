import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import * as NodeServices from '@effect/platform-node/NodeServices';
import { Effect, Redacted } from 'effect';

import { loadConfig, type Config, type Environment } from './config.ts';

const directories: Array<string> = [];
after(() => directories.forEach((directory) => rmSync(directory, { recursive: true })));

const validYaml = `
providers:
  openai-compatible: { baseUrl: http://127.0.0.1:9/v1 }
llm: { voice: { model: m, provider: { type: openai-compatible, reasoningEffort: low }, temperature: 0.7 } }
tts: { model: t, provider: { type: openai } }
preset: { voice: { name: alloy } }
`;

const keys = {
  FLUIDCAST_OPENAI_API_KEY: 'openai-key',
  FLUIDCAST_OPENAI_COMPATIBLE_API_KEY: 'compatible-key',
};

/**
 * Writes the config (and optionally a `.env`) into a fresh directory and loads it, with
 * `homeDirectory` as the user's home when given.
 */
const load = (yaml: string, environment: Environment, envFile?: string, homeDirectory?: string) => {
  const directory = mkdtempSync(join(tmpdir(), 'fluidcast-config-'));
  directories.push(directory);
  writeFileSync(join(directory, 'fluidcast.yaml'), yaml);
  if (envFile !== undefined) writeFileSync(join(directory, '.env'), envFile);
  return Effect.runPromise(
    loadConfig(join(directory, 'fluidcast.yaml'), {
      environment,
      ...(homeDirectory === undefined ? {} : { homeDirectory }),
    }).pipe(Effect.result, Effect.provide(NodeServices.layer)),
  );
};

/** The LLM's API-key connection; fails the test for the ChatGPT sign-in. */
const llmConnection = (config: Config) => {
  const llm = config.conversation.llm.voice;
  if (llm.type === 'chatgpt') return assert.fail('expected an API-key LLM provider');
  return llm.connection;
};

const loaded = async (...args: Parameters<typeof load>) => {
  const result = await load(...args);
  assert.equal(result._tag, 'Success');
  return result.success;
};

const failure = async (...args: Parameters<typeof load>) => {
  const result = await load(...args);
  assert.equal(result._tag, 'Failure');
  return result.failure.message;
};

describe('loadConfig', () => {
  it('reads .env next to the config, with the real environment winning', async () => {
    const config = await loaded(
      validYaml,
      { FLUIDCAST_OPENAI_COMPATIBLE_API_KEY: 'from-environment' },
      'FLUIDCAST_OPENAI_COMPATIBLE_API_KEY=from-file\nFLUIDCAST_OPENAI_API_KEY=openai-from-file\n',
    );
    assert.equal(Redacted.value(llmConnection(config).apiKey), 'from-environment');
    assert.equal(Redacted.value(config.speech.connection.apiKey), 'openai-from-file');
  });

  it('resolves each section against its provider type, and applies defaults', async () => {
    const config = await loaded(validYaml, keys);
    assert.equal(config.conversation.llm.voice.type, 'openai-compatible');
    assert.equal(config.conversation.llm.voice.reasoningEffort, 'low');
    assert.equal(config.conversation.llm.voice.temperature, 0.7);
    assert.equal(llmConnection(config).baseUrl, 'http://127.0.0.1:9/v1');
    assert.equal(Redacted.value(config.speech.connection.apiKey), 'openai-key');
    assert.equal(config.speech.connection.baseUrl, undefined);
    assert.equal(config.speech.format, 'opus');
    assert.deepEqual(config.server, { host: '127.0.0.1', port: 4700 });
  });

  it('takes the server port from FLUIDCAST_PORT over the file', async () => {
    const config = await loaded(`${validYaml}server: { port: 4800 }\n`, {
      ...keys,
      FLUIDCAST_PORT: '4901',
    });
    assert.deepEqual(config.server, { host: '127.0.0.1', port: 4901 });
    assert.match(
      await failure(validYaml, { ...keys, FLUIDCAST_PORT: 'http' }),
      /FLUIDCAST_PORT must be a TCP port/,
    );
  });

  it('turns structured output on only when an openai-compatible provider asks for it', async () => {
    const structuredOutput = (config: Config) => {
      const llm = config.conversation.llm.voice;
      return llm.type === 'openai-compatible' ? llm.structuredOutput : assert.fail(llm.type);
    };
    assert.equal(structuredOutput(await loaded(validYaml, keys)), false);
    const on = validYaml.replace(
      'reasoningEffort: low',
      'reasoningEffort: low, structuredOutput: true',
    );
    assert.equal(structuredOutput(await loaded(on, keys)), true);
  });

  it('rejects structured output on a provider type other than openai-compatible', async () => {
    const message = await failure(
      `
llm: { voice: { model: m, provider: { type: openai, structuredOutput: true } } }
tts: { model: t, provider: { type: openai } }
preset: { voice: { name: alloy } }
`,
      keys,
    );
    assert.match(
      message,
      /llm\.voice\.provider\.structuredOutput is supported only by the openai-compatible provider type, not openai/,
    );
  });

  it('shares one connection between sections that use the same provider type', async () => {
    const config = await loaded(
      `
providers:
  openai: { baseUrl: http://127.0.0.1:9/v1, apiKeyEnv: SHARED_KEY }
llm: { voice: { model: m, provider: { type: openai } } }
tts: { model: t, provider: { type: openai } }
preset: { voice: { name: alloy, instructions: calm } }
`,
      { SHARED_KEY: 'shared' },
    );
    assert.deepEqual(llmConnection(config), config.speech.connection);
    assert.equal(Redacted.value(config.speech.connection.apiKey), 'shared');
    assert.deepEqual(config.conversation.preset.voice, {
      name: 'alloy',
      instructions: 'calm',
    });
  });

  it('reads the preset section: a profile (default detailed) and the voice', async () => {
    const config = await loaded(validYaml, keys);
    assert.deepEqual(config.conversation.preset, { voice: { name: 'alloy' } });
    const compact = await loaded(
      validYaml.replace('preset: { voice:', 'preset: { profile: compact, voice:'),
      keys,
    );
    assert.equal(compact.conversation.preset.profile, 'compact');
    assert.match(
      await failure(validYaml.replace('preset: { voice:', 'preset: { profile: tiny, voice:'), keys),
      /profile/,
    );
  });

  it('rejects each section the preset replaced, naming it and pointing to preset', async () => {
    const sections = {
      instructions: 'instructions: Be brief.',
      examples: 'examples: []',
      reminders: 'reminders: { userMessage: x }',
      speakers: 'speakers: [{ id: host, name: Host, voice: { name: alloy } }]',
    };
    for (const [name, yaml] of Object.entries(sections)) {
      const message = await failure(`${validYaml}${yaml}\n`, keys);
      assert.match(message, new RegExp(`uses removed sections: ${name}\\.`));
      assert.match(message, /preset: \{ profile, voice \}/);
    }
    assert.match(
      await failure(`${validYaml}${sections.speakers}\n${sections.instructions}\n`, keys),
      /removed sections: instructions, speakers\./,
    );
  });

  it('loads fluidcast.example.yaml', async () => {
    const example = readFileSync(
      new URL('../../../fluidcast.example.yaml', import.meta.url),
      'utf8',
    );
    const config = await loaded(example, keys);
    assert.equal(config.conversation.preset.profile, 'detailed');
  });

  it('passes an optional reply limit, except with the ChatGPT sign-in', async () => {
    assert.equal((await loaded(validYaml, keys)).conversation.llm.voice.maxOutputTokens, undefined);
    const limited = validYaml.replace(
      'temperature: 0.7',
      'temperature: 0.7, maxOutputTokens: 4096',
    );
    assert.equal((await loaded(limited, keys)).conversation.llm.voice.maxOutputTokens, 4096);
    const zero = validYaml.replace('temperature: 0.7', 'temperature: 0.7, maxOutputTokens: 0');
    assert.match(await failure(zero, keys), /maxOutputTokens/);
  });

  it('keeps the generation log off by default, and resolves its path next to the config', async () => {
    const off = await loaded(validYaml, keys);
    assert.equal(off.conversation.generationLog, undefined);
    const on = await loaded(
      `${validYaml}debug: { generationLog: ./logs/generations.jsonl }\n`,
      keys,
    );
    assert.match(
      on.conversation.generationLog ?? '',
      /fluidcast-config-[^/]+\/logs\/generations\.jsonl$/,
    );
  });

  it('runs the worker next to the config with the real environment minus the provider keys', async () => {
    const config = await loaded(
      validYaml.replace(
        'openai-compatible: { baseUrl',
        'openai-compatible: { apiKeyEnv: MY_COMPATIBLE_KEY, baseUrl',
      ),
      {
        ...keys,
        MY_COMPATIBLE_KEY: 'custom-key',
        PATH: '/usr/bin',
        HOME: '/home/listener',
        UNSET: undefined,
      },
      'FROM_DOTENV=dotenv-only\nFLUIDCAST_OPENAI_API_KEY=openai-from-file\n',
    );
    const { worker } = config.conversation;
    assert.equal(worker.cwd, directories.at(-1));
    assert.deepEqual(worker.environment, {
      // Not a configured provider's key variable here (the llm uses `MY_COMPATIBLE_KEY`), so kept.
      FLUIDCAST_OPENAI_COMPATIBLE_API_KEY: 'compatible-key',
      PATH: '/usr/bin',
      HOME: '/home/listener',
    });
    assert.ok(Object.isFrozen(worker.environment));
  });

  it('omits a default key variable that only the real environment holds', async () => {
    const config = await loaded(validYaml, { ...keys, PATH: '/usr/bin' }, 'OTHER=from-file\n');
    assert.deepEqual(config.conversation.worker.environment, { PATH: '/usr/bin' });
  });

  it('reads the workers section: the Claude model and effort for new sessions', async () => {
    const config = await loaded(
      `${validYaml}workers: { claude: { model: opus, effort: xhigh } }\n`,
      keys,
    );
    assert.deepEqual(config.conversation.worker.claude, { model: 'opus', effort: 'xhigh' });
    assert.deepEqual((await loaded(validYaml, keys)).conversation.worker.claude, {});
  });

  it('reads the Codex section beside Claude, with any non-empty effort', async () => {
    const config = await loaded(
      `${validYaml}workers: { claude: { effort: low }, codex: { model: gpt-x, effort: ultra } }\n`,
      keys,
    );
    assert.deepEqual(config.conversation.worker.codex, { model: 'gpt-x', effort: 'ultra' });
    assert.deepEqual(config.conversation.worker.claude, { effort: 'low' });
    assert.deepEqual((await loaded(validYaml, keys)).conversation.worker.codex, {});
  });

  it('rejects an empty Codex effort or model', async () => {
    for (const codex of ["{ effort: '' }", "{ model: '' }", '{ effort: 3 }']) {
      assert.match(await failure(`${validYaml}workers: { codex: ${codex} }\n`, keys), /is invalid/);
    }
  });

  it('resolves workers.cwd relative to the config, and defaults to its directory', async () => {
    assert.equal((await loaded(validYaml, keys)).conversation.worker.cwd, directories.at(-1));
    const config = await loaded(`${validYaml}workers: { cwd: .. }\n`, keys);
    assert.equal(config.conversation.worker.cwd, join(directories.at(-1)!, '..'));
  });

  it('rejects a workers.cwd that is not a directory', async () => {
    assert.match(
      await failure(`${validYaml}workers: { cwd: ./missing }\n`, keys),
      /workers\.cwd .*missing is not a directory\./,
    );
    assert.match(
      await failure(`${validYaml}workers: { cwd: ./fluidcast.yaml }\n`, keys),
      /is not a directory/,
    );
  });

  it('rejects an effort Claude Code does not have', async () => {
    assert.match(
      await failure(`${validYaml}workers: { claude: { effort: turbo } }\n`, keys),
      /is invalid/,
    );
  });

  it("finds Claude Code's sessions in CLAUDE_CONFIG_DIR, else in ~/.claude", async () => {
    const custom = await loaded(validYaml, { ...keys, CLAUDE_CONFIG_DIR: '/claude-config' });
    assert.equal(custom.conversation.worker.claudeConfigDir, '/claude-config');
    const fallback = await loaded(
      validYaml,
      { ...keys, CLAUDE_CONFIG_DIR: '' },
      undefined,
      '/home/me',
    );
    assert.equal(fallback.conversation.worker.claudeConfigDir, '/home/me/.claude');
  });

  it('runs the first executable claude on the real PATH, else the bare name', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'fluidcast-bin-'));
    try {
      const empty = join(bin, 'empty');
      const notExecutable = join(bin, 'plain');
      const installed = join(bin, 'installed');
      const shadowed = join(bin, 'later');
      for (const directory of [empty, notExecutable, installed, shadowed]) mkdirSync(directory);
      mkdirSync(join(empty, 'claude'));
      writeFileSync(join(notExecutable, 'claude'), '', { mode: 0o644 });
      writeFileSync(join(installed, 'claude'), '', { mode: 0o755 });
      writeFileSync(join(shadowed, 'claude'), '', { mode: 0o755 });
      const found = await loaded(validYaml, {
        ...keys,
        PATH: [empty, notExecutable, installed, shadowed].join(':'),
      });
      assert.equal(found.conversation.worker.claudeExecutable, join(installed, 'claude'));
      // Only the real environment counts: a .env PATH is never searched.
      const missing = await loaded(validYaml, { ...keys, PATH: empty }, `PATH=${installed}\n`);
      assert.equal(missing.conversation.worker.claudeExecutable, 'claude');
    } finally {
      rmSync(bin, { recursive: true });
    }
  });

  it("loads fluidcast.example.yaml's workers block once uncommented", async () => {
    const example = readFileSync(
      new URL('../../../fluidcast.example.yaml', import.meta.url),
      'utf8',
    );
    const block = /^# workers:\n(?:#.*\n)*/m.exec(example)?.[0];
    assert.ok(block !== undefined);
    const uncommented = block
      .split('\n')
      .map((line) => line.replace(/^# ?/, ''))
      .join('\n');
    const config = await loaded(`${validYaml}${uncommented}`, keys);
    assert.deepEqual(config.conversation.worker.claude, { model: 'opus', effort: 'high' });
    assert.deepEqual(config.conversation.worker.codex, { model: 'gpt-6.1-sol', effort: 'high' });
    assert.equal(config.conversation.worker.cwd, directories.at(-1));
  });

  it('names the missing key variable without leaking other values', async () => {
    const message = await failure(validYaml, {
      FLUIDCAST_OPENAI_COMPATIBLE_API_KEY: 'k',
      OTHER: 'secret-value',
    });
    assert.match(message, /FLUIDCAST_OPENAI_API_KEY/);
    assert.match(message, /providers\.openai\.apiKeyEnv/);
    assert.doesNotMatch(message, /secret-value/);
  });

  it('lists every invalid section', async () => {
    const message = await failure(
      `
llm: { voice: { model: m, provider: { type: gemini } } }
tts: { model: t, format: flac, provider: { type: openai-compatible } }
preset: { voice: alloy }
`,
      keys,
    );
    assert.match(message, /is invalid/);
    for (const path of ['llm', 'format', 'tts', 'voice']) assert.match(message, new RegExp(path));
  });
});

describe('loadConfig with the ChatGPT sign-in', () => {
  const chatGptYaml = `
llm: { voice: { model: m, provider: { type: chatgpt, reasoningEffort: low } } }
tts: { model: t, provider: { type: openai } }
preset: { voice: { name: alloy } }
`;

  /** A fresh home directory, with `credentials` as its ChatGPT sign-in when given. */
  const home = (credentials?: string) => {
    const directory = mkdtempSync(join(tmpdir(), 'fluidcast-home-'));
    directories.push(directory);
    if (credentials !== undefined) {
      mkdirSync(join(directory, '.fluidcast'));
      writeFileSync(join(directory, '.fluidcast', 'chatgpt-auth.json'), credentials);
    }
    return directory;
  };

  const signedIn = () =>
    home(
      JSON.stringify({
        hostId: 'host',
        clientId: 'issued',
        accessToken: 'secret-access-token',
        refreshToken: 'secret-refresh-token',
        // Expired: loading checks the sign-in exists, not that its token is fresh.
        expiresAt: 0,
      }),
    );

  it('resolves to the credential file and needs no LLM API key', async () => {
    const directory = signedIn();
    const config = await loaded(
      chatGptYaml,
      { FLUIDCAST_OPENAI_API_KEY: 'openai-key' },
      undefined,
      directory,
    );
    const llm = config.conversation.llm.voice;
    assert.deepEqual(llm, {
      model: 'm',
      reasoningEffort: 'low',
      type: 'chatgpt',
      credentialsPath: join(directory, '.fluidcast', 'chatgpt-auth.json'),
    });
  });

  it('tells the user to sign in when there is no credential file', async () => {
    const message = await failure(
      chatGptYaml,
      { FLUIDCAST_OPENAI_API_KEY: 'openai-key' },
      undefined,
      home(),
    );
    assert.match(message, /not signed in to ChatGPT/);
    assert.match(message, /pnpm chatgpt:login/);
  });

  it('rejects an invalid credential file without echoing it', async () => {
    const message = await failure(
      chatGptYaml,
      { FLUIDCAST_OPENAI_API_KEY: 'openai-key' },
      undefined,
      home('{"accessToken":"secret-access-token"}'),
    );
    assert.match(message, /is not a valid ChatGPT sign-in/);
    assert.match(message, /pnpm chatgpt:login/);
    assert.doesNotMatch(message, /secret-access-token/);
  });

  it('rejects structured output', async () => {
    const message = await failure(
      chatGptYaml.replace('reasoningEffort: low', 'reasoningEffort: low, structuredOutput: true'),
      { FLUIDCAST_OPENAI_API_KEY: 'openai-key' },
      undefined,
      signedIn(),
    );
    assert.match(
      message,
      /structuredOutput is supported only by the openai-compatible provider type, not chatgpt/,
    );
  });

  it('rejects a reply limit', async () => {
    const message = await failure(
      chatGptYaml.replace('} } }\ntts', '} , maxOutputTokens: 100 } }\ntts'),
      { FLUIDCAST_OPENAI_API_KEY: 'openai-key' },
      undefined,
      signedIn(),
    );
    assert.match(
      message,
      /llm\.voice\.maxOutputTokens is not supported with the chatgpt provider type/,
    );
  });

  it('rejects a providers.chatgpt connection', async () => {
    const message = await failure(
      `providers:\n  chatgpt: { baseUrl: http://127.0.0.1:9/v1 }\n${chatGptYaml}`,
      { FLUIDCAST_OPENAI_API_KEY: 'openai-key' },
      undefined,
      signedIn(),
    );
    assert.match(message, /excess property/);
    assert.match(message, /\["providers"\]\["chatgpt"\]/);
  });

  it("strips only the API-key providers' variables from the worker's environment", async () => {
    const config = await loaded(chatGptYaml, { ...keys, PATH: '/usr/bin' }, undefined, signedIn());
    assert.deepEqual(config.conversation.worker.environment, {
      // Not configured here: the LLM is the ChatGPT sign-in, which has no key variable.
      FLUIDCAST_OPENAI_COMPATIBLE_API_KEY: 'compatible-key',
      PATH: '/usr/bin',
    });
  });
});

describe('loadConfig with Anthropic', () => {
  const anthropicYaml = `
llm: { voice: { model: claude-sonnet-5-5, provider: { type: anthropic, reasoningEffort: low } } }
tts: { model: t, provider: { type: openai } }
preset: { voice: { name: alloy } }
`;
  const anthropicKeys = { ...keys, FLUIDCAST_ANTHROPIC_API_KEY: 'anthropic-key' };

  /** The resolved `anthropic` LLM settings; fails the test for any other type. */
  const anthropic = (config: Config) => {
    const llm = config.conversation.llm.voice;
    return llm.type === 'anthropic' ? llm : assert.fail(llm.type);
  };

  it("reads the key from FLUIDCAST_ANTHROPIC_API_KEY and reaches Anthropic's API by default", async () => {
    const llm = anthropic(await loaded(anthropicYaml, anthropicKeys));
    assert.deepEqual(
      { ...llm, connection: { ...llm.connection, apiKey: Redacted.value(llm.connection.apiKey) } },
      {
        type: 'anthropic',
        model: 'claude-sonnet-5-5',
        reasoningEffort: 'low',
        connection: { apiKey: 'anthropic-key' },
      },
    );
  });

  it('reads the key from a custom apiKeyEnv, and passes the base URL, speed and reply limit', async () => {
    const llm = anthropic(
      await loaded(
        `
providers:
  anthropic: { apiKeyEnv: ANTHROPIC_API_KEY, baseUrl: http://127.0.0.1:9 }
llm:
  voice:
    model: claude-opus-5-5
    maxOutputTokens: 8192
    provider: { type: anthropic, reasoningEffort: max, speed: fast }
tts: { model: t, provider: { type: openai } }
preset: { voice: { name: alloy } }
`,
        { ...keys, ANTHROPIC_API_KEY: 'custom-key' },
      ),
    );
    assert.equal(Redacted.value(llm.connection.apiKey), 'custom-key');
    assert.equal(llm.connection.baseUrl, 'http://127.0.0.1:9');
    assert.equal(llm.reasoningEffort, 'max');
    assert.equal(llm.speed, 'fast');
    assert.equal(llm.maxOutputTokens, 8192);
  });

  it('names the missing key variable and its setting', async () => {
    const message = await failure(anthropicYaml, keys);
    assert.match(message, /FLUIDCAST_ANTHROPIC_API_KEY/);
    assert.match(message, /providers\.anthropic\.apiKeyEnv/);
  });

  it('rejects a temperature, pointing to reasoningEffort', async () => {
    const message = await failure(
      anthropicYaml.replace(
        'reasoningEffort: low } }',
        'reasoningEffort: low }, temperature: 0.7 }',
      ),
      anthropicKeys,
    );
    assert.match(
      message,
      /llm\.voice\.temperature is not supported with the anthropic provider type/,
    );
    assert.match(message, /reasoningEffort/);
  });

  it('rejects structured output', async () => {
    assert.match(
      await failure(
        anthropicYaml.replace(
          'reasoningEffort: low',
          'reasoningEffort: low, structuredOutput: true',
        ),
        anthropicKeys,
      ),
      /structuredOutput is supported only by the openai-compatible provider type, not anthropic/,
    );
  });

  it('rejects an effort Anthropic does not have, and an unknown speed', async () => {
    for (const option of ['reasoningEffort: none', 'reasoningEffort: minimal', 'speed: turbo']) {
      assert.match(
        await failure(anthropicYaml.replace('reasoningEffort: low', option), anthropicKeys),
        /is invalid/,
        option,
      );
    }
  });

  it("loads fluidcast.example.yaml's anthropic llm block once uncommented", async () => {
    const example = readFileSync(
      new URL('../../../fluidcast.example.yaml', import.meta.url),
      'utf8',
    );
    const block = /^ {4}# model: claude.*\n {4}# provider:\n(?: {4}# {3}.*\n)*/m.exec(example)?.[0];
    assert.ok(block !== undefined);
    const llm = block
      .split('\n')
      .map((line) => line.replace(/^( {4})# ?/, '$1'))
      .join('\n');
    const config = await loaded(
      `llm:\n  voice:\n${llm}tts: { model: t, provider: { type: openai } }\npreset: { voice: { name: alloy } }\n`,
      anthropicKeys,
    );
    assert.deepEqual(
      { ...anthropic(config), connection: undefined },
      {
        type: 'anthropic',
        model: 'claude-sonnet-5-5',
        reasoningEffort: 'low',
        connection: undefined,
      },
    );
  });

  it("strips the configured Anthropic key variable from the worker's environment", async () => {
    const config = await loaded(
      `providers:\n  anthropic: { apiKeyEnv: ANTHROPIC_API_KEY }\n${anthropicYaml}`,
      { ...keys, ANTHROPIC_API_KEY: 'custom-key', PATH: '/usr/bin' },
    );
    assert.deepEqual(config.conversation.worker.environment, {
      // Not configured here: the LLM uses ANTHROPIC_API_KEY.
      FLUIDCAST_OPENAI_COMPATIBLE_API_KEY: 'compatible-key',
      PATH: '/usr/bin',
    });
  });

  it('reads an optional tts.speed and rejects non-positive or non-finite values', async () => {
    assert.equal((await loaded(validYaml, keys)).speech.speed, undefined);
    const fast = validYaml.replace(
      'tts: { model: t, provider: { type: openai } }',
      'tts: { model: t, speed: 1.25, provider: { type: openai } }',
    );
    assert.equal((await loaded(fast, keys)).speech.speed, 1.25);
    for (const bad of ['0', '-0.5', '.inf', '.nan']) {
      const invalid = validYaml.replace(
        'tts: { model: t, provider: { type: openai } }',
        `tts: { model: t, speed: ${bad}, provider: { type: openai } }`,
      );
      assert.match(await failure(invalid, keys), /speed/);
    }
  });
});
