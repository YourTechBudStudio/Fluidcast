// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FluidcastPlayer } from '../src/index';
import { type Browser, installBrowser } from './support/browser';
import { interact, key, mount, settle, type, unmountAll, waitFor } from './support/render';
import {
  askChoice,
  type ScriptedAction,
  type ScriptedSession,
  scriptedSession,
  speak,
} from './support/session';

/**
 * Focus across the dock's swaps in the public player: an arriving question takes the focus the player holds (in the
 * composer, or on the root the host focused) and never focus from outside it; the composer's box stays focusable while
 * busy; number keys still pick options from the question's empty box; and focus returns to the composer afterwards.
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

const answers = (s: ScriptedSession) =>
  s.commands.flatMap((command) =>
    command._tag === 'ToolCommand' &&
    typeof command.payload === 'object' &&
    command.payload !== null &&
    'kind' in command.payload
      ? [command.payload]
      : [],
  );

/** Plays the next line on the newest audio graph to its end: `plays` is how many lines it had played before. */
async function playLine(plays = 0) {
  await waitFor(() => browser.contexts.length > 0, 'audio graph built');
  const context = browser.contexts.at(-1)!;
  await waitFor(
    () => context.element !== null && (browser.media.get(context.element)?.plays ?? 0) > plays,
    'line playing',
  );
  await interact(() => void context.element!.dispatchEvent(new Event('ended')));
}

/**
 * Mounts the player, sends a message from the composer, moves focus to `from`, plays the reply's line and waits for
 * the question to replace the composer.
 */
async function askArrives(
  from: 'composer' | 'root' | 'host',
  replies: ReadonlyArray<ReadonlyArray<ScriptedAction>> = [
    [speak('One moment.'), askChoice('Which one?', ['Red', 'Blue'])],
  ],
) {
  const s = await scriptedSession(replies);
  sessions.push(s);
  const { container } = await mount(
    <div>
      <button type="button">Host</button>
      <FluidcastPlayer connection={s.connection()} visible />
    </div>,
  );
  const root = container.querySelector<HTMLDivElement>('.fluidcast-player')!;
  const field = root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
  await waitFor(() => field.getAttribute('aria-disabled') !== 'true', 'composer ready');
  await settle();

  await interact(() => field.focus());
  await type(field, 'Walk me through it.');
  await key('Enter', field);
  await waitFor(() => s.tags().includes('SendMessage'), 'message sent');
  const busy = { disabled: field.disabled, focused: document.activeElement === field };
  if (from === 'root') await interact(() => root.focus());
  if (from === 'host') await interact(() => container.querySelector('button')!.focus());

  await playLine();
  const question = () => root.querySelector('section[aria-label="Question"]');
  await waitFor(() => question() !== null, 'question open');
  await settle(100);
  const box = question()!.querySelector<HTMLTextAreaElement>('textarea[aria-label="Your answer"]')!;
  return { s, root, container, box, busy };
}

describe('an arriving question', () => {
  it('takes focus from the composer, which stays focusable while busy', async () => {
    const { box, busy } = await askArrives('composer');
    expect(busy).toEqual({ disabled: false, focused: true });
    expect(document.activeElement).toBe(box);
  });

  it('takes focus from the root the host focused', async () => {
    const { box } = await askArrives('root');
    expect(document.activeElement).toBe(box);
  });

  it('never takes focus from outside the player', async () => {
    const { container } = await askArrives('host');
    expect(document.activeElement).toBe(container.querySelector('button'));
  });
});

describe('number keys from the question box', () => {
  it('pick an option while the box is empty', async () => {
    const { s } = await askArrives('composer');
    const pressed = await key('2');
    expect(pressed.defaultPrevented).toBe(true);
    await waitFor(() => answers(s).length === 1, 'answered');
    expect(answers(s)[0]).toMatchObject({ kind: 'choice', choice: 'Blue' });
  });

  it('type once the box holds text', async () => {
    const { s, box } = await askArrives('composer');
    await type(box, 'At ');
    const pressed = await key('2');
    expect(pressed.defaultPrevented).toBe(false);
    await settle(100);
    expect(answers(s)).toEqual([]);
  });
});

describe('after the question', () => {
  it('returns focus to the composer', async () => {
    const { s, root, box } = await askArrives('composer', [
      [speak('One moment.'), askChoice('Which one?', ['Red', 'Blue'])],
      [speak('Got it.')],
    ]);
    await type(box, 'Green');
    await key('Enter', box);
    await waitFor(() => answers(s).length === 1, 'answered');
    await playLine(1);
    const field = () => root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]');
    await waitFor(() => field() !== null, 'composer back');
    await settle(100);
    expect(document.activeElement).toBe(field());
  });
});
