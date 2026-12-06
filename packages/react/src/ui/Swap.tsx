import { AnimatePresence, motion } from 'motion/react';
import { type ReactNode, useLayoutEffect, useRef } from 'react';

import { usePlayerInstance } from './instance';
import { DURATION, EASE_EXPO } from './motion';
import { useReducedMotion } from './useReducedMotion';

/** The old content blurs out quickly; the new one settles in just after. One curve, fixed durations. */
const swap = {
  initial: { opacity: 0, y: 6, filter: 'blur(6px)' },
  animate: {
    opacity: 1,
    y: 0,
    filter: 'blur(0px)',
    transition: { duration: DURATION.surface, ease: EASE_EXPO, delay: DURATION.micro },
  },
  exit: { opacity: 0, filter: 'blur(6px)', transition: { duration: DURATION.ui, ease: EASE_EXPO } },
} as const;

const fade = {
  initial: { opacity: 0 },
  animate: { opacity: 1, transition: { duration: DURATION.surface, ease: EASE_EXPO } },
  exit: { opacity: 0, transition: { duration: DURATION.ui, ease: EASE_EXPO } },
} as const;

/** Marks the control that should receive focus when the content holding it swaps in. */
const PRIMARY_INPUT = 'data-primary-input';

const TABBABLE =
  'textarea, input, select, button, a[href], summary, [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

/**
 * Where focus goes inside content that just swapped in: its primary input, else its first tabbable control, else the
 * content itself. Disabled controls cannot take focus, so they are skipped.
 */
const focusTargetIn = (entering: HTMLElement): HTMLElement => {
  const usable = (el: HTMLElement) => !(el as HTMLElement & { disabled?: boolean }).disabled;
  const primary = [...entering.querySelectorAll<HTMLElement>(`[${PRIMARY_INPUT}]`)].find(usable);
  const tabbable = [...entering.querySelectorAll<HTMLElement>(TABBABLE)].find(usable);
  return primary ?? tabbable ?? entering;
};

/**
 * Crossfades keyed content inside a surface. The leaving content pops out of flow, so a measured parent follows the new
 * content's height. Reduced motion fades only.
 *
 * Focus follows the swap: when the leaving content holds focus, it moves into the entering content (see
 * `focusTargetIn`), so it never falls out of the player. With `claimRoot`, entering content also takes focus from the
 * bare player root, the host having handed the player its keys; focus anywhere else is never taken.
 */
export function Swap({
  contentKey,
  claimRoot = false,
  children,
}: {
  readonly contentKey: string;
  readonly claimRoot?: boolean;
  readonly children: ReactNode;
}) {
  const reduced = useReducedMotion();
  const { root } = usePlayerInstance();
  const container = useRef<HTMLDivElement>(null);
  const shown = useRef(contentKey);
  // On a key change both contents are mounted here: the leaving one stays until its exit ends.
  useLayoutEffect(() => {
    if (shown.current === contentKey) return;
    shown.current = contentKey;
    const holder = container.current;
    if (!holder) return;
    const active = holder.ownerDocument.activeElement;
    const inside = active !== null && holder.contains(active);
    if (!inside && !(claimRoot && active === root)) return;
    const entering = [...holder.children].find(
      (child): child is HTMLElement =>
        child instanceof HTMLElement && child.dataset.swapKey === contentKey,
    );
    if (entering) focusTargetIn(entering).focus({ preventScroll: true });
  }, [contentKey, claimRoot, root]);
  return (
    <div ref={container} className="contents">
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.div
          key={contentKey}
          data-swap-key={contentKey}
          tabIndex={-1}
          className="outline-none"
          {...(reduced ? fade : swap)}
        >
          {children}
        </motion.div>
      </AnimatePresence>
    </div>
  );
}
