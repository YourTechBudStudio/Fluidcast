import type { TransportError } from '@yourtechbudstudio/fluidcast-client';
import type {
  InteractionError,
  WorkerApprovalInteraction,
  WorkerInteraction,
} from '@yourtechbudstudio/fluidcast-tool-agent/schema';

import type { ApprovalPreview } from './prompt-model';

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

/** The shelf's words, following Isagi's. */
export const COPY = {
  collapse: 'Collapse',
  expand: 'Expand',
  more: (count: number) => `+${count} more`,
  moreLabel: (count: number) => `${plural(count, 'more prompt')} waiting`,
  moreChanged: (count: number) => `… ${plural(count, 'more changed line')}`,
  moreLines: (count: number) => `… ${plural(count, 'more line')}`,
  reconnecting: 'Reconnecting to the worker…',
  sending: 'Sending your answer…',
  collapsed: (answered: number, total: number) => `Questions (${answered}/${total} answered)`,
  collapsedOne: 'Question',
  submitTab: 'Submit',
  submitAll: 'Submit answers',
  submit: 'Submit',
  cancel: 'Cancel',
  continue: 'Continue',
  save: 'Save & continue',
  allAnswered: 'All answered · ready',
  answered: (answered: number, total: number) => `${answered}/${total} answered`,
  unanswered: 'Unanswered',
  leftBlank: 'Optional, left blank',
  answerNow: 'Answer now',
  recommended: 'Recommended',
  otherLabel: 'Something else',
  other: 'Type something else… (Enter to save)',
  otherDirect: 'Type something else… (Enter to submit)',
  otherMulti: 'Add your own… (Enter)',
  freeText: 'Type your answer…',
  show: 'Show',
  hide: 'Hide',
  mask: '••••••••••••',
  secretHint: 'Hidden as you type · ',
} as const;

/** The approval's heading: the asking agent by name when it is not the worker's own. */
export const approvalHead = (
  { agentName, title, command }: WorkerApprovalInteraction,
  preview: ApprovalPreview | null,
): string => {
  if (agentName === undefined) return `Needs approval · ${title}`;
  if (command !== null) return `@${agentName} wants to run a command`;
  if (preview?.kind === 'diff') return `@${agentName} wants to edit a file`;
  if (preview?.kind === 'write') return `@${agentName} wants to write a file`;
  return `@${agentName} needs approval · ${title}`;
};

/** What sending a message instead does to the prompt. */
export const dismissHint = (interaction: WorkerInteraction): string =>
  interaction.kind === 'approval'
    ? 'Sending this message will deny the permission.'
    : interaction.questions.length === 1
      ? 'Sending this message will skip the question.'
      : 'Sending this message will skip the questions.';

/** Why an answer did not reach the worker; `null` for a failure with no known cause. */
export const answerFailure = (error: InteractionError | TransportError | null): string => {
  const failed = 'Couldn’t send that answer';
  if (error === null) return `${failed}: something went wrong. Try again?`;
  if (error._tag === 'InteractionError') {
    if (error.message) return `${failed}: ${error.message}`;
    switch (error.reason) {
      case 'Unsupported':
        return `${failed}: this worker doesn’t take answers here.`;
      case 'StaleRequest':
        return `${failed}: the worker is no longer waiting for it.`;
      case 'InvalidResponse':
        return `${failed}: the worker didn’t accept it.`;
    }
  }
  switch (error.reason) {
    case 'Unreachable':
    case 'Closed':
      return `${failed}: the server is out of reach. Try again?`;
    case 'ServerError':
      return `${failed}: the server failed. Try again?`;
    case 'BadRequest':
    case 'Malformed':
      return `${failed}: this page and the server are out of sync.`;
  }
};
