import { useAtom, useAtomMount, useAtomValue } from '@effect/atom-react';
import { RotateCcw, Square } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import {
  type AskPresence,
  Composer,
  presentationAtom,
  showDriverAtom,
  showPanelAtom,
  shownShowAtom,
  StatusLine,
  statusLineMustShow,
  Transcript,
  useConversationCommands,
} from '../conversation';
import {
  PlayerControls,
  type PlayerControlsProps,
  Subtitle,
  TapToResume,
  usePlaybackAnalyser,
  usePlaybackControls,
  usePlaybackGate,
  usePresent,
} from '../playback';
import { AskForm, ShowPanel, ShowSheet } from '../tools';
import {
  Button,
  DURATION,
  EASE_EXPO,
  typingTarget,
  useMedia,
  usePlayerInstance,
  useReducedMotion,
  useRootKeydown,
} from '../ui';
import { analyserSource, createAnalysis, Visual } from '../visuals';
import {
  activityTone,
  dismissHint,
  dismissResponseFor,
  promptingAtom,
  pulseKey,
  TONE_CLASS,
  useWorkerPrompt,
  workerActivity,
  workerAtom,
  WorkerGlow,
  WorkerPromptShelf,
  workerSkillsAtom,
  WorkersLayer,
  WorkerStrip,
  workerTranscriptAtom,
} from '../workers';
import { withPrompt } from './attention';
import { Dock } from './Dock';
import { focusTargetOnSwitch, type Layer, nextLayer } from './layers';
import { layoutFor, SHOW_PANEL_MIN_PX, SHOW_PANEL_SHARE } from './layout';
import { layerAtom, visualAtom } from './state';
import { TopBar } from './TopBar';

const inMenu = (target: EventTarget | null) =>
  target instanceof Element && target.closest('[role="menu"]') !== null;

/** The player for one backend session. It renders inside its instance's own atom registry (see `FluidcastPlayer`). */
export function Player() {
  useAtomMount(showDriverAtom);
  const presentation = useAtomValue(presentationAtom);
  // The worker's feeds stay open for the whole instance: the strip, the glow and the Worker layer read them.
  const worker = useAtomValue(workerAtom);
  const workerTranscript = useAtomValue(workerTranscriptAtom);
  const activity = useMemo(
    () => workerActivity(worker, workerTranscript),
    [worker, workerTranscript],
  );
  const commands = useConversationCommands();
  const playback = usePlaybackControls();
  const analyser = usePlaybackAnalyser();
  const present = usePresent();
  const visual = useAtomValue(visualAtom);
  const [layer, setLayer] = useAtom(layerAtom);
  const [panel, setPanel] = useAtom(showPanelAtom);
  const shown = useAtomValue(shownShowAtom);
  const skills = useAtomValue(workerSkillsAtom);
  // The composer's skill menu renders here, above the dock: the dock clips its own contents.
  const [menuSlot, setMenuSlot] = useState<HTMLDivElement | null>(null);
  const reducedMotion = useReducedMotion();
  const { compact, show } = layoutFor(usePlayerInstance().width);
  // This instance's analysis handle. Its analyser feeds it; the visual reads it per frame.
  const analysis = useMemo(() => createAnalysis(), []);
  const { moment, ask, interruptible, transport, latestShow } = presentation;
  const [prompt, promptCommands] = useWorkerPrompt();
  const { visual: visualState, composer } = withPrompt(presentation, {
    waiting: activity?.kind === 'prompt',
    answerable: prompt !== null,
  });
  // A prompt that arrives skips what is being said, and anything said after it, until the worker has none left or the
  // listener asks for something: a message, an answer or a transport control ends it early (see `usePlaybackGate`).
  // The next prompt in the queue changes nothing, so it never cuts off what the listener asked for meanwhile.
  const { quieten, unquiet } = usePlaybackGate();
  const prompting = useAtomValue(promptingAtom);
  useLayoutEffect(() => {
    if (!prompting) return;
    quieten();
    return unquiet;
  }, [prompting, quieten, unquiet]);
  // What sending a message does to the open prompt. An answer already on its way stands.
  const dismissal =
    prompt === null || prompt.pending ? null : dismissResponseFor(prompt.interaction);
  const send = async (text: string) => {
    if (prompt === null) return commands.sendMessage(text);
    const accepted = await commands.redirect(text);
    // Only once the message is in: a failed send must not turn the prompt down.
    if (accepted && dismissal !== null)
      promptCommands.dismiss(prompt.interaction.requestId, dismissal);
    return accepted;
  };
  const transcriptOpen = layer === 'transcript';
  const workersOpen = layer === 'workers';
  const stageOpen = layer === 'stage';
  // An open question needs the user, so it takes focus from the bare root too, the host having handed the player its
  // keys. Not under a coarse pointer: focusing a text box there raises the on-screen keyboard over the question.
  const coarsePointer = useMedia('(pointer: coarse)');
  const claimForAsk = ask?.mode === 'open' && !coarsePointer;

  // Layer switching. Focus moves only when the focused element is inside the layer being hidden (it becomes inert):
  // to the shown layer's heading, or to the stage. The Worker close button returns focus to the top-bar Worker button.
  const sections = useRef<Record<Layer, HTMLElement | null>>({
    stage: null,
    transcript: null,
    workers: null,
  });
  const workersButton = useRef<HTMLButtonElement>(null);
  const pendingFocus = useRef<'heading' | 'workersButton' | null>(null);
  const switchLayer = useCallback(
    (next: Layer, options: { readonly viaWorkersClose?: boolean } = {}) => {
      const hidden = sections.current[layer];
      const active = document.activeElement;
      pendingFocus.current = focusTargetOnSwitch(
        layer,
        next,
        hidden !== null && active !== null && hidden.contains(active),
        options.viaWorkersClose,
      );
      setLayer(next);
    },
    [layer, setLayer],
  );
  // After the switch commits. The shown layer is focusable at once: its visibility flips without a transition.
  useLayoutEffect(() => {
    const target = pendingFocus.current;
    pendingFocus.current = null;
    if (target === 'workersButton') workersButton.current?.focus();
    else if (target === 'heading') {
      const section = sections.current[layer];
      (section?.querySelector<HTMLElement>('[data-layer-heading]') ?? section)?.focus();
    }
  }, [layer]);

  const panelOpen = panel.open && shown !== null;
  // Where the panel does not fit, an open Show is a sheet covering the top bar and the stage.
  const sheetCovers = show === 'sheet' && panelOpen;
  const closePanel = () => setPanel({ ...panel, open: false });
  // Opening from the top bar or `S` shows the latest Show; the transcript opens a specific one.
  const togglePanel = () =>
    setPanel(panelOpen ? { ...panel, open: false } : { open: true, handle: null });

  useEffect(() => {
    analysis.connect(analyserSource(analyser));
    return () => analysis.connect(null);
  }, [analysis, analyser]);

  // Keys reach this handler only while focus is inside this player, and only those nothing inside it has handled.
  useRootKeydown((event) => {
    if (event.defaultPrevented) return;
    if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
    if (event.key === 'Escape') {
      if (interruptible && !inMenu(event.target)) {
        event.preventDefault();
        commands.interrupt();
      }
      return;
    }
    if (typingTarget(event.target)) return;
    const key = event.key.toLowerCase();
    if (key === 'e' || key === 'w') {
      event.preventDefault();
      switchLayer(nextLayer(layer, key));
    } else if (key === 's' && latestShow !== null) {
      event.preventDefault();
      setPanel(panelOpen ? { ...panel, open: false } : { open: true, handle: null });
    } else if (key === 'b' && transport.back) {
      event.preventDefault();
      commands.back();
    }
  });

  const inputs = useMemo(
    () => ({ state: visualState, analysis, reducedMotion, held: presentation.held }),
    [visualState, presentation.held, analysis, reducedMotion],
  );

  const showStrip = activity !== null && !statusLineMustShow(presentation.status);
  const forwardOpen = presentation.forwardSince !== null;

  // A paused line is selected, not narrated.
  const narrating = moment === 'speaking' && !presentation.paused;
  const { middle } = transport;
  const controls: PlayerControlsProps = {
    back: { available: transport.back, onPress: () => void commands.back() },
    forward: { available: transport.forward, onPress: () => void commands.next() },
    play: {
      paused: middle.shows === 'play',
      available: middle.does !== null,
      onPress: () => {
        if (middle.does === 'pause') void commands.pause();
        else if (middle.does === 'play') void commands.play();
        else if (middle.does === 'resume') playback.resume();
      },
    },
  };

  const icon = { size: 16, strokeWidth: 1.8, 'aria-hidden': true } as const;
  const interruptButton = (
    <Button
      tone="quiet"
      icon={<Square size={12} fill="currentColor" strokeWidth={0} aria-hidden />}
      onClick={commands.interrupt}
    >
      Interrupt
    </Button>
  );
  const retryClipButton = (
    <Button tone="danger" icon={<RotateCcw {...icon} />} onClick={playback.retryClip}>
      Retry clip
    </Button>
  );

  // A shown layer's visibility flips at once (so focus can land) and only its opacity fades; a hidden layer keeps its
  // visibility through the fade-out.
  const layerClass = (open: boolean) =>
    `absolute inset-0 duration-(--duration-surface) ease-expo ${open ? 'visible opacity-100 transition-opacity' : 'invisible opacity-0 transition-[opacity,visibility]'}`;
  return (
    <div className="relative z-10 grid h-full grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)_auto]">
      <div className="col-start-1 row-start-1" inert={sheetCovers}>
        <TopBar
          show={{ open: panelOpen, available: latestShow !== null, onToggle: togglePanel }}
          layers={{
            current: layer,
            onToggle: (target) => switchLayer(layer === target ? 'stage' : target),
            workersRef: workersButton,
          }}
        />
      </div>
      <main className="relative col-start-1 row-start-2 flex min-h-0 compact:overflow-hidden">
        {/* The player column holds three layers: the stage, the transcript (E) and the Worker layer (W). The Show panel
            sits beside it. */}
        <div className="relative min-w-0 flex-1">
          <section
            aria-label="Now playing"
            ref={(el) => {
              sections.current.stage = el;
            }}
            tabIndex={-1}
            inert={sheetCovers || !stageOpen}
            className={`${layerClass(stageOpen)} flex flex-col items-center justify-center px-6 pb-2 outline-none compact:px-4`}
          >
            <div
              // A prompt's shelf takes height from the stage: the visual gives way, so the subtitle stays in view.
              className={`relative w-full ${prompt === null ? 'shrink-0' : 'min-h-0'} transition-[height] duration-(--duration-room) ease-expo motion-reduce:transition-none ${panelOpen && show === 'panel' ? 'h-[clamp(160px,32cqh,360px)]' : 'h-[clamp(250px,46cqh,460px)] compact:h-[clamp(170px,30cqh,300px)]'}`}
            >
              <Visual id={visual} inputs={inputs} active={present && !sheetCovers && stageOpen} />
              <TapToResume
                visible={moment === 'held' || moment === 'ready'}
                label={moment === 'ready' ? 'Tap to start' : 'Tap to resume'}
                onActivate={moment === 'ready' ? () => void commands.play() : playback.resume}
              />
            </div>
            <div className="mt-[clamp(12px,3cqh,36px)] flex w-full justify-center">
              <Subtitle line={presentation.subtitle} />
            </div>
          </section>
          <section
            aria-label="Transcript"
            ref={(el) => {
              sections.current.transcript = el;
            }}
            inert={!transcriptOpen || sheetCovers}
            className={layerClass(transcriptOpen)}
          >
            <h2 tabIndex={-1} data-layer-heading className="sr-only">
              Transcript
            </h2>
            <Transcript
              rows={presentation.timeline}
              visible={transcriptOpen && !sheetCovers}
              onOpenWorker={() => switchLayer('workers')}
            />
          </section>
          <section
            aria-label="Worker"
            ref={(el) => {
              sections.current.workers = el;
            }}
            inert={!workersOpen || sheetCovers}
            className={layerClass(workersOpen)}
          >
            {/* Mounted only while showing; the player keeps the Worker streams open throughout. */}
            {workersOpen && (
              <WorkersLayer onClose={() => switchLayer('stage', { viaWorkersClose: true })} />
            )}
          </section>
        </div>

        {show === 'panel' && (
          <aside
            aria-label="Show"
            inert={!panelOpen}
            // Sized from the layout constants; `layoutFor` shows the panel only from `narrow` up, where its share fits.
            style={{ flexBasis: panelOpen ? `${SHOW_PANEL_SHARE * 100}%` : 0 }}
            className={`min-w-0 transition-[flex-basis,opacity] duration-(--duration-surface) ease-expo motion-reduce:transition-opacity ${panelOpen ? 'opacity-100' : 'opacity-0'}`}
          >
            {/* No overflow clipping here: the card's soft shadow needs room. Closing slides the card off the right edge. */}
            <div
              style={{ minWidth: SHOW_PANEL_MIN_PX }}
              className={`h-full pt-1 pr-4 pb-1 transition-transform duration-(--duration-surface) ease-expo motion-reduce:transition-none ${panelOpen ? 'translate-x-0' : 'translate-x-8 motion-reduce:translate-x-0'}`}
            >
              {shown && <ShowPanel key={shown.handle} show={shown} onClose={closePanel} />}
            </div>
          </aside>
        )}
      </main>

      {show === 'sheet' && (
        <ShowSheet show={shown} open={panelOpen} speaking={narrating} onClose={closePanel} />
      )}

      {/* The footer carries the worker's activity colour (`--fc-activity`) for the strip and the glow: thinking's while a
          forward is open and the worker has reported nothing yet. */}
      <footer
        className={`worker-tone relative z-20 col-start-1 row-start-3 px-4 pt-3 pb-5 compact:px-3 compact:pt-2.5 compact:pb-3 ${activity ? TONE_CLASS[activityTone(activity)] : forwardOpen ? TONE_CLASS.violet : ''}`}
      >
        {/* While the worker has activity to show, the strip takes the status line's slot, unless the status line must
            be shown. Both share one grid cell, so the entering one never waits on the exit. The status line stays
            mounted, so its copy rotation and clock carry on. */}
        <div className="mb-3.5 grid grid-cols-[minmax(0,1fr)] compact:mb-2.5 [&>*]:col-start-1 [&>*]:row-start-1">
          <div
            inert={showStrip}
            className={`transition-[opacity,visibility] duration-(--duration-surface) ease-expo ${showStrip ? 'invisible opacity-0' : 'visible opacity-100'}`}
          >
            <StatusLine
              moment={presentation.status}
              paused={presentation.paused}
              fault={presentation.fault}
              forwardSince={presentation.forwardSince}
            />
          </div>
          <AnimatePresence initial={false}>
            {showStrip && activity && (
              <motion.div
                key="strip"
                initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 4 }}
                transition={{ duration: DURATION.surface, ease: EASE_EXPO }}
                className="flex justify-center"
              >
                <WorkerStrip
                  activity={activity}
                  since={presentation.forwardSince}
                  onOpen={() => switchLayer('workers')}
                />
              </motion.div>
            )}
          </AnimatePresence>
        </div>
        <div className="relative">
          {/* Sized to nothing and inert to the pointer, so only a rendered menu takes clicks. Its width is the composer
            dock's (680 px at most) less 14 px on each side; the menu grows upward from it. */}
          <div
            ref={setMenuSlot}
            className="pointer-events-none absolute bottom-[calc(100%+8px)] left-1/2 z-30 h-0 w-[calc(100%-28px)] max-w-163 -translate-x-1/2"
          />
          <Dock
            shape={ask ? 'ask' : 'composer'}
            contentKey={ask ? `ask-${askHandle(ask)}` : 'composer'}
            claimRoot={claimForAsk}
            waiting={prompt !== null}
            shelf={
              <WorkerPromptShelf
                prompt={prompt}
                beside={ask !== null}
                onRespond={promptCommands.respond}
              />
            }
            edge={
              <WorkerGlow
                worker={worker}
                activity={activity}
                forwardOpen={forwardOpen}
                pulse={pulseKey(workerTranscript.data)}
              />
            }
          >
            {ask ? (
              // The accepted placement: the transport sits inside the dock, in a strip under the question.
              <div>
                <AskForm
                  input={ask.input}
                  mode={ask.mode}
                  answer={ask.mode === 'sent' ? ask.answer : undefined}
                  narrating={narrating}
                  disabled={composer === 'offline'}
                  onSubmit={(answer) =>
                    ask.mode === 'open'
                      ? commands.answerAsk(ask.execution, answer)
                      : Promise.resolve(false)
                  }
                  onInterrupt={() => void commands.interrupt()}
                  extra={
                    ask.mode === 'open'
                      ? // The unredirected mode: a question takes no message, so a prompt never changes it.
                        presentation.composer === 'retryClip' && retryClipButton
                      : interruptible && interruptButton
                  }
                />
                <div className="flex justify-center border-t border-line/25 px-2 py-1">
                  <PlayerControls {...controls} />
                </div>
              </div>
            ) : (
              // One Composer at a fixed place in the tree, so crossing the breakpoint keeps the draft. Wide: the transport
              // at its leading edge. Compact: a strip below it, as under a question. Focus order follows what is on screen.
              <div>
                <div className="flex items-end">
                  {!compact && (
                    <PlayerControls
                      {...controls}
                      className="my-2 ml-1.5 border-r border-line/30 pr-1"
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <Composer
                      mode={composer}
                      onSend={send}
                      onInterrupt={commands.interrupt}
                      onRetry={commands.retryGeneration}
                      onRetryClip={playback.retryClip}
                      skills={skills}
                      menuSlot={menuSlot}
                      sendHint={prompt && dismissal && dismissHint(prompt.interaction)}
                    />
                  </div>
                </div>
                {compact && (
                  <div className="flex justify-center border-t border-line/25 px-2 py-1">
                    <PlayerControls {...controls} />
                  </div>
                )}
              </div>
            )}
          </Dock>
        </div>
      </footer>
    </div>
  );
}

/** The question's call handle: the dock keeps one surface while a question goes from open to sent. */
const askHandle = (ask: AskPresence) =>
  ask.mode === 'open' ? ask.execution.handles[0] : ask.handle;
