/// <reference types="node" />
/**
 * Opt-in live smoke test against the installed, logged-in `codex`: `FLUIDCAST_CODEX_LIVE=1` runs one
 * tiny turn; `FLUIDCAST_CODEX_LIVE=subagents` also asks for one subagent. Skipped by default, so
 * never part of `pnpm check`. It works in a temporary git repository outside this one, and every
 * app-server it starts is closed by its scope before the test ends.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { Effect, Fiber, Stream } from 'effect';

import type { WorkerObservation } from '@yourtechbudstudio/fluidcast-tool-agent';

import { codexWorker } from './index.ts';

const live = process.env['FLUIDCAST_CODEX_LIVE'];

const tempRepo = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fluidcast-codex-live-')));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  return dir;
};

/** Runs one worker until its first `Settled`, then closes it. */
const turn = (text: string) =>
  Effect.gen(function* () {
    const cwd = tempRepo();
    const worker = yield* codexWorker({ cwd, effort: 'low' });
    const collecting = yield* worker.observe.pipe(
      Stream.takeUntil((obs) => obs._tag === 'Settled'),
      Stream.runCollect,
      Effect.timeout('3 minutes'),
      Effect.forkChild,
    );
    yield* Effect.yieldNow;
    yield* worker.send({ id: crypto.randomUUID(), prompt: text, modifiers: [] });
    const observations = (yield* Fiber.join(collecting)) as ReadonlyArray<WorkerObservation>;
    return { cwd, observations };
  }).pipe(Effect.scoped);

const sessionOf = (observations: ReadonlyArray<WorkerObservation>) => {
  const started = observations.find((obs) => obs._tag === 'SessionStarted');
  assert.ok(started?._tag === 'SessionStarted');
  return started.sessionId;
};

describe(
  'codex live',
  { skip: live === undefined ? 'set FLUIDCAST_CODEX_LIVE to run' : false },
  () => {
    it('runs one tiny turn, settles, and reads it back', { timeout: 300_000 }, async () => {
      const { cwd, observations } = await Effect.runPromise(
        turn('Reply with exactly the word: pong'),
      );
      console.log(JSON.stringify(observations));
      const sessionId = sessionOf(observations);
      assert.ok(observations.some((obs) => obs._tag === 'Consumed'));
      assert.ok(
        observations.some(
          (obs) =>
            obs._tag === 'Entry' && obs.entry._tag === 'text' && /pong/i.test(obs.entry.text),
        ),
      );
      assert.ok(
        observations.some(
          (obs) =>
            obs._tag === 'Entry' && obs.entry._tag === 'turnEnd' && obs.entry.outcome === 'success',
        ),
      );
      const snapshot = await Effect.runPromise(
        Effect.gen(function* () {
          const resumed = yield* codexWorker({ cwd, sessionId });
          return yield* Stream.runHead(resumed.observe);
        }).pipe(Effect.scoped),
      );
      assert.equal(snapshot._tag, 'Some');
      assert.equal(snapshot.value._tag, 'Snapshot');
      assert.ok(snapshot.value.history.some((entry) => entry._tag === 'prompt'));
    });

    it(
      'waits for a subagent and nests it, live and stored',
      {
        timeout: 300_000,
        skip: live === 'subagents' ? false : 'set FLUIDCAST_CODEX_LIVE=subagents',
      },
      async () => {
        const { cwd, observations } = await Effect.runPromise(
          turn(
            'Spawn exactly one subagent with the prompt "Reply with exactly the word: pong" and wait for it. Then reply with exactly: done',
          ),
        );
        console.log(JSON.stringify(observations));
        const sessionId = sessionOf(observations);
        const nested = observations.filter(
          (obs) => obs._tag === 'Entry' && obs.entry.parentToolUseId !== null,
        );
        assert.ok(nested.length > 0, 'subagent entries');
        const snapshot = await Effect.runPromise(
          Effect.gen(function* () {
            const resumed = yield* codexWorker({ cwd, sessionId });
            return yield* Stream.runHead(resumed.observe);
          }).pipe(Effect.scoped),
        );
        assert.equal(snapshot._tag, 'Some');
        assert.equal(snapshot.value._tag, 'Snapshot');
        assert.ok(snapshot.value.history.some((entry) => entry.parentToolUseId !== null));
      },
    );
  },
);
