import { type ComposerMode, type Presentation, statusLineMustShow } from '../conversation';

const REDIRECT: Partial<Record<ComposerMode, ComposerMode>> = {
  busy: 'redirect',
  retryClip: 'redirectClip',
};

/**
 * What the player shows of the conversation while the worker waits on a prompt. The conversation does not know about
 * prompts, and nothing here enters it.
 * - `waiting` (a current prompt): the visual rests, as for the voice's own question. A failure, a pause or a lost
 *   connection still speaks first, as in the status line.
 * - `answerable` (the shelf is up): a busy composer, or one stopped at a failed clip, still takes a message, which
 *   redirects.
 */
export const withPrompt = (
  presentation: Pick<Presentation, 'visual' | 'composer' | 'status'>,
  prompt: { readonly waiting: boolean; readonly answerable: boolean },
): Pick<Presentation, 'visual' | 'composer'> => ({
  visual: prompt.waiting && !statusLineMustShow(presentation.status) ? 'idle' : presentation.visual,
  composer: prompt.answerable
    ? (REDIRECT[presentation.composer] ?? presentation.composer)
    : presentation.composer,
});
