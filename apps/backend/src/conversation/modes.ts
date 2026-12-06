/**
 * The reference app's two modes, hard-coded: it has no profiles. New brainstorm starts a fresh
 * worker on the brainstorming skill; Continue resumes a stored session of the chosen agent (Claude
 * Code or Codex).
 */
import {
  renderHandoff,
  type Handoff,
  type HandoffPrompt,
} from '@yourtechbudstudio/fluidcast-tool-agent';

/** The skill a new brainstorm's worker starts with. Hard-coded: the reference app has no profiles. */
export const brainstormSkill = 'brainstorming';
export const brainstormOpening = "Let's brainstorm this in phases.";

/**
 * New brainstorm's hook: the first hand-off starts the brainstorming skill with the opening line,
 * which each worker writes in its own syntax: Claude Code receives `/brainstorming Let's
 * brainstorm this in phases.\n\n<hand-off>`, Codex the same with `$brainstorming`. A skill the
 * listener typed on that first message is ignored, and the hand-off is the normal text
 * (`renderHandoff`), so what they typed reaches the worker word for word, with the narration. Later
 * hand-offs pass the listener's typed skill through.
 */
export const brainstormHook = (handoff: Handoff): HandoffPrompt =>
  handoff.isFirstMessage
    ? {
        prompt: `${brainstormOpening}\n\n${renderHandoff(handoff)}`,
        modifiers: [{ name: brainstormSkill }],
      }
    : { prompt: handoff.rendered, modifiers: handoff.modifiers };
