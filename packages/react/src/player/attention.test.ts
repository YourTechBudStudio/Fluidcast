import { describe, expect, it } from 'vitest';

import type { StatusMoment } from '../conversation';
import { withPrompt } from './attention';

const open = { waiting: true, answerable: true };
const at = (status: StatusMoment) => ({ visual: 'thinking', composer: 'busy', status }) as const;

describe('withPrompt', () => {
  it('rests the visual and lets a busy composer redirect', () => {
    expect(withPrompt(at('thinking'), open)).toEqual({ visual: 'idle', composer: 'redirect' });
  });

  it('changes nothing without a prompt', () => {
    expect(withPrompt(at('thinking'), { waiting: false, answerable: false })).toEqual({
      visual: 'thinking',
      composer: 'busy',
    });
  });

  it('leaves the visual to a failure, a pause or a lost connection', () => {
    for (const status of ['generationFailed', 'paused', 'reconnecting'] as const)
      expect(withPrompt(at(status), open).visual).toBe('thinking');
  });

  it('lets a failed clip redirect too, keeping its retry', () => {
    const failed = { visual: 'error', composer: 'retryClip', status: 'voiceFailed' } as const;
    expect(withPrompt(failed, open)).toEqual({ visual: 'error', composer: 'redirectClip' });
  });

  it('keeps every other composer mode, and offers no redirect where prompts cannot be answered', () => {
    const offline = { visual: 'offline', composer: 'offline', status: 'reconnecting' } as const;
    expect(withPrompt(offline, open).composer).toBe('offline');
    expect(withPrompt({ ...at('complete'), composer: 'compose' }, open).composer).toBe('compose');
    expect(withPrompt(at('thinking'), { waiting: true, answerable: false }).composer).toBe('busy');
  });
});
