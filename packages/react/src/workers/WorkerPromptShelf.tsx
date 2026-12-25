import { motion } from 'motion/react';
import {
  type FocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import type {
  QuestionItem,
  WorkerApprovalInteraction,
  WorkerInteractionResponse,
  WorkerQuestionInteraction,
} from '@yourtechbudstudio/fluidcast-tool-agent/schema';

import {
  DURATION,
  EASE_EXPO,
  Kbd,
  KEY_SCOPE,
  typingTarget,
  useDomId,
  useMeasuredHeight,
  useMedia,
  usePlayerInstance,
  useReducedMotion,
  useRootKeydown,
} from '../ui';
import type { WorkerPrompt } from './prompt';
import { approvalHead, COPY } from './prompt-copy';
import {
  answeredCount,
  type Answers,
  type ApprovalPreview,
  approvalPreview,
  canSubmitQuestions,
  customValue,
  initialQuestionProgress,
  isAnswered,
  isSingleQuestion,
  nextTab,
  pickOption,
  type QuestionProgress,
  reviewText,
  saveText,
  shelfKeyAction,
  type ShelfKeyAction,
  submittedAnswers,
  visibleQuestions,
} from './prompt-model';

/** Past the fold's own transition, a resolved body is dropped even if its end was never reported. */
const FOLD_FALLBACK_MS = 600;

/** The free-text field a question opens on, if it has one. */
const FIELD = 'data-prompt-field';

const focusQuietly = (element: HTMLElement | null | undefined) =>
  element?.focus({ preventScroll: true });

/** Focus into the shelf: its open free-text field, else the shelf itself, where the number keys answer. */
const focusInto = (shelf: HTMLElement) =>
  focusQuietly(
    [...shelf.querySelectorAll<HTMLElement>(`[${FIELD}]`)].find(
      (field) => field.closest('[hidden]') === null,
    ) ?? shelf,
  );

/** The composer's box, or the open question's: where focus goes once a prompt is answered. */
const primaryInput = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>('[data-dock] [data-primary-input]')].at(-1);

export interface WorkerPromptShelfProps {
  readonly prompt: WorkerPrompt | null;
  /** The voice's own question is open below: the shelf starts as one line, and takes keys only while it has focus. */
  readonly beside: boolean;
  readonly onRespond: (requestId: string, response: WorkerInteractionResponse) => void;
}

/**
 * The shelf over the composer for what the worker waits on: a permission, or questions. It follows Isagi's interaction
 * shelf. It closes when the worker's status stops reporting the prompt, never on its own; a resolved body stays drawn
 * only while the shelf folds shut, inert.
 *
 * Focus stays inside the player. An arriving prompt takes it from the bare root or an empty composer, never from
 * someone typing or from outside. The shelf element itself outlives each prompt, so focus in a body that goes away
 * moves to it, and on to the composer once nothing is left to answer.
 */
export function WorkerPromptShelf({ prompt, beside, onRespond }: WorkerPromptShelfProps) {
  const { root } = usePlayerInstance();
  const coarse = useMedia('(pointer: coarse)');
  const shelf = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(prompt);
  const live = prompt !== null;
  const reduced = useReducedMotion();
  const [inner, height] = useMeasuredHeight();
  const wasLive = useRef(live);

  useLayoutEffect(() => {
    const element = shelf.current;
    if (!element) return;
    // Before the shelf goes inert, so the browser never drops its focus out of the player.
    if (wasLive.current && !live && element.contains(document.activeElement))
      focusQuietly(coarse ? root : (primaryInput(root) ?? root));
    element.inert = !live;
    wasLive.current = live;
  }, [live, coarse, root]);

  useEffect(() => {
    if (prompt !== null) {
      setShown(prompt);
      return;
    }
    const timer = window.setTimeout(() => setShown(null), FOLD_FALLBACK_MS);
    return () => window.clearTimeout(timer);
  }, [prompt]);

  const body = prompt ?? shown;
  const label = body === null ? undefined : headOf(body);
  return (
    <motion.div
      ref={shelf}
      role="group"
      aria-label={label}
      tabIndex={-1}
      {...{ [KEY_SCOPE]: '' }}
      data-open={live || undefined}
      className="prompt-shelf"
      initial={false}
      animate={{ height: live ? height : 0, opacity: live ? 1 : 0 }}
      transition={{ duration: reduced ? 0 : DURATION.surface, ease: EASE_EXPO }}
      onAnimationComplete={() => {
        if (!live) setShown(null);
      }}
    >
      <div ref={inner}>
        {body !== null && (
          <ShelfBody
            key={body.interaction.requestId}
            prompt={body}
            live={live}
            beside={beside}
            shelf={shelf}
            onRespond={onRespond}
          />
        )}
      </div>
      <span className="sr-only" role="status">
        {live ? label : ''}
      </span>
    </motion.div>
  );
}

const headOf = ({ interaction }: WorkerPrompt): string =>
  interaction.kind === 'approval'
    ? approvalHead(interaction, null)
    : `Question from the worker · ${titleOf(interaction)}`;

const titleOf = (interaction: WorkerQuestionInteraction): string =>
  interaction.title.trim() || (interaction.questions[0]?.tabLabel ?? COPY.collapsedOne);

function ShelfBody({
  prompt,
  live,
  beside,
  shelf,
  onRespond,
}: {
  readonly prompt: WorkerPrompt;
  readonly live: boolean;
  readonly beside: boolean;
  readonly shelf: RefObject<HTMLDivElement | null>;
  readonly onRespond: WorkerPromptShelfProps['onRespond'];
}) {
  const { interaction, waiting, connected, pending, error } = prompt;
  const { root } = usePlayerInstance();
  const coarse = useMedia('(pointer: coarse)');
  // What the listener chose, else collapsed exactly while the voice's question is up.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const collapsed = chosen ?? beside;
  const [progress, setProgress] = useState<QuestionProgress>(initialQuestionProgress);
  const blocked = !live || pending || !connected;
  const respond = (response: WorkerInteractionResponse) => {
    if (!blocked) onRespond(interaction.requestId, response);
  };

  // A voice question that arrives while the listener is answering here does not fold the shelf over their answer.
  const wasBeside = useRef(beside);
  useLayoutEffect(() => {
    if (beside && !wasBeside.current && shelf.current?.contains(document.activeElement))
      setChosen((current) => current ?? false);
    wasBeside.current = beside;
  }, [beside, shelf]);

  // Arrival, once per prompt. A touch keyboard must not rise over the prompt, so a coarse pointer moves nothing.
  const arrival = useRef(!beside);
  const byPointer = useRef(coarse);
  useLayoutEffect(() => {
    const element = shelf.current;
    if (!element) return;
    // This runs before the shelf's own effect, and nothing inert can take focus.
    element.inert = false;
    const active = document.activeElement;
    const idleComposer =
      active instanceof HTMLTextAreaElement &&
      active === primaryInput(root) &&
      active.value.trim() === '';
    if (
      arrival.current &&
      (active === element || (!byPointer.current && (active === root || idleComposer)))
    )
      focusInto(element);
    // Runs before this body leaves the document, so focus it holds never falls out of the player.
    return () => {
      if (element.contains(document.activeElement)) focusQuietly(element);
    };
  }, [root, shelf]);

  const submit = (answers: Answers) => {
    if (interaction.kind === 'question')
      respond({
        kind: 'question',
        cancelled: false,
        answers: submittedAnswers(interaction.questions, answers),
      });
  };
  const run = (action: ShelfKeyAction) => {
    switch (action.type) {
      case 'approve':
        return respond({ kind: 'approval', optionId: action.optionId });
      case 'tab':
        return setProgress((current) => ({ ...current, tab: action.tab }));
      case 'pick':
        if (interaction.kind === 'question')
          setProgress((current) => pickOption(interaction.questions, current, action.index));
        return;
      case 'pickAndSubmit':
        if (interaction.kind === 'question')
          submit(pickOption(interaction.questions, progress, action.index).answers);
        return;
      case 'focusOther': {
        // Once the key is done, so its character never lands in the field it opens.
        const field = shelf.current?.querySelector<HTMLElement>('[data-prompt-other]');
        window.setTimeout(() => focusQuietly(field), 0);
        return;
      }
      case 'submit':
        return submit(progress.answers);
    }
  };

  useRootKeydown((event) => {
    if (event.defaultPrevented || event.isComposing || event.repeat) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (typingTarget(event.target)) return;
    const { target } = event;
    const inside = target instanceof Node && shelf.current?.contains(target) === true;
    // Number keys answer from anywhere in the player, unless the voice's question is up: then only from the shelf.
    if (beside && !inside) return;
    if (!/^[1-9]$/.test(event.key)) {
      // Enter and the arrows belong to whatever control has focus; an option's own key is Space.
      const control = target instanceof Element ? target.closest('button, a[href], summary') : null;
      if (!inside && target !== root) return;
      if (event.key === 'Enter' && control && !control.matches('[data-prompt-option]')) return;
    }
    const action = shelfKeyAction(interaction, progress, event.key);
    if (action === null) return;
    event.preventDefault();
    run(action);
  }, live && !collapsed);

  const toggle = () => {
    // The control that was pressed goes away with the view it belongs to.
    focusQuietly(shelf.current);
    setChosen(!collapsed);
  };
  const more = waiting > 0 && (
    <span className="prompt-more" title={COPY.moreLabel(waiting)}>
      {COPY.more(waiting)}
    </span>
  );
  const chrome: Chrome = {
    blocked,
    more,
    collapse: (
      <button type="button" className="prompt-quiet ml-auto" onClick={toggle}>
        {COPY.collapse} <span aria-hidden>▾</span>
      </button>
    ),
  };
  const summary = summaryOf(prompt, progress);
  return (
    <div className="prompt-body" data-pending={pending || undefined}>
      {collapsed && (
        <button type="button" aria-expanded={false} className="prompt-bar" onClick={toggle}>
          <span className="prompt-dot" aria-hidden />
          <span className="shrink-0">{summary.label}</span>
          <span className="min-w-0 truncate text-fg-muted">· {summary.detail}</span>
          {more}
          <span className="ml-auto shrink-0 text-fg-subtle">
            {COPY.expand} <span aria-hidden>▴</span>
          </span>
        </button>
      )}
      {/* Hidden, not unmounted: what was typed is still there when the shelf expands. */}
      <div hidden={collapsed} className="prompt-content">
        {interaction.kind === 'approval' ? (
          <Approval
            interaction={interaction}
            chrome={chrome}
            onApprove={(optionId) => run({ type: 'approve', optionId })}
          />
        ) : (
          <Questions
            interaction={interaction}
            chrome={chrome}
            shelf={shelf}
            progress={progress}
            onProgress={setProgress}
            onSubmit={submit}
            onCancel={() => respond({ kind: 'question', cancelled: true, answers: {} })}
          />
        )}
      </div>
      {live && error !== null && (
        <p role="alert" className="text-[13px] leading-5 text-red">
          {error}
        </p>
      )}
      {live && (pending || !connected) && (
        <p role="status" className="font-mono text-xs text-fg-subtle">
          {connected ? COPY.sending : COPY.reconnecting}
        </p>
      )}
    </div>
  );
}

/** What every body shows around its content. */
interface Chrome {
  /** Nothing can be sent now: an answer is on its way, or the worker's feed is reconnecting. */
  readonly blocked: boolean;
  readonly more: ReactNode;
  readonly collapse: ReactNode;
}

const summaryOf = (
  { interaction }: WorkerPrompt,
  { tab, answers }: QuestionProgress,
): { readonly label: string; readonly detail: string } => {
  if (interaction.kind === 'approval')
    return {
      label:
        interaction.agentName === undefined
          ? 'Needs approval'
          : `@${interaction.agentName} needs approval`,
      detail: interaction.command ?? interaction.title,
    };
  const { questions } = interaction;
  if (isSingleQuestion(interaction))
    return { label: COPY.collapsedOne, detail: titleOf(interaction) };
  return {
    label: COPY.collapsed(
      answeredCount(questions, answers),
      visibleQuestions(questions, answers).length,
    ),
    detail: questions[tab]?.tabLabel ?? COPY.submitTab,
  };
};

function Head({ chrome, children }: { readonly chrome: Chrome; readonly children: ReactNode }) {
  return (
    <div className="prompt-head">
      <span className="prompt-dot" aria-hidden />
      {children}
      {chrome.more}
      {chrome.collapse}
    </div>
  );
}

/** The shelf's one button. Like the player's others, it stays focusable while unavailable. */
function Action({
  tone = 'plain',
  unavailable = false,
  onClick,
  children,
}: {
  readonly tone?: 'plain' | 'primary' | 'deny';
  readonly unavailable?: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="prompt-action"
      data-tone={tone}
      aria-disabled={unavailable || undefined}
      onClick={unavailable ? undefined : onClick}
    >
      {children}
    </button>
  );
}

const TONE = { allow_once: 'primary', allow_always: 'plain', deny: 'deny' } as const;

function Approval({
  interaction,
  chrome,
  onApprove,
}: {
  readonly interaction: WorkerApprovalInteraction;
  readonly chrome: Chrome;
  readonly onApprove: (optionId: string) => void;
}) {
  const { toolName, detail, command, cwd, options } = interaction;
  const preview = useMemo(() => approvalPreview(toolName, detail), [toolName, detail]);
  return (
    <>
      <Head chrome={chrome}>
        <span className="min-w-0 truncate">{approvalHead(interaction, preview)}</span>
      </Head>
      {(command !== null || cwd !== null || preview !== null) && (
        // Focusable, so a long preview scrolls from the keyboard.
        <div className="prompt-preview" tabIndex={0} role="group" aria-label="What it wants to do">
          {command !== null && <pre>{command}</pre>}
          {preview !== null && <Preview preview={preview} />}
          {cwd !== null && <small>{cwd}</small>}
        </div>
      )}
      <div className="prompt-actions">
        {options.map((option) => (
          <Action
            key={option.id}
            tone={TONE[option.kind]}
            unavailable={chrome.blocked}
            onClick={() => onApprove(option.id)}
          >
            <Kbd>{option.shortcutDigit}</Kbd> {option.label}
          </Action>
        ))}
      </div>
    </>
  );
}

const MARK = { add: '+ ', del: '- ', ctx: '  ' } as const;

/** An edit as a compact diff, a write as the start of its content, anything else as given. Always plain text. */
function Preview({ preview }: { readonly preview: ApprovalPreview }) {
  if (preview.kind === 'text') return <pre>{preview.text}</pre>;
  return (
    <>
      <span className="break-all text-fg-muted">{preview.path}</span>
      <pre>
        {preview.kind === 'diff'
          ? preview.lines.map((line, index) => (
              <span key={index} data-line={line.kind}>
                {line.kind === 'gap' ? '⋯' : `${MARK[line.kind]}${line.text}`}
              </span>
            ))
          : preview.lines.map((line, index) => (
              <span key={index} data-line="ctx">
                {line}
              </span>
            ))}
        {preview.more > 0 && (
          <span data-line="gap">
            {preview.kind === 'diff'
              ? COPY.moreChanged(preview.more)
              : COPY.moreLines(preview.more)}
          </span>
        )}
      </pre>
    </>
  );
}

interface QuestionsProps {
  readonly interaction: WorkerQuestionInteraction;
  readonly chrome: Chrome;
  readonly shelf: RefObject<HTMLDivElement | null>;
  readonly progress: QuestionProgress;
  readonly onProgress: (progress: QuestionProgress) => void;
  readonly onSubmit: (answers: Answers) => void;
  readonly onCancel: () => void;
}

/**
 * A lone question answers in place; more run as tabs with a Submit review. The choice counts every question, not the
 * visible ones, so a conditional form never changes layout.
 */
function Questions(props: QuestionsProps) {
  const { interaction, chrome, shelf, progress, onProgress, onSubmit, onCancel } = props;
  const { questions } = interaction;
  const { tab, answers } = progress;
  const direct = isSingleQuestion(interaction);
  const question = questions[tab];
  const canSubmit = canSubmitQuestions(questions, answers);
  const cancel = (
    <Action tone="deny" unavailable={chrome.blocked} onClick={onCancel}>
      {COPY.cancel}
    </Action>
  );
  return (
    <>
      <Head chrome={chrome}>
        {direct ? (
          <span className="min-w-0 truncate">{titleOf(interaction)}</span>
        ) : (
          <Tabs {...props} />
        )}
      </Head>
      {question === undefined ? (
        <>
          <Review {...props} />
          <div className="prompt-foot">
            <span>
              {answeredCount(questions, answers) === visibleQuestions(questions, answers).length
                ? COPY.allAnswered
                : COPY.answered(
                    answeredCount(questions, answers),
                    visibleQuestions(questions, answers).length,
                  )}
            </span>
            <div className="prompt-actions">
              <Action
                tone="primary"
                unavailable={!canSubmit || chrome.blocked}
                onClick={() => onSubmit(answers)}
              >
                <Kbd>↵</Kbd> {COPY.submitAll}
              </Action>
              {cancel}
            </div>
          </div>
        </>
      ) : (
        <QuestionPane
          key={question.id}
          question={question}
          values={answers[question.id]}
          direct={direct}
          blocked={chrome.blocked}
          canSubmit={canSubmit}
          shelf={shelf}
          cancel={cancel}
          onPick={(index) => {
            const next = pickOption(questions, progress, index);
            if (direct && !question.multiSelect) onSubmit(next.answers);
            else onProgress(next);
          }}
          onSave={(text) => {
            const next = saveText(questions, progress, text);
            if (next === progress) return;
            if (direct && !question.multiSelect) onSubmit(next.answers);
            else onProgress(next);
          }}
          onDone={() =>
            direct
              ? onSubmit(answers)
              : onProgress({ ...progress, tab: nextTab(questions, answers, tab) })
          }
        />
      )}
    </>
  );
}

function Tabs({ interaction, progress, onProgress }: QuestionsProps) {
  const { questions } = interaction;
  const { tab, answers } = progress;
  const visible = visibleQuestions(questions, answers);
  const item = (index: number, children: ReactNode) => (
    <button
      key={index}
      type="button"
      className="prompt-tab"
      aria-current={index === tab ? 'step' : undefined}
      onClick={() => onProgress({ ...progress, tab: index })}
    >
      {children}
    </button>
  );
  return (
    <nav aria-label="Questions" className="flex min-w-0 flex-wrap items-center gap-1">
      {questions.map(
        (question, index) =>
          visible.includes(question) &&
          item(
            index,
            <>
              {question.tabLabel}
              {isAnswered(question, answers[question.id]) && (
                <span className="text-green">
                  <span aria-hidden>✓</span>
                  <span className="sr-only">answered</span>
                </span>
              )}
            </>,
          ),
      )}
      {item(questions.length, COPY.submitTab)}
    </nav>
  );
}

function Review({ interaction, progress, onProgress }: QuestionsProps) {
  const { questions } = interaction;
  const { answers } = progress;
  return (
    <div className="prompt-review">
      {visibleQuestions(questions, answers).map((question) => {
        const values = answers[question.id];
        return (
          <div key={question.id} className="prompt-review-row">
            <strong>{question.tabLabel}</strong>
            {isAnswered(question, values) ? (
              <span className="wrap-anywhere whitespace-pre-wrap">
                {reviewText(question, values, COPY.mask)}
              </span>
            ) : (
              <span className={question.allowEmpty === true ? 'text-fg-muted' : 'text-amber'}>
                {question.allowEmpty === true ? COPY.leftBlank : COPY.unanswered}{' '}
                <button
                  type="button"
                  className="prompt-quiet"
                  onClick={() => onProgress({ ...progress, tab: questions.indexOf(question) })}
                >
                  {COPY.answerNow}
                </button>
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

interface QuestionPaneProps {
  readonly question: QuestionItem;
  readonly values: readonly string[] | undefined;
  /** The prompt's only question: answering it submits. */
  readonly direct: boolean;
  readonly blocked: boolean;
  readonly canSubmit: boolean;
  readonly shelf: RefObject<HTMLDivElement | null>;
  readonly cancel: ReactNode;
  readonly onPick: (index: number) => void;
  readonly onSave: (text: string) => void;
  /** Submits a lone multi-select question, or moves on from a tabbed one. */
  readonly onDone: () => void;
}

/** One question. Mounted anew for each, handing focus it holds back to the shelf, and taking it from there. */
function QuestionPane(props: QuestionPaneProps) {
  const { question, values, direct, blocked, canSubmit, shelf, cancel, onDone } = props;
  const textId = useDomId('fc-prompt-question');
  const pane = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = pane.current;
    const holder = shelf.current;
    if (holder && document.activeElement === holder) focusInto(holder);
    return () => {
      if (element?.contains(document.activeElement)) focusQuietly(holder);
    };
  }, [shelf]);
  const free = question.options.length === 0;
  const count = question.options.length;
  const custom = question.allowCustomAnswer ? ` · ${count + 1} your own` : '';
  const hint = question.multiSelect
    ? `1–${count} toggle · Enter to ${direct ? 'submit' : 'continue'}`
    : `1–${count} ${direct ? 'answer' : 'select'}${custom}${direct ? '' : ' · ←/→ questions'}`;
  return (
    <div ref={pane} className="prompt-content">
      <p id={textId} className="prompt-question">
        {question.question}
      </p>
      {free ? (
        <FreeText {...props} labelledBy={textId} />
      ) : (
        <>
          <Options {...props} labelledBy={textId} />
          <div className="prompt-foot">
            <span>{hint}</span>
            <div className="prompt-actions">
              {question.multiSelect && (
                <Action
                  tone={direct || (values ?? []).length > 0 ? 'primary' : 'plain'}
                  unavailable={direct && (!canSubmit || blocked)}
                  onClick={onDone}
                >
                  <Kbd>↵</Kbd> {direct ? COPY.submit : COPY.continue}
                </Action>
              )}
              {direct && cancel}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/** A question's options as numbered rows, plus a row for the listener's own answer when it takes one. */
function Options({
  question,
  values = [],
  direct,
  blocked,
  labelledBy,
  onPick,
  onSave,
}: QuestionPaneProps & { readonly labelledBy: string }) {
  const { multiSelect, options } = question;
  // A pick submits at once when direct, so it waits like any other submit.
  const locked = blocked && direct;
  return (
    <div
      role={multiSelect ? 'group' : 'radiogroup'}
      aria-labelledby={labelledBy}
      className="prompt-options"
    >
      {options.map((option, index) => {
        const checked = values.includes(option.id);
        return (
          <button
            key={option.id}
            type="button"
            role={multiSelect ? 'checkbox' : 'radio'}
            aria-checked={checked}
            aria-disabled={locked || undefined}
            data-prompt-option
            className="prompt-option"
            onClick={locked ? undefined : () => onPick(index)}
          >
            <Kbd>{index + 1}</Kbd>
            <span className="flex min-w-0 flex-col">
              <span>
                {option.label}
                {option.recommended && (
                  <span className="ml-1.5 font-mono text-[11px] text-cyan">{COPY.recommended}</span>
                )}
              </span>
              {option.description !== null && (
                <span className="text-[13px] text-fg-muted">{option.description}</span>
              )}
            </span>
            <span aria-hidden className={`ml-auto text-cyan ${checked ? '' : 'opacity-0'}`}>
              ✓
            </span>
          </button>
        );
      })}
      {question.allowCustomAnswer && (
        <label className="prompt-field">
          <Kbd>{options.length + 1}</Kbd>
          <span className="sr-only">{COPY.otherLabel}</span>
          <input
            type={question.isSecret ? 'password' : 'text'}
            data-prompt-other
            autoComplete="off"
            readOnly={locked}
            defaultValue={customValue(question, values)}
            placeholder={
              question.placeholder ??
              (multiSelect ? COPY.otherMulti : direct ? COPY.otherDirect : COPY.other)
            }
            // Typed but not entered still counts among several choices: leaving the box saves it.
            onBlur={
              multiSelect
                ? (event: FocusEvent<HTMLInputElement>) => onSave(event.currentTarget.value)
                : undefined
            }
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
              event.preventDefault();
              if (!locked) onSave(event.currentTarget.value);
            }}
          />
        </label>
      )}
    </div>
  );
}

/**
 * The text box of a question without options: one line, where Enter saves, or several, where Enter is a new line and
 * Ctrl or ⌘ with Enter saves. For a lone question saving submits.
 */
function FreeText({
  question,
  values,
  direct,
  blocked,
  labelledBy,
  cancel,
  onSave,
}: QuestionPaneProps & { readonly labelledBy: string }) {
  const [value, setValue] = useState(values?.[0] ?? question.defaultValue ?? '');
  const [revealed, setRevealed] = useState(false);
  const multiline = question.multiline === true;
  const masked = question.isSecret && !revealed;
  const unavailable = (direct && blocked) || (question.allowEmpty !== true && value.trim() === '');
  const save = () => {
    if (!unavailable) onSave(value);
  };
  const field = {
    [FIELD]: '',
    value,
    'aria-labelledby': labelledBy,
    placeholder: question.placeholder ?? COPY.freeText,
    autoComplete: 'off',
    onChange: (event: { readonly target: { readonly value: string } }) =>
      setValue(event.target.value),
    onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
      if (multiline && !event.metaKey && !event.ctrlKey) return;
      event.preventDefault();
      save();
    },
  };
  const verb = direct ? 'submit' : 'save & continue';
  const hint = multiline
    ? `Enter for a new line · Ctrl or ⌘ + Enter to ${verb}`
    : `Enter to ${verb}`;
  return (
    <>
      <div className="prompt-field">
        {multiline ? (
          <textarea {...field} rows={4} data-masked={masked || undefined} />
        ) : (
          <input {...field} type={masked ? 'password' : 'text'} />
        )}
        {question.isSecret && (
          <button
            type="button"
            className="prompt-quiet"
            aria-pressed={revealed}
            aria-label="Show the answer"
            onClick={() => setRevealed(!revealed)}
          >
            {revealed ? COPY.hide : COPY.show}
          </button>
        )}
      </div>
      <div className="prompt-foot">
        <span>
          {question.isSecret ? COPY.secretHint : ''}
          {hint}
        </span>
        <div className="prompt-actions">
          <Action tone="primary" unavailable={unavailable} onClick={save}>
            {direct ? COPY.submit : COPY.save}
          </Action>
          {direct && cancel}
        </div>
      </div>
    </>
  );
}
