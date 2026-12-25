// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  InteractionError,
  type QuestionItem,
  type WorkerInteraction,
  type WorkerSummary,
} from '@yourtechbudstudio/fluidcast-tool-agent/schema';

import { FluidcastPlayer } from '../src/index';
import { type Browser, installBrowser } from './support/browser';
import { interact, key, mount, press, settle, type, unmountAll, waitFor } from './support/render';
import {
  askChoice,
  forward,
  type ScriptedAction,
  type ScriptedSession,
  scriptedSession,
  speak,
  TransportError,
} from './support/session';

/**
 * The worker's prompts in the public player: the shelf answers them, an arriving prompt skips what is being said without
 * an interruption, a message turns the prompt down only once it was accepted, and focus never leaves the player.
 */

let browser: Browser;
const sessions: Array<ScriptedSession> = [];
beforeEach(() => {
  browser = installBrowser();
});
afterEach(async () => {
  await unmountAll();
  for (const created of sessions.splice(0)) await created.close();
  browser.restore();
});

const approval = (requestId = 'a1', options = ['allow_once', 'deny']): WorkerInteraction => ({
  kind: 'approval',
  requestId,
  toolName: 'Bash',
  title: 'Run a command',
  command: `pnpm ${requestId}`,
  cwd: '/repo',
  detail: null,
  options: options.map((kind, index) => ({
    id: `${requestId}-${kind}`,
    label: { allow_once: 'Allow once', allow_always: 'Always allow', deny: 'Deny' }[kind]!,
    kind: kind as 'allow_once' | 'allow_always' | 'deny',
    shortcutDigit: (index + 1) as 1 | 2 | 3,
  })),
  requestedAt: 1,
});
const item = (id: string, over: Partial<QuestionItem> = {}): QuestionItem => ({
  id,
  tabLabel: id,
  question: `Which ${id}?`,
  multiSelect: false,
  allowCustomAnswer: false,
  isSecret: false,
  options: ['x', 'y'].map((option) => ({
    id: `${id}-${option}`,
    label: `${id} ${option}`,
    description: null,
    recommended: false,
  })),
  ...over,
});
const question = (...questions: QuestionItem[]): WorkerInteraction => ({
  kind: 'question',
  requestId: 'q1',
  title: 'Setup',
  questions,
  requestedAt: 1,
});

const summary = (
  activeInteraction: WorkerInteraction | null,
  waitingInteractions = 0,
): Omit<WorkerSummary, '_tag'> => ({
  status: 'working',
  sessionId: 's',
  backgroundTasks: 0,
  activeInteraction,
  waitingInteractions,
});

const setup = async (
  replies: ReadonlyArray<ReadonlyArray<ScriptedAction>> = [[speak('Hi.')]],
  options: Parameters<typeof scriptedSession>[1] = {},
) => {
  const s = await scriptedSession(replies, options);
  sessions.push(s);
  const { container } = await mount(
    <div>
      <input aria-label="Host" />
      <FluidcastPlayer connection={s.connection()} visible />
    </div>,
  );
  const root = container.querySelector<HTMLDivElement>('.fluidcast-player')!;
  const field = () => root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
  await waitFor(() => field().getAttribute('aria-disabled') !== 'true', 'composer ready');
  await settle();
  const shelf = root.querySelector<HTMLElement>('[data-key-scope]')!;
  const find = (label: string) =>
    [...root.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) =>
        button.textContent
          ?.replace(/^[\d↵]\s*/, '')
          .trim()
          .startsWith(label) && button.closest('[hidden]') === null,
    );
  const button = (label: string) => {
    const found = find(label);
    if (!found) throw new Error(`no "${label}" button`);
    return found;
  };
  const isOpen = () => shelf.dataset['open'] === 'true';
  return {
    s,
    root,
    field,
    shelf,
    find,
    button,
    isOpen,
    host: container.querySelector('input')!,
    ask: async (interaction: WorkerInteraction | null, waiting = 0) => {
      await s.pushWorkerStatus(summary(interaction, waiting));
      await waitFor(() => isOpen() === (interaction !== null), 'shelf follows the prompt');
      await settle();
    },
    say: async (text: string) => {
      await type(field(), text);
      await press(button('Send'));
    },
  };
};

const media = () => browser.contexts.at(-1)?.element ?? null;
const plays = () => {
  const element = media();
  return element === null ? 0 : (browser.media.get(element)?.plays ?? 0);
};

describe('answering', () => {
  it('sends the pressed option, and closes only when the worker resolves the prompt', async () => {
    const t = await setup();
    await t.ask(approval(), 2);
    expect(t.shelf.textContent).toContain('pnpm a1');
    expect(t.shelf.textContent).toContain('+2 more');
    await press(t.button('Allow once'));
    await press(t.button('Deny'));
    expect(t.s.promptAnswers.map((answer) => answer.response)).toEqual([
      { kind: 'approval', optionId: 'a1-allow_once' },
    ]);
    expect(t.isOpen()).toBe(true);
    await t.ask(null);
    expect(t.shelf.inert).toBe(true);
  });

  it('shows why an answer failed, and lets the listener answer again', async () => {
    const t = await setup();
    await t.ask(approval());
    t.s.failPrompts(new TransportError({ reason: 'Unreachable' }));
    await press(t.button('Allow once'));
    await waitFor(() => t.shelf.querySelector('[role="alert"]') !== null, 'error shown');
    t.s.failPrompts(null);
    await press(t.button('Deny'));
    expect(t.s.promptAnswers).toHaveLength(2);
    expect(t.shelf.querySelector('[role="alert"]')).toBeNull();
  });

  it('answers a promoted prompt from the keyboard, keeping focus on the shelf', async () => {
    const t = await setup();
    await interact(() => t.root.focus());
    await t.ask(approval('a1'), 1);
    expect(document.activeElement).toBe(t.shelf);
    await interact(() => t.button('Deny').focus());
    await t.ask(approval('a2'));
    expect(document.activeElement).toBe(t.shelf);
    expect((await key('2')).defaultPrevented).toBe(true);
    expect(t.s.promptAnswers).toMatchObject([
      { requestId: 'a2', response: { optionId: 'a2-deny' } },
    ]);
    await t.ask(null);
    expect(document.activeElement).toBe(t.field());
  });

  it('runs several questions as steps, skipping hidden ones, to a review', async () => {
    const t = await setup();
    await interact(() => t.root.focus());
    await t.ask(
      question(
        item('kind'),
        item('detail', { visibleWhen: [{ questionId: 'kind', op: 'eq', value: 'kind-x' }] }),
        item('token', { options: [], isSecret: true }),
      ),
    );
    await key('2');
    const secret = document.activeElement as HTMLInputElement;
    expect(secret.type).toBe('password');
    await type(secret, 'sk-1');
    await key('Enter', secret);
    expect(t.shelf.textContent).toContain('kind y');
    expect(t.shelf.textContent).not.toContain('sk-1');
    expect(document.activeElement).toBe(t.shelf);
    await key('Enter');
    expect(t.s.promptAnswers.map((answer) => answer.response)).toEqual([
      { kind: 'question', cancelled: false, answers: { kind: ['kind-y'], token: ['sk-1'] } },
    ]);
  });

  it('leaves Enter to the focused control: Cancel cancels', async () => {
    const t = await setup();
    await t.ask(question(item('checks', { multiSelect: true })));
    await press(t.button('checks x'));
    await interact(() => t.button('Cancel').focus());
    expect((await key('Enter')).defaultPrevented).toBe(false);
    expect(t.s.promptAnswers).toEqual([]);
    await press(t.button('Cancel'));
    expect(t.s.promptAnswers[0]?.response).toEqual({
      kind: 'question',
      cancelled: true,
      answers: {},
    });
  });

  it('keeps what was typed while collapsed', async () => {
    const t = await setup();
    await t.ask(question(item('name', { options: [] })));
    await type(t.shelf.querySelector<HTMLInputElement>('[data-prompt-field]')!, 'Ada');
    await press(t.button('Collapse'));
    expect(t.find('Submit')).toBeUndefined();
    await press(t.button('Question'));
    await press(t.button('Submit'));
    expect(t.s.promptAnswers[0]?.response).toMatchObject({ answers: { name: ['Ada'] } });
  });
});

describe('focus', () => {
  it('is taken from an empty composer, never from one in use or from outside the player', async () => {
    const t = await setup();
    await interact(() => t.field().focus());
    await t.ask(approval('a1'));
    expect(document.activeElement).toBe(t.shelf);
    await t.ask(null);

    await type(t.field(), 'Wait');
    await t.ask(approval('a2'));
    expect(document.activeElement).toBe(t.field());
    expect((await key('1')).defaultPrevented).toBe(false);
    await t.ask(null);

    await interact(() => t.host.focus());
    await t.ask(approval('a3'));
    expect(document.activeElement).toBe(t.host);
    await key('1');
    expect(t.s.promptAnswers).toEqual([]);
  });
});

describe('speech', () => {
  it('is skipped to the end of the turn without an interruption, and returns after the prompt', async () => {
    const t = await setup([[speak('A.'), speak('B.'), speak('C.')], [speak('D.')]]);
    await t.say('Go.');
    await waitFor(() => plays() === 1, 'A playing');
    await t.ask(approval());
    await waitFor(
      () => t.s.tags().filter((tag) => tag === 'PlaybackFinished').length === 3,
      'every line skipped',
    );
    await settle(50);
    expect(plays()).toBe(1);
    expect(t.s.tags()).not.toContain('Interrupt');
    expect(t.s.tags()).not.toContain('Next');
    await t.ask(null);
    await t.say('More.');
    await waitFor(() => plays() === 2, 'D playing');
  });

  it('plays again when the listener asks for it', async () => {
    const t = await setup([[speak('A.')]]);
    await t.say('Go.');
    await waitFor(() => plays() === 1, 'A playing');
    await t.ask(approval());
    await waitFor(() => t.s.tags().includes('PlaybackFinished'), 'A skipped');
    const back = t.root.querySelector<HTMLButtonElement>(
      '[role="group"][aria-label="Player"] button',
    )!;
    await waitFor(() => back.getAttribute('aria-disabled') !== 'true', 'Back offered');
    await press(back);
    await waitFor(() => plays() === 2, 'A replayed');
  });
});

describe('a message over a prompt', () => {
  const working = async (options: string[] = ['allow_once', 'deny']) => {
    const t = await setup([[forward], [speak('Okay.')]]);
    await t.say('Do it.');
    await waitFor(() => t.find('Interrupt') !== undefined, 'worker busy');
    await t.ask(approval('a1', options));
    return t;
  };

  it('interrupts, sends, then denies', async () => {
    const t = await working();
    expect(t.root.textContent).toContain('Needs approval');
    expect(t.find('Send')).toBeUndefined();
    await type(t.field(), 'Use npm.');
    expect(t.root.textContent).toContain('will deny the permission');
    await press(t.button('Send'));
    await waitFor(() => t.s.promptAnswers.length === 1, 'denied');
    const tags = t.s.tags().filter((tag) => tag !== 'PlaybackFinished');
    expect(tags).toEqual(['SendMessage', 'Interrupt', 'SendMessage']);
    expect(t.s.promptAnswers[0]).toMatchObject({
      response: { kind: 'approval', optionId: 'a1-deny' },
    });
    expect(t.s.promptAnswers[0]!.afterCommands).toBeGreaterThanOrEqual(3);
    expect(t.field().value).toBe('');
  });

  it('keeps the draft and the prompt when the message does not go out', async () => {
    const t = await working();
    t.s.failSend('SendMessage', new TransportError({ reason: 'Unreachable' }));
    await t.say('Use npm.');
    await settle(50);
    expect(t.s.promptAnswers).toEqual([]);
    expect(t.field().value).toBe('Use npm.');
  });

  it('never answers a permission it cannot deny', async () => {
    const t = await working(['allow_once', 'allow_always']);
    await type(t.field(), 'Use npm.');
    expect(t.root.textContent).not.toContain('will deny');
    await press(t.button('Send'));
    await waitFor(() => t.field().value === '', 'sent');
    await settle(50);
    expect(t.s.promptAnswers).toEqual([]);
    expect(t.isOpen()).toBe(true);
  });

  it('takes a prompt that already closed as dismissed, and shows any other failure', async () => {
    const t = await working();
    t.s.failPrompts(new InteractionError({ reason: 'StaleRequest' }));
    await t.say('Use npm.');
    await waitFor(() => t.s.promptAnswers.length === 1, 'dismissal tried');
    await settle(50);
    expect(t.shelf.querySelector('[role="alert"]')).toBeNull();
    t.s.failPrompts(new InteractionError({ reason: 'InvalidResponse' }));
    await waitFor(() => t.field().getAttribute('aria-disabled') !== 'true', 'composer ready');
    await t.say('Really.');
    await waitFor(() => t.shelf.querySelector('[role="alert"]') !== null, 'failure shown');
  });
});

describe('concurrent answers', () => {
  it('shows a failed answer even when a message tried to dismiss the prompt meanwhile', async () => {
    const t = await setup([[speak('Okay.')]]);
    await t.ask(approval());
    const sending = t.s.holdSend('SendMessage');
    const answering = t.s.holdPrompts();
    t.s.failPrompts(new TransportError({ reason: 'Unreachable' }));
    await t.say('Use npm.');
    await press(t.button('Allow once'));
    sending.release();
    await waitFor(() => t.field().value === '', 'message accepted');
    await settle(50);
    answering.release();
    await waitFor(() => t.shelf.querySelector('[role="alert"]') !== null, 'failure shown');
    expect(t.s.promptAnswers).toHaveLength(1);
    await press(t.button('Deny'));
    expect(t.s.promptAnswers).toHaveLength(2);
  });
});

describe('a prompt promoted from the queue', () => {
  const finished = (t: Awaited<ReturnType<typeof setup>>) =>
    t.s.tags().filter((tag) => tag === 'PlaybackFinished').length;

  // The host reports each promotion either at once, or as a gap with the next prompt still counted as waiting.
  for (const gap of [false, true])
    it(`leaves the reply to the listener’s message playing${gap ? ', across a gap' : ''}`, async () => {
      const t = await setup([[forward], [speak('Npm it is.')]]);
      await t.say('Do it.');
      await waitFor(() => t.find('Interrupt') !== undefined, 'worker busy');
      await t.ask(approval('a1'), 1);
      await t.say('Use npm.');
      await waitFor(() => plays() === 1, 'reply playing');
      if (gap) await t.ask(null, 1);
      await t.ask(approval('a2'));
      await settle(50);
      expect(finished(t)).toBe(0);
    });

  it('stays quiet when the listener asked for nothing', async () => {
    const t = await setup([[speak('A.')], [speak('B.')]]);
    await t.ask(approval('a1'), 1);
    await t.ask(approval('a2'));
    await t.s.drive({ _tag: 'SendMessage', text: 'From elsewhere.' });
    await settle(50);
    expect(plays()).toBe(0);
  });
});

describe('audio that fails during a prompt', () => {
  it('is skipped like any other line, leaving the composer usable', async () => {
    const t = await setup([[speak('A.'), speak('B.')]]);
    const generating = t.s.holdModel();
    await t.say('Go.');
    await t.ask(approval());
    t.s.failSpeech(new TransportError({ reason: 'ServerError', status: 500 }));
    generating.release();
    await waitFor(
      () => t.s.tags().filter((tag) => tag === 'PlaybackFinished').length === 2,
      'both lines skipped',
    );
    expect(t.find('Retry clip')).toBeUndefined();
    expect(t.field().readOnly).toBe(false);
  });

  it('keeps the composer usable, and the retry, when the listener asked for the line', async () => {
    const t = await setup([[speak('A.')]]);
    t.s.failSpeech(new TransportError({ reason: 'ServerError', status: 500 }));
    await t.ask(approval());
    await t.say('Go.');
    await waitFor(() => t.find('Retry clip') !== undefined, 'failure shown');
    expect(t.find('Interrupt')).toBeDefined();
    await t.say('Never mind.');
    await waitFor(
      () => t.s.tags().filter((tag) => tag === 'SendMessage').length === 2,
      'message sent',
    );
    expect(t.s.tags()).toContain('Interrupt');
  });
});

describe('beside the voice’s own question', () => {
  it('starts as one line and leaves the number keys to the question until it has focus', async () => {
    const t = await setup([[askChoice('Which one?', ['Red', 'Blue'])]]);
    await t.say('Go.');
    await waitFor(() => t.root.querySelector('[aria-label="Question"]') !== null, 'question open');
    await t.ask(approval());
    expect(t.find('Allow once')).toBeUndefined();
    await press(t.shelf.querySelector('.prompt-bar')!);
    expect(document.activeElement).toBe(t.shelf);
    await key('2');
    expect(t.s.promptAnswers).toMatchObject([{ response: { optionId: 'a1-deny' } }]);
    expect(t.s.tags()).not.toContain('ToolCommand');
    await interact(() => t.root.focus());
    await key('1');
    await waitFor(() => t.s.tags().includes('ToolCommand'), 'question answered');
    expect(t.s.promptAnswers).toHaveLength(1);
  });

  it('keeps Retry clip in the question when a line the listener asked for fails', async () => {
    const t = await setup([[speak('A.'), askChoice('Which one?', ['Red', 'Blue'])]]);
    await t.say('Go.');
    await waitFor(() => plays() === 1, 'A playing');
    await t.ask(approval());
    await waitFor(() => t.root.querySelector('[aria-label="Question"]') !== null, 'question open');
    const back = t.root.querySelector<HTMLButtonElement>(
      '[role="group"][aria-label="Player"] button',
    )!;
    await waitFor(() => back.getAttribute('aria-disabled') !== 'true', 'Back offered');
    const before = plays();
    await press(back);
    await waitFor(() => plays() > before, 'replaying');
    await interact(() => media()!.dispatchEvent(new Event('error')));
    await waitFor(() => t.find('Retry clip') !== undefined, 'retry offered');
    expect(t.root.querySelector('[aria-label="Question"]')).not.toBeNull();
    expect(t.isOpen()).toBe(true);
    const failed = plays();
    await press(t.button('Retry clip'));
    await waitFor(() => plays() > failed, 'clip retried');
  });
});

describe('a host that cannot answer prompts', () => {
  it('still says the worker waits, without a shelf or skipped speech', async () => {
    const t = await setup([[speak('A.')]], { answersPrompts: false });
    await t.say('Go.');
    await waitFor(() => plays() === 1, 'A playing');
    await t.s.pushWorkerStatus(summary(approval()));
    await waitFor(() => t.root.textContent?.includes('Needs approval') === true, 'strip');
    await settle(50);
    expect(t.isOpen()).toBe(false);
    expect(t.s.tags()).not.toContain('PlaybackFinished');
  });
});
