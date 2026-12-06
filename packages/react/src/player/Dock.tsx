import { motion } from 'motion/react';
import type { ReactNode } from 'react';

import { DURATION, EASE_EXPO, Swap, useMeasuredHeight, useReducedMotion } from '../ui';

/** Which shape the dock takes: the composer, or a question (open or answered). */
export type DockShape = 'composer' | 'ask';

const SHAPE = {
  composer: { maxWidth: 680, borderRadius: 20 },
  ask: { maxWidth: 880, borderRadius: 28 },
} as const;

/**
 * Each shape's edge and fill. They are classes, not animated values, so they stay theme tokens: the browser glides
 * between them on the same curve and duration as the geometry.
 */
const SURFACE = {
  composer: 'border-line/42 bg-elevated/42',
  ask: 'border-cyan/24 bg-elevated/50',
} as const;

/**
 * One surface that is the composer, the open question and the sent answer in turn. Width, height and radius glide
 * between shapes as real layout, not a transform, so the Show panel and the orb above follow it frame by frame and text
 * never stretches; the edge colour and background follow by CSS transition, and the contents crossfade. A cyan light line fades in along the top edge
 * while a question is up. Reduced motion changes shape at once and only fades the contents.
 *
 * The bordered surface never clips, so `edge` (light drawn in the border itself) can sit on the border; an inner
 * wrapper clips the contents while the height glides.
 *
 * Focus the leaving contents hold moves into the entering ones (see `Swap`); `claimRoot` lets them take it from the
 * bare player root too.
 */
export function Dock({
  shape,
  contentKey,
  claimRoot = false,
  edge,
  children,
}: {
  readonly shape: DockShape;
  readonly contentKey: string;
  /** Whether content swapping in takes focus from the bare player root as well as from the leaving content. */
  readonly claimRoot?: boolean;
  /** Rendered as a direct child of the bordered surface, outside the clipping wrapper. */
  readonly edge?: ReactNode;
  readonly children: ReactNode;
}) {
  const reduced = useReducedMotion();
  const [inner, height] = useMeasuredHeight();
  const asking = shape === 'ask';
  const glide = reduced ? { duration: 0 } : { duration: DURATION.room, ease: EASE_EXPO };
  return (
    <motion.div
      initial={false}
      animate={{ height, ...SHAPE[shape] }}
      transition={glide}
      data-dock
      className={`relative mx-auto w-full border shadow-soft backdrop-blur-xl backdrop-saturate-130 transition-[border-color,background-color] duration-(--duration-room) ease-expo motion-reduce:transition-none ${SURFACE[shape]} ${asking ? '' : 'has-[textarea:focus]:border-blue/45!'}`}
    >
      {edge}
      <div data-dock-clip className="relative h-full overflow-hidden rounded-[inherit]">
        <motion.span
          aria-hidden
          initial={false}
          animate={{ opacity: asking ? 1 : 0, scaleX: asking || reduced ? 1 : 0.4 }}
          transition={reduced ? { duration: DURATION.surface, ease: EASE_EXPO } : glide}
          className="pointer-events-none absolute inset-x-12 top-0 z-10 h-px bg-linear-to-r from-transparent via-cyan/80 to-transparent"
        />
        <div ref={inner} className="relative">
          <Swap contentKey={contentKey} claimRoot={claimRoot}>
            {children}
          </Swap>
        </div>
      </div>
    </motion.div>
  );
}
