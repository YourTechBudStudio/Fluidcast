// @vitest-environment happy-dom
import { MotionGlobalConfig } from 'motion/react';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { Subtitle, type SubtitleLine } from '../src/playback';
import { mount, unmountAll } from './support/render';

beforeAll(() => {
  MotionGlobalConfig.skipAnimations = true;
});
afterAll(() => {
  MotionGlobalConfig.skipAnimations = false;
});
afterEach(unmountAll);

async function renderSubtitle(line: SubtitleLine) {
  const { container } = await mount(<Subtitle line={line} />);
  const spans = [...container.querySelectorAll('span')];
  const text = spans.find((el) => el.textContent === line.text);
  expect(text).toBeDefined();
  return { container, text: text! };
}

describe('Subtitle', () => {
  it('clamps user lines to two lines without conflicting block display, keeping the label', async () => {
    const { container, text } = await renderSubtitle({
      key: 'u-1',
      text: 'A long typed message from the listener.',
      tone: 'you',
      label: 'You',
    });
    expect(container.textContent).toContain('You');
    expect(text.classList.contains('line-clamp-2')).toBe(true);
    expect(text.classList.contains('block')).toBe(false);
    expect(text.getAttribute('title')).toBe('A long typed message from the listener.');
  });

  it('clamps preloaded start lines that use tone "you"', async () => {
    const { text } = await renderSubtitle({
      key: 'preloaded:u-0',
      text: '“Start with this long preloaded prompt.”',
      tone: 'you',
      label: 'Preloaded · Tap to start says',
    });
    expect(text.classList.contains('line-clamp-2')).toBe(true);
    expect(text.classList.contains('block')).toBe(false);
    expect(text.getAttribute('title')).toBe('“Start with this long preloaded prompt.”');
  });

  it.each(['current', 'loading', 'dim'] as const)(
    'does not clamp spoken lines with tone "%s"',
    async (tone) => {
      const { text } = await renderSubtitle({
        key: `s-${tone}`,
        text: 'A spoken line from the host.',
        tone,
      });
      expect(text.classList.contains('block')).toBe(true);
      expect(text.classList.contains('line-clamp-2')).toBe(false);
      expect(text.getAttribute('title')).toBeNull();
    },
  );
});
