import type { InputQuestion, QuestionAnswer } from '@mose/protocol';
import { ZoomIn } from 'lucide-react';
import { useEffect, useId, useMemo, useState } from 'react';
import { useServices, useSituation, useUnavailable } from '@/lib/connection/context.ts';
import { isUnavailable } from '@/lib/connection/domain.ts';
import { t } from '@/lib/i18n.ts';
import { cardBubble, optionImageSrc, type QuestionItem } from '@/lib/requests.ts';
import { cn } from '@/lib/utils';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog';
import {
  Questionnaire,
  QuestionnaireActions,
  QuestionnaireChoice,
  QuestionnaireChoiceDescription,
  QuestionnaireChoices,
  QuestionnaireDescription,
  QuestionnaireItem,
  QuestionnaireNext,
  QuestionnairePrevious,
  QuestionnaireProgress,
  QuestionnaireSubmit,
  QuestionnaireTitle,
} from './ui/questionnaire';
import { Textarea } from './ui/textarea';

/** Value of the free-text choice; option ids come from the agent, so this one is deliberately unlikely. */
const OTHER = '\u0000other';

/**
 * Choices sit on the page background so they stand out from the bubble (muted is the bubble's own shade);
 * a chosen one stays fully visible once the card is locked or offline.
 */
const choiceClass =
  'bg-background/60 hover:bg-background data-checked:bg-background data-checked:data-disabled:opacity-100 dark:bg-background/40 dark:data-checked:bg-background';

function OptionImage({ src, alt }: { src: string; alt: string }) {
  const url = optionImageSrc(src);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  if (!url || failed)
    return (
      <span className="mb-1.5 grid aspect-4/3 place-items-center rounded-md bg-muted text-caption-1 text-muted-foreground">
        {t('Image unavailable')}
      </span>
    );
  return (
    <span className="relative mb-1.5 block aspect-4/3 overflow-hidden rounded-md bg-muted">
      <img className="size-full object-cover" src={url} alt={alt} onError={() => setFailed(true)} />
      {/* Above the choice's invisible full-size input, and clickable even while the choice is disabled. */}
      <Button
        type="button"
        variant="secondary"
        size="icon-xs"
        className="pointer-events-auto absolute top-2 right-2 z-20 rounded-full opacity-90"
        aria-label={t('Zoom in: {name}', { name: alt })}
        onClick={event => {
          event.preventDefault();
          event.stopPropagation();
          setOpen(true);
        }}
      >
        <ZoomIn />
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        {/* The dialog is portalled but its React events still bubble to the questionnaire form, whose arrow keys
            would otherwise turn the questions behind it. */}
        <DialogContent
          className="w-[min(92vw,56rem)] max-w-[92vw] sm:max-w-[92vw]"
          onClick={event => event.stopPropagation()}
          onKeyDown={event => event.stopPropagation()}
        >
          <DialogTitle>{alt}</DialogTitle>
          <DialogDescription>{t('View the option image; close it to keep choosing.')}</DialogDescription>
          <img className="m-auto max-h-[72dvh] max-w-full object-contain" src={url} alt={alt} />
        </DialogContent>
      </Dialog>
    </span>
  );
}

type Answers = Record<string, QuestionAnswer>;

const EMPTY: QuestionAnswer = { selected: [] };
const hasAnswer = (answer: QuestionAnswer | undefined) => Boolean(answer?.selected.length || answer?.other?.trim());

/**
 * Sending the card's answers: busy until the host answers or refuses (the request times out at the latest) or the
 * card is no longer pending, so it takes one answer at a time; failed after a refusal (said by the failure toast; a
 * host that has not built cards marks them instead).
 */
export function useSend(item: QuestionItem, conversation: string) {
  const { session } = useServices();
  // Nothing that needs the computer can work: the card waits, and the status line under the agent's name says why.
  const offline = useSituation().blocked.actions;
  const [busy, setBusy] = useState(false),
    [failed, setFailed] = useState(false);
  const locked = item.status !== 'pending';
  useEffect(() => {
    if (item.status === 'pending') return;
    setBusy(false);
    setFailed(false);
  }, [item.status]);
  const submit = async (value: Answers) => {
    if (busy || locked || offline) return;
    setBusy(true);
    setFailed(false);
    try {
      await session.domains.requests.answerChoice(conversation, item.id, value);
    } catch (cause) {
      setFailed(true);
      if (!isUnavailable(cause)) session.fail(cause instanceof Error ? cause.message : t('Reply not sent'));
    } finally {
      setBusy(false);
    }
  };
  return { busy, failed, offline, locked, submit };
}

/** The answers being written, in the card's own state: picks, Other turned on, free text. */
function useDraft(item: QuestionItem, submit: (value: Answers) => Promise<void>) {
  const [draft, setDraft] = useState<Answers>(item.answers ?? {});
  const [others, setOthers] = useState<Record<string, boolean>>({});
  const answers = item.answers ?? draft;
  const update = (id: string, answer: QuestionAnswer) => setDraft(previous => ({ ...previous, [id]: answer }));
  const choose = (question: InputQuestion, value: string) => {
    if (value === OTHER) {
      setOthers(previous => ({ ...previous, [question.id]: true }));
      update(question.id, { selected: [], other: answers[question.id]?.other ?? '' });
      return;
    }
    const chosen = { ...draft, [question.id]: { selected: [value] } };
    setDraft(chosen);
    setOthers(previous => ({ ...previous, [question.id]: false }));
    if (item.questions.length === 1) void submit(chosen);
  };
  const toggle = (question: InputQuestion, id: string) => {
    const answer = answers[question.id] ?? EMPTY;
    const selected = answer.selected.includes(id)
      ? answer.selected.filter(value => value !== id)
      : [...answer.selected, id];
    update(question.id, { selected, ...(answer.other !== undefined ? { other: answer.other } : {}) });
  };
  const toggleOther = (question: InputQuestion, on: boolean) => {
    const answer = answers[question.id] ?? EMPTY;
    setOthers(previous => ({ ...previous, [question.id]: on }));
    update(question.id, { selected: answer.selected, ...(on ? { other: answer.other ?? '' } : {}) });
  };
  return { draft, answers, others, update, choose, toggle, toggleOther };
}

type Draft = ReturnType<typeof useDraft>;

/** Confirm shows unless one single-choice question with options sends on its pick; after a failed send it shows. */
function needsConfirm(item: QuestionItem, others: Record<string, boolean>, failed: boolean): boolean {
  const first = item.questions[0];
  if (item.questions.length > 1 || first?.multiple || !first?.options.length) return true;
  return Object.values(others).some(Boolean) || (failed && item.status === 'pending');
}

/**
 * The agent's question as a questionnaire inside its bubble: one question at a time with Previous / Next, the
 * card's own state holding the answers. A single single-choice question with options submits on the first pick.
 */
export function QuestionCard({ item, conversation }: { item: QuestionItem; conversation: string }) {
  // The host has not built request cards yet: the card says so instead of a failure.
  const unavailable = useUnavailable('requests');
  const { busy, failed, offline, locked, submit } = useSend(item, conversation);
  const draft = useDraft(item, submit);
  const [current, setCurrent] = useState(item.questions[0]?.id ?? '');
  const items = useMemo(
    () => item.questions.map(question => ({ name: question.id, required: true })),
    [item.questions],
  );
  const ready = item.questions.every(question => hasAnswer(draft.answers[question.id]));
  const index = Math.max(
    0,
    item.questions.findIndex(question => question.id === current),
  );
  const next = item.questions[index + 1];
  // A locked card keeps Previous / Next so every recorded answer can still be looked at.
  const actions = needsConfirm(item, draft.others, failed) && (!locked || item.questions.length > 1);
  const position = t('Question {current} of {total}', { current: index + 1, total: item.questions.length });

  return (
    <Questionnaire
      className={cn(cardBubble, 'w-[min(85%,36rem)] gap-5 py-4')}
      aria-label={t('Please choose')}
      items={items}
      item={current}
      onItemChange={setCurrent}
      onSubmit={event => {
        // Reached from the keyboard (Enter on the last question); the buttons submit through their own clicks.
        event.preventDefault();
        if (ready) void submit(draft.draft);
      }}
    >
      {item.questions.length > 1 && (
        <QuestionnaireProgress aria-label={t('Question progress')} aria-valuetext={position}>
          {position}
        </QuestionnaireProgress>
      )}
      {item.questions.map(question => (
        <QuestionField key={question.id} question={question} draft={draft} disabled={locked || busy || offline} />
      ))}
      {actions && (
        <QuestionnaireActions>
          <QuestionnairePrevious>{t('Previous')}</QuestionnairePrevious>
          {/* Moves on by the card's own rule (a pick or non-empty other text), which the primitive cannot see:
              to it a checked Other counts as answered and a free-text-only question never does. */}
          <QuestionnaireNext
            disabled={!locked && !hasAnswer(draft.answers[current])}
            onClick={event => {
              event.preventDefault();
              if (next) setCurrent(next.id);
            }}
          >
            {t('Next')}
          </QuestionnaireNext>
          {!locked && (
            <QuestionnaireSubmit
              disabled={!ready || busy || offline}
              onClick={event => {
                event.preventDefault();
                void submit(draft.draft);
              }}
            >
              {busy ? t('Submitting…') : t('Confirm choice')}
            </QuestionnaireSubmit>
          )}
        </QuestionnaireActions>
      )}
      {locked ? (
        <p className="text-caption-1 text-muted-foreground" role="status">
          {item.status === 'answered'
            ? t('Choice submitted')
            : t('This choice has closed; you can still answer in the conversation.')}
        </p>
      ) : (
        unavailable && <CardNotConnected />
      )}
    </Questionnaire>
  );
}

/** One question: its title, its options (pictures when any has one), Other, and the free answer. */
function QuestionField({ question, draft, disabled }: { question: InputQuestion; draft: Draft; disabled: boolean }) {
  const answer = draft.answers[question.id] ?? EMPTY,
    other = Boolean(answer.other !== undefined && (answer.other || draft.others[question.id]));
  const pictured = question.options.some(option => option.image);
  const freeText = question.allowOther && (other || !question.options.length);
  const hintId = useId();
  return (
    <QuestionnaireItem name={question.id} multiple={question.multiple} required>
      <QuestionnaireTitle className="wrap-anywhere">{question.question}</QuestionnaireTitle>
      {question.multiple && <QuestionnaireDescription>{t('You can choose more than one')}</QuestionnaireDescription>}
      {question.options.length > 0 && (
        <QuestionnaireChoices className={cn(pictured && 'grid-cols-2')}>
          {question.options.map(option => (
            <QuestionnaireChoice
              key={option.id}
              className={choiceClass}
              value={option.id}
              disabled={disabled}
              checked={answer.selected.includes(option.id)}
              onChange={() => {
                if (question.multiple) draft.toggle(question, option.id);
                else draft.choose(question, option.id);
              }}
            >
              {pictured &&
                (option.image ? (
                  <OptionImage src={option.image} alt={option.label} />
                ) : (
                  <span className="mb-1.5 aspect-4/3 rounded-md bg-muted" />
                ))}
              <span className="wrap-anywhere">{option.label}</span>
              {option.description && (
                <QuestionnaireChoiceDescription className="wrap-anywhere">
                  {option.description}
                </QuestionnaireChoiceDescription>
              )}
            </QuestionnaireChoice>
          ))}
          {question.allowOther && (
            <QuestionnaireChoice
              className={choiceClass}
              value={OTHER}
              disabled={disabled}
              checked={other}
              onChange={event => {
                if (question.multiple) draft.toggleOther(question, event.target.checked);
                else draft.choose(question, OTHER);
              }}
            >
              {t('Other')}
            </QuestionnaireChoice>
          )}
        </QuestionnaireChoices>
      )}
      {freeText && (
        <>
          <Textarea
            disabled={disabled}
            className="min-h-20 bg-background"
            aria-label={t('{question}: other answer', { question: question.question })}
            aria-describedby={hintId}
            value={answer.other ?? ''}
            maxLength={4000}
            placeholder={t('Write your thoughts')}
            onChange={event =>
              draft.update(question.id, {
                selected: question.multiple ? answer.selected : [],
                other: event.target.value,
              })
            }
          />
          {/* What is typed here goes to the model as it is, unlike the sign-in card's password. */}
          <p id={hintId} className="text-caption-1 text-muted-foreground">
            {t('The agent reads what you write here. Never enter a password or code.')}
          </p>
        </>
      )}
    </QuestionnaireItem>
  );
}

/** A pending card whose answer the host has not built yet: a short line, never a failure. */
export function CardNotConnected() {
  return (
    <p className="text-caption-1 text-muted-foreground" role="status">
      {t('Not connected yet')}
    </p>
  );
}
