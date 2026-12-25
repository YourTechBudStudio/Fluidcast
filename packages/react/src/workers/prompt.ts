import { useAtomSet, useAtomValue } from '@effect/atom-react';
import { Effect, Option } from 'effect';
import { AsyncResult, Atom } from 'effect/reactivity';
import { useMemo } from 'react';

import type { TransportError } from '@yourtechbudstudio/fluidcast-client';
import type {
  InteractionError,
  WorkerInteraction,
  WorkerInteractionResponse,
} from '@yourtechbudstudio/fluidcast-tool-agent/schema';

import { clientRuntime, WorkerFeed } from '../connection';
import { answerFailure } from './prompt-copy';
import { workerAtom } from './state';

/**
 * This instance's answer to one prompt. It stays `pending` once the worker took it: the prompt closes only when the
 * worker's status stops reporting it.
 */
interface PromptAnswer {
  readonly requestId: string;
  readonly pending: boolean;
  readonly error: string | null;
}

const answerAtom = Atom.make<PromptAnswer | null>(null).pipe(Atom.keepAlive);

/** Whether the host can answer prompts at all. */
const answerableAtom = clientRuntime
  .atom(Effect.map(Effect.service(WorkerFeed), (feed) => feed.respondToPrompt !== undefined))
  .pipe(Atom.keepAlive);

interface Respond {
  readonly requestId: string;
  readonly response: WorkerInteractionResponse;
  /** The listener moved on with a message, so a prompt that already closed is no failure. */
  readonly dismissal: boolean;
}

// Reads and writes go through the registry: a later call disposes an earlier run's `get`, whose writes are then
// dropped, and its answer would stay pending for good.
// Concurrent: answering a promoted prompt must not abort the previous prompt's request. Each run writes the answer
// state only while it is still its own prompt's.
const respondAtom = clientRuntime.fn(
  ({ requestId, response, dismissal }: Respond, { registry }) =>
    Effect.gen(function* () {
      const respond = (yield* WorkerFeed).respondToPrompt;
      const current = registry.get(answerAtom);
      if (respond === undefined || (current?.requestId === requestId && current.pending)) return;
      // A dismissal may come for a prompt that has already given way to the next one.
      const active = registry.get(workerAtom).data?.activeInteraction?.requestId;
      if (active !== requestId) return;
      registry.set(answerAtom, { requestId, pending: true, error: null });
      const failed = (error: string | null) =>
        Effect.sync(() => {
          if (registry.get(answerAtom)?.requestId === requestId)
            registry.set(answerAtom, { requestId, pending: false, error });
        });
      yield* Effect.suspend(() => respond(requestId, response)).pipe(
        Effect.catch((error: InteractionError | TransportError) =>
          Effect.logWarning('worker prompt not answered').pipe(
            Effect.annotateLogs({ requestId, error: error._tag, reason: error.reason }),
            Effect.andThen(
              failed(
                dismissal && error._tag === 'InteractionError' && error.reason === 'StaleRequest'
                  ? null
                  : answerFailure(error),
              ),
            ),
          ),
        ),
        Effect.catchDefect(() => failed(answerFailure(null))),
      );
    }),
  { concurrent: true },
);

/** The prompt the listener can answer now, and this instance's answer to it. */
export interface WorkerPrompt {
  readonly interaction: WorkerInteraction;
  /** Further prompts queued behind this one. */
  readonly waiting: number;
  /** The status feed is live, so the prompt is current; without it nothing is sent. */
  readonly connected: boolean;
  readonly pending: boolean;
  readonly error: string | null;
}

const promptAtom = Atom.make((get): WorkerPrompt | null => {
  const answerable = Option.getOrElse(AsyncResult.value(get(answerableAtom)), () => false);
  const { data, connection } = get(workerAtom);
  const interaction = data?.activeInteraction;
  if (!answerable || data === undefined || !interaction) return null;
  const answer = get(answerAtom);
  const own = answer?.requestId === interaction.requestId ? answer : null;
  return {
    interaction,
    waiting: data.waitingInteractions,
    connected: connection === 'live',
    pending: own?.pending ?? false,
    error: own?.error ?? null,
  };
});

/**
 * Whether the listener has prompts to answer, across a whole queue: the worker may report one closed before the next is
 * active, and one still counted as waiting keeps this true through that gap.
 */
export const promptingAtom = Atom.make((get): boolean => {
  if (get(promptAtom) !== null) return true;
  const answerable = Option.getOrElse(AsyncResult.value(get(answerableAtom)), () => false);
  return answerable && (get(workerAtom).data?.waitingInteractions ?? 0) > 0;
});

export interface PromptCommands {
  readonly respond: (requestId: string, response: WorkerInteractionResponse) => void;
  /** Turns a prompt down because the listener sent a message instead. */
  readonly dismiss: (requestId: string, response: WorkerInteractionResponse) => void;
}

/** The answerable prompt, or `null` when there is none or the host cannot answer prompts, and how to answer it. */
export function useWorkerPrompt(): readonly [WorkerPrompt | null, PromptCommands] {
  const prompt = useAtomValue(promptAtom);
  const respond = useAtomSet(respondAtom);
  const commands = useMemo(
    (): PromptCommands => ({
      respond: (requestId, response) => respond({ requestId, response, dismissal: false }),
      dismiss: (requestId, response) => respond({ requestId, response, dismissal: true }),
    }),
    [respond],
  );
  return [prompt, commands];
}
