import { Layer } from 'effect';
import type { HttpClient } from 'effect/http';

import type { AudioFormat, SpeechSynthesizer } from '@yourtechbudstudio/fluidcast-core/speech';
import * as OpenAiSpeech from '@yourtechbudstudio/fluidcast-core/speech/openai';

import { type Connection, openAiClientLayer } from '../providers.ts';

/** The speech slice's resolved config: defaults applied and the provider's key read. */
export interface SpeechConfig {
  readonly model: string;
  readonly format: AudioFormat;
  readonly speed?: number;
  readonly connection: Connection;
}

/** Core's OpenAI `SpeechSynthesizer` for the configured connection. */
export const synthesizerLayer = (
  config: SpeechConfig,
): Layer.Layer<SpeechSynthesizer, never, HttpClient.HttpClient> =>
  OpenAiSpeech.layer({
    model: config.model,
    ...(config.speed === undefined ? {} : { speed: config.speed }),
  }).pipe(Layer.provide(openAiClientLayer(config.connection)));
