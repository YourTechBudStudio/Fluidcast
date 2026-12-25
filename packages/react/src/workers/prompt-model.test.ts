import assert from 'node:assert/strict';

import { describe, it } from 'vitest';

import type {
  QuestionItem,
  WorkerInteraction,
  WorkerQuestionInteraction,
} from '@yourtechbudstudio/fluidcast-tool-agent/schema';

import {
  adjacentTab,
  answeredCount,
  approvalPreview,
  canSubmitQuestions,
  customValue,
  dismissResponseFor,
  initialQuestionProgress,
  isAnswered,
  isSingleQuestion,
  isVisible,
  nextTab,
  pickOption,
  reviewText,
  saveText,
  settleTab,
  shelfKeyAction,
  submittedAnswers,
  visibleQuestions,
} from './prompt-model';

const option = (id: string, label = id) => ({ id, label, description: null, recommended: false });

const single: QuestionItem = {
  id: 'scope',
  tabLabel: 'Scope',
  question: 'Which scope?',
  multiSelect: false,
  allowCustomAnswer: true,
  isSecret: false,
  options: [option('a', 'Alpha'), option('b', 'Beta')],
};
const multi: QuestionItem = {
  id: 'checks',
  tabLabel: 'Checks',
  question: 'Which checks?',
  multiSelect: true,
  allowCustomAnswer: false,
  isSecret: false,
  options: [option('lint'), option('test'), option('e2e')],
};
const secret: QuestionItem = {
  id: 'token',
  tabLabel: 'Token',
  question: 'Paste the token',
  multiSelect: false,
  allowCustomAnswer: false,
  isSecret: true,
  options: [],
};
const questions = [single, multi, secret];
const interaction: WorkerQuestionInteraction = {
  kind: 'question',
  requestId: 'q1',
  title: 'Scope',
  questions,
  requestedAt: 1,
};

describe('question progress', () => {
  it('a single-select pick answers and moves to the next unanswered tab', () => {
    const next = pickOption(questions, initialQuestionProgress, 1);
    assert.deepEqual(next, { tab: 1, answers: { scope: ['b'] } });
  });

  it('a multi-select pick toggles and stays', () => {
    const at = { tab: 1, answers: {} };
    const once = pickOption(questions, at, 0);
    const twice = pickOption(questions, pickOption(questions, once, 2), 0);
    assert.deepEqual(once, { tab: 1, answers: { checks: ['lint'] } });
    assert.deepEqual(twice.answers, { checks: ['e2e'] });
    assert.equal(twice.tab, 1);
  });

  it('a write-in replaces the choice; free text answers a 0-option question', () => {
    const withOther = saveText(questions, { tab: 0, answers: { scope: ['a'] } }, '  Gamma ');
    assert.deepEqual(withOther.answers.scope, ['Gamma']);
    assert.equal(customValue(single, withOther.answers.scope), 'Gamma');
    const typed = saveText(questions, { tab: 2, answers: {} }, 'sk-123');
    assert.deepEqual(typed.answers.token, ['sk-123']);
    assert.equal(saveText(questions, { tab: 1, answers: {} }, 'nope').answers.checks, undefined);
  });

  it('after the last unanswered question the Submit tab is next', () => {
    const answers = { scope: ['a'], checks: ['lint'] };
    assert.equal(saveText(questions, { tab: 2, answers }, 'x').tab, 3);
    assert.equal(answeredCount(questions, { ...answers, token: ['x'] }), 3);
  });

  it('review masks secrets and shows labels; submitted answers drop blanks', () => {
    assert.equal(reviewText(secret, ['sk-123'], '•••'), '•••');
    assert.equal(reviewText(single, ['b'], '•••'), 'Beta');
    assert.deepEqual(submittedAnswers(questions, { scope: ['a'], checks: [], token: [' '] }), {
      scope: ['a'],
    });
  });
});

// An OpenCode-shaped conditional form: `kind` gates `detail`; `notes` is optional free text.
const kind: QuestionItem = {
  id: 'kind',
  tabLabel: 'Kind',
  question: 'What kind?',
  multiSelect: false,
  allowCustomAnswer: false,
  isSecret: false,
  options: [option('bug'), option('feature')],
};
const detail: QuestionItem = {
  id: 'detail',
  tabLabel: 'Detail',
  question: 'Steps to reproduce?',
  multiSelect: false,
  allowCustomAnswer: false,
  isSecret: false,
  options: [],
  visibleWhen: [{ questionId: 'kind', op: 'eq', value: 'bug' }],
};
const notes: QuestionItem = {
  id: 'notes',
  tabLabel: 'Notes',
  question: 'Anything else?',
  multiSelect: false,
  allowCustomAnswer: false,
  isSecret: false,
  options: [],
  allowEmpty: true,
  multiline: true,
};
const form = [kind, detail, notes];
const formInteraction: WorkerQuestionInteraction = {
  kind: 'question',
  requestId: 'f1',
  title: 'Report',
  questions: form,
  requestedAt: 1,
};

describe('conditional questions (visibleWhen)', () => {
  it('eq and neq hold against an earlier answer; unanswered fails eq and holds neq', () => {
    const neq: QuestionItem = {
      ...detail,
      id: 'other',
      visibleWhen: [{ questionId: 'kind', op: 'neq', value: 'bug' }],
    };
    const qs = [kind, detail, neq];
    assert.equal(isVisible(detail, qs, {}), false);
    assert.equal(isVisible(neq, qs, {}), true);
    assert.equal(isVisible(detail, qs, { kind: ['bug'] }), true);
    assert.equal(isVisible(neq, qs, { kind: ['bug'] }), false);
    assert.equal(isVisible(detail, qs, { kind: ['feature'] }), false);
    assert.equal(isVisible(neq, qs, { kind: ['feature'] }), true);
    assert.equal(isVisible(kind, qs, {}), true);
  });

  it('every condition must hold (AND), and a chain follows hidden references', () => {
    const chained: QuestionItem = {
      ...notes,
      id: 'chained',
      visibleWhen: [{ questionId: 'detail', op: 'neq', value: 'skip' }],
    };
    const both: QuestionItem = {
      ...notes,
      id: 'both',
      visibleWhen: [
        { questionId: 'kind', op: 'eq', value: 'bug' },
        { questionId: 'detail', op: 'eq', value: 'crash' },
      ],
    };
    const qs = [kind, detail, chained, both];
    // `detail` keeps an answer while hidden; a hidden reference still counts as unanswered.
    const hiddenDetail = { kind: ['feature'], detail: ['crash'] };
    assert.equal(isVisible(both, qs, hiddenDetail), false);
    assert.equal(isVisible(chained, qs, { kind: ['feature'], detail: ['skip'] }), true);
    assert.equal(isVisible(both, qs, { kind: ['bug'], detail: ['crash'] }), true);
    assert.equal(isVisible(both, qs, { kind: ['bug'], detail: ['other'] }), false);
  });

  it('unknown and later references count as unanswered', () => {
    const unknown: QuestionItem = {
      ...detail,
      visibleWhen: [{ questionId: 'ghost', op: 'eq', value: 'x' }],
    };
    const forward: QuestionItem = {
      ...detail,
      id: 'forward',
      visibleWhen: [{ questionId: 'notes', op: 'eq', value: 'x' }],
    };
    assert.equal(isVisible(unknown, [kind, unknown], { ghost: ['x'] }), false);
    assert.equal(isVisible(forward, [forward, notes], { notes: ['x'] }), false);
  });

  it('a multi-select reference equals a value only when exactly that one is chosen', () => {
    const gated: QuestionItem = {
      ...detail,
      visibleWhen: [{ questionId: 'checks', op: 'eq', value: 'lint' }],
    };
    const qs = [multi, gated];
    assert.equal(isVisible(gated, qs, { checks: ['lint'] }), true);
    assert.equal(isVisible(gated, qs, { checks: ['lint', 'test'] }), false);
    assert.equal(isVisible(gated, qs, { checks: [] }), false);
  });

  it('tabs, counts and Submit follow the visible questions only', () => {
    assert.deepEqual(
      visibleQuestions(form, {}).map((q) => q.id),
      ['kind', 'notes'],
    );
    assert.deepEqual(
      visibleQuestions(form, { kind: ['bug'] }).map((q) => q.id),
      ['kind', 'detail', 'notes'],
    );
    // Hidden `detail` never gates Submit; optional `notes` never does either.
    assert.equal(canSubmitQuestions(form, { kind: ['feature'] }), true);
    assert.equal(canSubmitQuestions(form, { kind: ['bug'] }), false);
    assert.equal(canSubmitQuestions(form, { kind: ['bug'], detail: ['boom'] }), true);
    assert.equal(answeredCount(form, { kind: ['feature'], detail: ['stale'] }), 1);
    // Picking `feature` skips the hidden tab and lands on optional `notes`, never auto-skipped.
    assert.equal(pickOption(form, initialQuestionProgress, 1).tab, 2);
    assert.equal(pickOption(form, initialQuestionProgress, 0).tab, 1);
    assert.equal(nextTab(form, { kind: ['feature'], notes: [''] }, 0), 3);
  });

  it('arrows step over hidden tabs; a hidden active tab hands over to the next visible one', () => {
    assert.equal(adjacentTab(form, { kind: ['feature'] }, 0, 1), 2);
    assert.equal(adjacentTab(form, { kind: ['feature'] }, 2, -1), 0);
    assert.equal(adjacentTab(form, {}, 3, 1), 3);
    assert.deepEqual(settleTab(form, { tab: 1, answers: { kind: ['feature'] } }).tab, 2);
    const last = [kind, detail];
    assert.equal(settleTab(last, { tab: 1, answers: { kind: ['feature'] } }).tab, 2);
    const shown = { tab: 1, answers: { kind: ['bug'] } };
    assert.equal(settleTab(form, shown), shown);
  });

  it('an answer kept while hidden comes back, but is never submitted while hidden', () => {
    const answers = { kind: ['feature'], detail: ['steps'] };
    assert.deepEqual(submittedAnswers(form, answers), { kind: ['feature'] });
    assert.deepEqual(submittedAnswers(form, { ...answers, kind: ['bug'] }), {
      kind: ['bug'],
      detail: ['steps'],
    });
  });
});

describe('optional free text (allowEmpty) and verbatim text', () => {
  it('an explicit "" is an answer; untouched is not, yet never blocks Submit', () => {
    assert.equal(isAnswered(notes, ['']), true);
    assert.equal(isAnswered(notes, undefined), false);
    assert.equal(isAnswered(detail, ['  ']), false);
    assert.equal(canSubmitQuestions([notes], {}), true);
  });

  it('saving keeps the text exactly, blank and newlines included', () => {
    const blank = saveText(form, { tab: 2, answers: { kind: ['feature'] } }, '');
    assert.deepEqual(blank.answers.notes, ['']);
    assert.equal(blank.tab, 3);
    const lines = saveText(form, { tab: 2, answers: {} }, '  one\n\ntwo  ');
    assert.deepEqual(lines.answers.notes, ['  one\n\ntwo  ']);
    // A required field still trims and ignores blank saves.
    const required = saveText(form, { tab: 1, answers: { kind: ['bug'] } }, '   ');
    assert.equal(required.answers.detail, undefined);
  });

  it('submits [""] for an explicit blank, omits an untouched optional field', () => {
    assert.deepEqual(submittedAnswers(form, { kind: ['feature'], notes: [''] }), {
      kind: ['feature'],
      notes: [''],
    });
    assert.deepEqual(submittedAnswers(form, { kind: ['feature'] }), { kind: ['feature'] });
  });

  it('a payload without the new fields keeps the old rules', () => {
    assert.equal(isVisible(secret, questions, {}), true);
    assert.equal(canSubmitQuestions(questions, { scope: ['a'], checks: ['lint'] }), false);
  });
});

describe('a lone question answers directly', () => {
  const lone = (question: QuestionItem): WorkerQuestionInteraction => ({
    ...interaction,
    questions: [question],
  });

  it('the layout counts every question, never the visible ones', () => {
    assert.equal(isSingleQuestion(lone(single)), true);
    assert.equal(isSingleQuestion(formInteraction), false);
    // Only `kind` is visible here before any answer reveals more, yet the form stays tabbed.
    const twoWithOneHidden = { ...formInteraction, questions: [kind, detail] };
    assert.equal(visibleQuestions(twoWithOneHidden.questions, {}).length, 1);
    assert.equal(isSingleQuestion(twoWithOneHidden), false);
    assert.deepEqual(shelfKeyAction(twoWithOneHidden, initialQuestionProgress, 'ArrowRight'), {
      type: 'tab',
      tab: 2,
    });
  });

  it('a single-select digit picks and submits; arrows do nothing', () => {
    assert.deepEqual(shelfKeyAction(lone(single), initialQuestionProgress, '2'), {
      type: 'pickAndSubmit',
      index: 1,
    });
    assert.deepEqual(shelfKeyAction(lone(single), initialQuestionProgress, '3'), {
      type: 'focusOther',
    });
    assert.equal(shelfKeyAction(lone(single), initialQuestionProgress, '4'), null);
    assert.equal(shelfKeyAction(lone(single), initialQuestionProgress, 'ArrowRight'), null);
    assert.equal(shelfKeyAction(lone(single), initialQuestionProgress, 'Enter'), null);
  });

  it('a multi-select digit toggles; Enter submits once it can', () => {
    assert.deepEqual(shelfKeyAction(lone(multi), initialQuestionProgress, '1'), {
      type: 'pick',
      index: 0,
    });
    assert.equal(shelfKeyAction(lone(multi), initialQuestionProgress, 'Enter'), null);
    assert.deepEqual(
      shelfKeyAction(lone(multi), { tab: 0, answers: { checks: ['lint'] } }, 'Enter'),
      { type: 'submit' },
    );
  });

  it('a free-text question leaves keys to its field', () => {
    assert.equal(shelfKeyAction(lone(notes), initialQuestionProgress, '1'), null);
    assert.equal(shelfKeyAction(lone(notes), initialQuestionProgress, 'Enter'), null);
  });
});

describe('shelfKeyAction', () => {
  it('arrows clamp across the tabs, Submit included', () => {
    assert.equal(shelfKeyAction(interaction, { tab: 0, answers: {} }, 'ArrowLeft'), null);
    assert.deepEqual(shelfKeyAction(interaction, { tab: 2, answers: {} }, 'ArrowRight'), {
      type: 'tab',
      tab: 3,
    });
    assert.equal(shelfKeyAction(interaction, { tab: 3, answers: {} }, 'ArrowRight'), null);
  });

  it('digits pick options, N+1 focuses the write-in only when one is allowed', () => {
    assert.deepEqual(shelfKeyAction(interaction, initialQuestionProgress, '2'), {
      type: 'pick',
      index: 1,
    });
    assert.deepEqual(shelfKeyAction(interaction, initialQuestionProgress, '3'), {
      type: 'focusOther',
    });
    assert.equal(shelfKeyAction(interaction, { tab: 1, answers: {} }, '4'), null);
    assert.equal(shelfKeyAction(interaction, { tab: 2, answers: {} }, '1'), null);
  });

  it('Enter submits only when every question is answered', () => {
    const partial = { tab: 3, answers: { scope: ['a'] } };
    const full = { tab: 3, answers: { scope: ['a'], checks: ['lint'], token: ['x'] } };
    assert.equal(shelfKeyAction(interaction, partial, 'Enter'), null);
    assert.deepEqual(shelfKeyAction(interaction, full, 'Enter'), { type: 'submit' });
  });

  it('Enter on a multi-select tab moves on', () => {
    assert.deepEqual(
      shelfKeyAction(interaction, { tab: 1, answers: { checks: ['lint'] } }, 'Enter'),
      { type: 'tab', tab: 2 },
    );
  });

  it('approval digits follow each option’s shortcut digit', () => {
    const approval: WorkerInteraction = {
      kind: 'approval',
      requestId: 'a1',
      toolName: 'Bash',
      title: 'Run it',
      command: 'ls',
      cwd: null,
      detail: null,
      options: [
        { id: 'allow_once', label: 'Allow once', kind: 'allow_once', shortcutDigit: 1 },
        { id: 'deny', label: 'Deny', kind: 'deny', shortcutDigit: 2 },
      ],
      requestedAt: 1,
    };
    assert.deepEqual(shelfKeyAction(approval, initialQuestionProgress, '2'), {
      type: 'approve',
      optionId: 'deny',
    });
    assert.equal(shelfKeyAction(approval, initialQuestionProgress, '3'), null);
  });
});

describe('approvalPreview', () => {
  const json = (value: unknown) => JSON.stringify(value, null, 2);

  it('an Edit is its path and a diff of old against new', () => {
    const preview = approvalPreview(
      'Edit',
      json({
        file_path: '/repo/src/a.ts',
        old_string: 'const a = 1;\nconst b = 2;',
        new_string: 'const a = 1;\nconst b = 3;',
        replace_all: false,
      }),
    );
    assert.deepEqual(preview, {
      kind: 'diff',
      path: '/repo/src/a.ts',
      lines: [
        { kind: 'ctx', text: 'const a = 1;' },
        { kind: 'del', text: 'const b = 2;' },
        { kind: 'add', text: 'const b = 3;' },
      ],
      more: 0,
    });
  });

  it('unchanged runs far from a change fold to one gap row', () => {
    const body = Array.from({ length: 10 }, (_, index) => `line ${index}`);
    const after = [...body];
    after[8] = 'changed';
    const preview = approvalPreview(
      'Edit',
      json({ file_path: 'a.ts', old_string: body.join('\n'), new_string: after.join('\n') }),
    );
    assert.equal(preview?.kind, 'diff');
    if (preview?.kind !== 'diff') return;
    assert.deepEqual(
      preview.lines.map((line) => (line.kind === 'gap' ? '⋯' : `${line.kind}:${line.text}`)),
      ['⋯', 'ctx:line 6', 'ctx:line 7', 'del:line 8', 'add:changed', 'ctx:line 9'],
    );
  });

  it('a MultiEdit shows each edit, apart', () => {
    const preview = approvalPreview(
      'MultiEdit',
      json({
        file_path: 'a.ts',
        edits: [
          { old_string: 'a', new_string: 'b' },
          { old_string: 'c', new_string: 'd' },
        ],
      }),
    );
    assert.equal(preview?.kind, 'diff');
    if (preview?.kind !== 'diff') return;
    assert.deepEqual(
      preview.lines.map((line) => line.kind),
      ['del', 'add', 'gap', 'del', 'add'],
    );
  });

  it('a long diff stops at its limit and counts the changed lines left out', () => {
    const lines = Array.from({ length: 100 }, (_, index) => `l${index}`);
    const preview = approvalPreview(
      'Edit',
      json({ file_path: 'a.ts', old_string: '', new_string: lines.join('\n') }),
    );
    assert.equal(preview?.kind, 'diff');
    if (preview?.kind !== 'diff') return;
    assert.equal(preview.lines.length, 60);
    assert.equal(preview.more, 40);
  });

  it('a Write is its path and the start of the content, real lines, not escapes', () => {
    const content = Array.from({ length: 30 }, (_, index) => `row ${index}`).join('\n') + '\n';
    const preview = approvalPreview('Write', json({ file_path: 'notes.md', content }));
    assert.equal(preview?.kind, 'write');
    if (preview?.kind !== 'write') return;
    assert.equal(preview.path, 'notes.md');
    assert.equal(preview.lines[0], 'row 0');
    assert.equal(preview.lines.length, 24);
    assert.equal(preview.more, 6);
  });

  it('anything else is the prompt’s text as given', () => {
    const raw = json({ url: 'https://example.com' });
    assert.deepEqual(approvalPreview('WebFetch', raw), { kind: 'text', text: raw });
    assert.deepEqual(approvalPreview('Edit', 'Edits outside the project need approval'), {
      kind: 'text',
      text: 'Edits outside the project need approval',
    });
    assert.deepEqual(approvalPreview('Edit', json({ file_path: 'a.ts' })), {
      kind: 'text',
      text: json({ file_path: 'a.ts' }),
    });
    assert.equal(approvalPreview('Bash', null), null);
  });
});

describe('a multi-select write-in', () => {
  it('joins the choices, and leaves them when emptied', () => {
    const question = { ...multi, allowCustomAnswer: true };
    const picked = { tab: 0, answers: { checks: ['lint'] } };
    const added = saveText([question], picked, 'docs');
    assert.deepEqual(added.answers.checks, ['lint', 'docs']);
    assert.deepEqual(saveText([question], added, ' ').answers.checks, ['lint']);
    assert.equal(saveText([question], picked, ''), picked);
  });
});

describe('dismissResponseFor', () => {
  const approval = (kinds: ReadonlyArray<'allow_once' | 'allow_always' | 'deny'>) =>
    dismissResponseFor({
      kind: 'approval',
      requestId: 'a',
      toolName: 'Bash',
      title: 'Run it',
      command: 'ls',
      cwd: null,
      detail: null,
      options: kinds.map((allowed) => ({
        id: `id-${allowed}`,
        label: allowed,
        kind: allowed,
        shortcutDigit: 1,
      })),
      requestedAt: 1,
    });

  it('denies an approval, wherever the deny option sits', () => {
    const deny = { kind: 'approval', optionId: 'id-deny' };
    assert.deepEqual(approval(['allow_once', 'deny']), deny);
    assert.deepEqual(approval(['deny', 'allow_always']), deny);
  });

  it('never grants a permission that cannot be denied', () => {
    assert.equal(approval(['allow_once', 'allow_always']), null);
    assert.equal(approval([]), null);
  });

  it('cancels questions', () => {
    assert.deepEqual(dismissResponseFor(interaction), {
      kind: 'question',
      cancelled: true,
      answers: {},
    });
  });
});
