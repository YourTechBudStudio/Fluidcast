import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Schema } from 'effect';

import {
  forwardErrorMarker,
  forwardErrorMessage,
  forwardErrorParts,
  ForwardInput,
  InteractionError,
  TranscriptMessageJson,
  WorkerInteractionResponseJson,
  WorkerSummaryJson,
  type WorkerApprovalInteraction,
  type WorkerInteractionResponse,
  type WorkerQuestionInteraction,
  type WorkerSummary,
} from './schema.ts';

describe('forward error text', () => {
  it('builds the error line, the marker and the messages, and splits them back', () => {
    const message = forwardErrorMessage({
      outcome: 'error_max_turns',
      messages: ['First.', 'Second.'],
    });
    assert.equal(
      message,
      `The work stopped with an error (error_max_turns).\n\n${forwardErrorMarker}\n\nFirst.\n\nSecond.`,
    );
    assert.deepEqual(forwardErrorParts(message), {
      error: 'The work stopped with an error (error_max_turns).',
      written: 'First.\n\nSecond.',
    });
  });

  it('has no marker and no written text when the worker wrote nothing', () => {
    const message = forwardErrorMessage({
      outcome: 'error_during_execution',
      messages: [],
    });
    assert.equal(message, 'The work stopped with an error (error_during_execution).');
    assert.deepEqual(forwardErrorParts(message), { error: message, written: null });
  });

  it('puts the usage limit reset time on the error line, before the marker', () => {
    const message = forwardErrorMessage({
      outcome: 'usage_limit',
      resetsAt: 1_790_000_000,
      messages: ['Partial.'],
    });
    assert.deepEqual(forwardErrorParts(message), {
      error:
        'The work stopped with an error (usage_limit). The usage limit resets at 2026-09-21T14:13:20.000Z.',
      written: 'Partial.',
    });
  });

  it('splits at the first marker line even when the worker wrote the marker phrase', () => {
    const written = `Notes.\n\n${forwardErrorMarker}\n\nQuoted.`;
    const message = forwardErrorMessage({ outcome: 'x', messages: [written] });
    assert.deepEqual(forwardErrorParts(message), {
      error: 'The work stopped with an error (x).',
      written,
    });
  });
});

describe('forward input', () => {
  const decode = Schema.decodeUnknownSync(ForwardInput);

  it('is empty, and accepts fields the model adds', () => {
    assert.deepEqual(decode({}), {});
    assert.doesNotThrow(() => decode({ task: 'stray' }));
    assert.deepEqual(Object.keys(ForwardInput.fields), []);
  });
});

describe('Worker stream messages', () => {
  it('round-trip as JSON text', () => {
    const summary: WorkerSummary = {
      _tag: 'WorkerSummary',
      status: 'working',
      sessionId: 's',
      backgroundTasks: 2,
      activeInteraction: null,
      waitingInteractions: 0,
    };
    assert.deepEqual(
      Schema.decodeSync(WorkerSummaryJson)(Schema.encodeSync(WorkerSummaryJson)(summary)),
      summary,
    );
    const pending: WorkerSummary = { ...summary, sessionId: null };
    assert.deepEqual(
      Schema.decodeSync(WorkerSummaryJson)(Schema.encodeSync(WorkerSummaryJson)(pending)),
      pending,
    );
    const snapshot = {
      _tag: 'TranscriptSnapshot' as const,
      entries: [
        {
          _tag: 'prompt' as const,
          parentToolUseId: null,
          source: 'fluidcast' as const,
          text: 'Hi',
        },
        { _tag: 'thinking' as const, parentToolUseId: 'call_1', summary: '' },
        { _tag: 'turnEnd' as const, parentToolUseId: null, outcome: 'usage_limit', resetsAt: 1 },
      ],
    };
    assert.deepEqual(
      Schema.decodeSync(TranscriptMessageJson)(Schema.encodeSync(TranscriptMessageJson)(snapshot)),
      snapshot,
    );
  });

  it('round-trip approval and question interactions and responses as JSON text', () => {
    const approval: WorkerApprovalInteraction = {
      kind: 'approval',
      requestId: 'req-1',
      toolName: 'Bash',
      title: 'Run tests',
      command: 'pnpm test',
      cwd: '/repo',
      detail: 'Runs the unit test suite.',
      options: [
        { id: 'allow', label: 'Allow once', kind: 'allow_once', shortcutDigit: 1 },
        { id: 'always', label: 'Always allow', kind: 'allow_always', shortcutDigit: 2 },
        { id: 'deny', label: 'Deny', kind: 'deny', shortcutDigit: 3 },
      ],
      requestedAt: 1_700_000_000_000,
      agentName: 'Claude',
    };
    const withApproval: WorkerSummary = {
      _tag: 'WorkerSummary',
      status: 'working',
      sessionId: 's',
      backgroundTasks: 0,
      activeInteraction: approval,
      waitingInteractions: 2,
    };
    assert.deepEqual(
      Schema.decodeSync(WorkerSummaryJson)(Schema.encodeSync(WorkerSummaryJson)(withApproval)),
      withApproval,
    );

    const question: WorkerQuestionInteraction = {
      kind: 'question',
      requestId: 'req-2',
      toolUseId: 'tu-1',
      title: 'Clarify deployment',
      questions: [
        {
          id: 'env',
          tabLabel: 'Environment',
          question: 'Which environment?',
          multiSelect: false,
          allowCustomAnswer: true,
          isSecret: false,
          options: [
            { id: 'staging', label: 'Staging', description: 'Pre-prod', recommended: true },
            { id: 'prod', label: 'Production', description: null, recommended: false },
          ],
          multiline: false,
          allowEmpty: false,
          placeholder: 'Pick one',
          defaultValue: null,
        },
        {
          id: 'reason',
          tabLabel: 'Reason',
          question: 'Why production?',
          multiSelect: false,
          allowCustomAnswer: true,
          isSecret: false,
          options: [],
          multiline: true,
          allowEmpty: true,
          visibleWhen: [{ questionId: 'env', op: 'eq', value: 'prod' }],
        },
      ],
      requestedAt: 1_700_000_001_000,
    };
    const withQuestion: WorkerSummary = {
      _tag: 'WorkerSummary',
      status: 'working',
      sessionId: 's',
      backgroundTasks: 1,
      activeInteraction: question,
      waitingInteractions: 0,
    };
    assert.deepEqual(
      Schema.decodeSync(WorkerSummaryJson)(Schema.encodeSync(WorkerSummaryJson)(withQuestion)),
      withQuestion,
    );

    const approvalResponse: WorkerInteractionResponse = { kind: 'approval', optionId: 'allow' };
    assert.deepEqual(
      Schema.decodeSync(WorkerInteractionResponseJson)(
        Schema.encodeSync(WorkerInteractionResponseJson)(approvalResponse),
      ),
      approvalResponse,
    );

    const questionResponse: WorkerInteractionResponse = {
      kind: 'question',
      cancelled: false,
      answers: { env: ['staging'], reason: [] },
    };
    assert.deepEqual(
      Schema.decodeSync(WorkerInteractionResponseJson)(
        Schema.encodeSync(WorkerInteractionResponseJson)(questionResponse),
      ),
      questionResponse,
    );

    const error = new InteractionError({ reason: 'StaleRequest', message: 'Already resolved.' });
    assert.deepEqual(
      Schema.decodeSync(InteractionError)(Schema.encodeSync(InteractionError)(error)),
      error,
    );
  });
});
