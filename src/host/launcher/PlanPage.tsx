/**
 * PlanPage — the making sheet's second page and the approval gate before making (system.md §9 Plan
 * and Can't make as asked; `prompt-flow` "The plan page shows the questions and the plan together",
 * "The plan page is the approval gate before making"). Nothing is made until `Make it` is taken.
 *
 * "Here's the plan", the person's words quoted as the hero, then "A few choices" (the clarify
 * questions, at most three, as soon as they land; "Decide for me" selected on each) and "What I'll
 * make" (the plan rows, skeleton rows until they land). Tapping a row edits it IN PLACE, one at a
 * time, with Save and Cancel at full targets (`prompt-flow.ts#updatePlanRow`); a row the person
 * rewrote shows their words and "Edited". No SDK-specific or engineering-internal detail appears
 * here: the rows are the model's own plain words, rendered through the shared Whim Syntax renderer
 * when not being edited. A new app's proposed name is the first row, edited like the others but in one
 * line, and drawn as plain text: it is a name, not prose. Answers never appear in the rows — they
 * travel to making as `clarifications`. The row that says what the app won't do (`leftOut`) is not edited: its
 * words changed into a promise would go to the build.
 *
 * M9 (system.md §4.4): `Make it` is where the making ember sets out from (`TravelLayer`): it appears
 * over the button, as large as fits in it, and travels to the Making page's 128 as this page fades
 * out under that one.
 *
 * When clarify answered that the request can't be made as asked, the page is the limit state
 * instead: the reason, a card with the nearest thing that could be made, `Make that instead` and
 * `Change my idea`.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Keyboard, Pressable, StyleSheet, View } from 'react-native';
import type { ViewInstance } from 'react-native';
import Animated, { Easing, FadeIn, ReduceMotion, useAnimatedStyle, useSharedValue, withDelay, withSpring, withTiming } from 'react-native-reanimated';
import { LAYOUT, RADII, SPACE } from '../../design/tokens';
import { Button } from '../ui/Button';
import { Chip } from '../ui/Chip';
import { Ember } from '../ui/Ember';
import { Icon } from '../ui/Icon';
import { Notice } from '../ui/Notice';
import { useSheetBack } from '../ui/Sheet';
import { Skeleton, SkeletonBlock } from '../ui/Skeleton';
import { Text, wrappingType } from '../ui/Text';
import { TextArea, TextField } from '../ui/TextField';
import { useTokens } from '../ui/tokens';
import { useTravelSource } from '../ui/TravelLayer';
import { buttonMetrics, CHIP, iconBesideText, makeStyles, PRESS_RETENTION, springConfig, staggerDelay, timingOf } from '../ui/tokens-pure';
import { timing } from '../ui/motion';
import WhimProse from '../ui/whim-prose/WhimProse';
import { REFLOW } from '../ui/AppTile';
import type { InstalledApp } from './app-index';
import { ChangingLine } from './ChangingLine';
import { COPY, planHeadline, planMakeHeader, quotedWords, workingPlanPhrase } from './copy';
import { FlowNoticeBlock } from './FlowNoticeBlock';
import KeyboardShell from './KeyboardShell';
import { answerSummary, foldedAt, isAnswered, type BlockExtent } from './plan-questions';
import { PROPOSED_NAME_MAX_CHARS, proposedNameFrom } from './proposed-name';
import {
  onCopy,
  OTHER_ANSWER_MAX_CHARS,
  planBackAction,
  showsChips,
  type AnswerChange,
  type FlowAnswer,
  type FlowName,
  type FlowPlanRow,
  type FlowQuestion,
  type PlanProblem,
  type PlanScreen,
} from './prompt-flow';
import { useRetryGate } from './refusal-window';

/** The radio or checkbox drawn at the start of an option row. */
const MARK = 24;

/** The plan row's geometry, exported so its skeleton draws the same space. */
export const PLAN_ROW = { minHeight: 72, count: 3 } as const;
/** A question's skeleton: one headline-height bar over a row of chip-height blocks. */
export const QUESTION_SKELETON = { barWidth: '58%', barHeight: 22, chipWidths: [84, 112, 72] } as const;

/** M8: a plan row landing rises this far as it fades in. */
const RISE = 8;
const SMOOTH = springConfig('smooth');
const FADE_IN = timingOf('fadeIn');
/** M8: questions landing over their skeleton, and M25: Save and Cancel under a row grown into its
 *  text area, fade in on `fade-in`. The questions' fade is itself the Reduce Motion form, so Reanimated's
 *  OS Reduce Motion default must not skip it. */
const FADES_IN = FadeIn.duration(FADE_IN.duration).easing(Easing.bezier(...FADE_IN.bezier));
const QUESTION_IN = FADES_IN.reduceMotion(ReduceMotion.Never);

export interface PlanPageProps {
  screen: PlanScreen;
  /** Change mode: the app being changed heads the page with its tile and name. */
  editing?: InstalledApp;
  /** Back: return to Describe with the words and answers kept. While a row is being edited, back
   *  cancels that edit instead (`planBackAction`). Android back takes the same step (`useSheetBack`). */
  onBack: () => void;
  onAnswer: (questionId: string, change: AnswerChange) => void;
  onChangeName: (text: string) => void;
  onChangeRow: (index: number, text: string) => void;
  /** `Make it` / `Make the change`: the first moment a generation request is sent. */
  onMake: () => void;
  /** "Try again" after the page could not reach the server: sends the request it was missing. */
  onTryAgain: () => void;
  /** The limit state's `Make that instead`. */
  onMakeInstead: () => void;
}

const styles = makeStyles((t) => ({
  content: { paddingHorizontal: LAYOUT.gutter, paddingBottom: SPACE[4], gap: SPACE[4] },
  footer: { paddingHorizontal: LAYOUT.gutter, paddingTop: LAYOUT.actionAreaTop, paddingBottom: LAYOUT.actionAreaBottom, gap: SPACE[3] },
  section: { gap: SPACE[3] },
  question: { gap: SPACE[2] },
  chips: { flexDirection: 'row' as const, flexWrap: 'wrap' as const, gap: SPACE[2] },
  group: { backgroundColor: t.colors['sheet-group'], borderRadius: RADII.lg.radius, borderCurve: 'continuous' as const, overflow: 'hidden' as const },
  separator: { height: 1, backgroundColor: t.colors.separator, marginLeft: LAYOUT.separatorInset },
  option: {
    minHeight: LAYOUT.listRowMinHeight,
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    gap: SPACE[3],
    paddingVertical: LAYOUT.listRowPaddingVertical,
    paddingHorizontal: LAYOUT.listRowPaddingHorizontal,
  },
  grow: { flex: 1 },
  /** A block that changes size as a layout transition shows only what fits the size it has reached. */
  clip: { overflow: 'hidden' as const },
  mark: { width: iconBesideText(t, MARK), height: iconBesideText(t, MARK), alignItems: 'center' as const, justifyContent: 'center' as const, borderWidth: 2 },
  markDot: { width: iconBesideText(t, MARK) / 2, height: iconBesideText(t, MARK) / 2, borderRadius: iconBesideText(t, MARK) / 4 },
  folded: {
    minHeight: LAYOUT.listRowMinHeight,
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    gap: SPACE[3],
    paddingHorizontal: LAYOUT.listRowPaddingHorizontal,
    backgroundColor: t.colors['sheet-group'],
    borderRadius: RADII.lg.radius,
    borderCurve: 'continuous' as const,
  },
  /** A plan row's frame: what rises as the plan lands and grows as the row is edited; it clips what
   *  it holds to the size it has reached. */
  rowFrame: { backgroundColor: t.colors['sheet-group'], borderRadius: RADII.lg.radius, borderCurve: 'continuous' as const, overflow: 'hidden' as const },
  row: {
    minHeight: PLAN_ROW.minHeight,
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    gap: SPACE[3],
    paddingVertical: LAYOUT.listRowPaddingVertical,
    paddingHorizontal: LAYOUT.listRowPaddingHorizontal,
  },
  rowEditing: { gap: SPACE[3], padding: LAYOUT.listRowPaddingHorizontal },
  rowActions: { flexDirection: 'row' as const, justifyContent: 'flex-end' as const, gap: SPACE[2] },
  rows: { gap: SPACE[2] },
  planSection: { gap: SPACE[4] },
  card: { gap: SPACE[2], padding: LAYOUT.cardPadding, backgroundColor: t.colors['sheet-group'], borderRadius: RADII.lg.radius, borderCurve: 'continuous' as const },
  skeletonChips: { flexDirection: 'row' as const, gap: SPACE[2], marginTop: SPACE[2] },
}));

/** A request the page needed and did not get: a connection problem is said plainly, never as an
 *  error (system.md §8); anything else is. */
function ProblemNotice({ problem }: Readonly<{ problem: PlanProblem }>) {
  return <Notice tone={problem.offline ? 'neutral' : 'danger'} message={problem.reason} />;
}

/** The radio (one pick, a ring with a dot) or checkbox (several, a square with a `check`) that
 *  shows an option row can be chosen, and whether it is. "Decide for me" draws it in `ember`, every
 *  other option in `ink`. */
export function OptionMark({ multiple, checked, decide }: Readonly<{ multiple: boolean; checked: boolean; decide: boolean }>) {
  const t = useTokens();
  const s = styles(t);
  const accent = decide ? t.colors.ember : t.colors.ink;
  const shape = { borderRadius: multiple ? RADII.sm.radius : iconBesideText(t, MARK) / 2, borderColor: checked ? accent : t.colors['text-2'], backgroundColor: checked && multiple ? accent : 'transparent' };
  let inside: React.ReactNode = null;
  if (checked) inside = multiple ? <Icon name="check" size={iconBesideText(t, 16)} color={decide ? t.colors['on-ember'] : t.colors['on-ink']} /> : <View style={[s.markDot, { backgroundColor: accent }]} />;
  return (
    <View style={[s.mark, shape]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {inside}
    </View>
  );
}

/** One full-width option row (system.md §7.1 Question row): a radio (one pick) or a checkbox
 *  (several) ahead of the label. "Decide for me" keeps its chip look: `ember-text` label,
 *  `ember-soft` fill when picked. */
function OptionRow({ label, checked, multiple, decide, onPress, last }: Readonly<{ label: string; checked: boolean; multiple: boolean; decide: boolean; onPress: () => void; last: boolean }>) {
  const t = useTokens();
  const s = styles(t);
  const resting = decide && checked ? { backgroundColor: t.colors['ember-soft'] } : null;
  return (
    <>
      <Pressable
        onPress={onPress}
        pressRetentionOffset={PRESS_RETENTION}
        style={({ pressed }) => [s.option, pressed ? { backgroundColor: t.colors.fill } : resting]}
        accessibilityRole={multiple ? 'checkbox' : 'radio'}
        accessibilityLabel={label}
        accessibilityState={{ checked }}
      >
        <OptionMark multiple={multiple} checked={checked} decide={decide} />
        <View style={s.grow}>
          <Text color={decide ? 'ember-text' : 'text'}>{label}</Text>
        </View>
      </Pressable>
      {last ? null : <View style={s.separator} />}
    </>
  );
}

interface QuestionRowProps {
  question: FlowQuestion;
  answer: FlowAnswer;
  folded: boolean;
  /** M8: the question landed while the page was up, so it fades in over its skeleton. */
  fadesIn: boolean;
  onAnswer: (change: AnswerChange) => void;
  onReopen: () => void;
  onExtent: (extent: BlockExtent) => void;
}

/** One question (system.md §7.1 Question row): the question in `headline`, an optional hint, its
 *  options as wrapping chips (every option ≤ 20 characters) or as full-width rows, "Decide for me"
 *  last, then "Other" when allowed. Answered and scrolled past, it is one line that reopens. M8: its
 *  block collapses and reopens as a `smooth` layout transition, retargeting one still running, and
 *  at once under Reduce Motion. Collapsing above the view, it leaves what is in view
 *  where it is: the page's scroll view keeps its visible content (`keepsVisibleContent`). */
function QuestionRow({ question, answer, folded, fadesIn, onAnswer, onReopen, onExtent }: Readonly<QuestionRowProps>) {
  const t = useTokens();
  return (
    <Animated.View
      layout={t.reduceMotion ? undefined : REFLOW}
      entering={fadesIn ? QUESTION_IN : undefined}
      onLayout={(event) => onExtent(event.nativeEvent.layout)}
      style={styles(t).clip}
    >
      {folded ? <FoldedQuestion question={question} answer={answer} onReopen={onReopen} /> : <OpenQuestion question={question} answer={answer} onAnswer={onAnswer} />}
    </Animated.View>
  );
}

/** An answered question scrolled past: one line holding its answer, which reopens it. */
function FoldedQuestion({ question, answer, onReopen }: Readonly<Pick<QuestionRowProps, 'question' | 'answer' | 'onReopen'>>) {
  const t = useTokens();
  const s = styles(t);
  const summary = answerSummary(question, answer);
  return (
    <Pressable
      onPress={onReopen}
      pressRetentionOffset={PRESS_RETENTION}
      style={s.folded}
      accessibilityRole="button"
      accessibilityLabel={`${question.question}, ${summary}`}
      accessibilityHint={COPY.planQuestionReopenHint}
    >
      <View style={s.grow}>
        <Text numberOfLines={1}>{summary}</Text>
      </View>
      <Icon name="chevron-down" size={iconBesideText(t, 20)} color={t.colors['text-2']} />
    </Pressable>
  );
}

/** A question open: its words, its options, and "Other" when allowed. */
function OpenQuestion({ question, answer, onAnswer }: Readonly<Pick<QuestionRowProps, 'question' | 'answer' | 'onAnswer'>>) {
  const t = useTokens();
  const s = styles(t);
  const multiple = question.select === 'many';
  const chips = showsChips(question);
  const options = [...question.options.map((option) => ({ label: option, checked: answer.choices.includes(option), change: { kind: 'pick', option } as AnswerChange })), { label: COPY.clarifyDecide, checked: answer.decide, change: { kind: 'decide' } as AnswerChange }];
  return (
    <View style={s.question}>
      <Text type="headline">{question.question}</Text>
      {multiple ? (
        <Text type="footnote" color="text-2">
          {COPY.clarifyPickMany}
        </Text>
      ) : null}
      {chips ? (
        <View style={s.chips}>
          {options.map((option, i) => (
            <Chip
              key={option.label}
              label={option.label}
              kind={i === options.length - 1 ? 'decide' : 'choice'}
              selected={option.checked}
              multiple={multiple}
              onPress={() => onAnswer(option.change)}
            />
          ))}
        </View>
      ) : (
        <View style={s.group}>
          {options.map((option, i) => (
            <OptionRow key={option.label} label={option.label} checked={option.checked} multiple={multiple} decide={i === options.length - 1} last={i === options.length - 1} onPress={() => onAnswer(option.change)} />
          ))}
        </View>
      )}
      {question.other ? (
        <TextField
          value={answer.other}
          onChangeText={(text) => onAnswer({ kind: 'type', text })}
          placeholder={COPY.clarifyOtherPlaceholder}
          accessibilityLabel={`${question.question}, ${COPY.clarifyOtherPlaceholder}`}
          maxLength={OTHER_ANSWER_MAX_CHARS}
          returnKeyType="done"
        />
      ) : null}
    </View>
  );
}

/** A question's loading state: the shape it will have (a bar over a row of chips). */
function QuestionsSkeleton() {
  const s = styles(useTokens());
  return (
    <Skeleton label={COPY.workingClarify}>
      <SkeletonBlock width={QUESTION_SKELETON.barWidth} height={QUESTION_SKELETON.barHeight} radius={RADII.xs.radius} />
      <View style={s.skeletonChips}>
        {QUESTION_SKELETON.chipWidths.map((width) => (
          <SkeletonBlock key={width} width={width} height={CHIP.height} radius={RADII.full.radius} />
        ))}
      </View>
    </Skeleton>
  );
}

/** The plan rows' loading state: the rows' exact geometry, deliberately irregular in width so identical
 *  bars never read as a progress bar. */
function RowsSkeleton({ editing }: Readonly<{ editing: boolean }>) {
  const s = styles(useTokens());
  const widths = ['100%', '92%', '84%'] as const;
  return (
    <Skeleton label={workingPlanPhrase(editing)} style={s.rows}>
      {widths.slice(0, PLAN_ROW.count).map((width) => (
        <SkeletonBlock key={width} width={width} height={PLAN_ROW.minHeight} radius={RADII.lg.radius} />
      ))}
    </Skeleton>
  );
}

/** The row being edited: the name, or a plan row by its position. */
type EditedRow = 'name' | number;

interface PlanRowViewProps {
  row: FlowPlanRow;
  /** The row holds the app's name: one line, at most as long as a name may be, never read as prose. */
  isName?: boolean;
  editing: boolean;
  /** M8: how long the row waits to rise as the plan lands (`staggerDelay`); null for a row the page
   *  opened on, which is simply there. Read once, as the row first draws. */
  rise: number | null;
  onStart: () => void;
  onSave: (text: string) => void;
  onCancel: () => void;
}

/** M8: a row landing while the page is up rises `RISE` pt on `smooth` as it fades in on `fade-in`,
 *  after its stagger delay; under Reduce Motion it fades in where it is, with every other row. */
function useRowRise(rise: number | null, reduceMotion: boolean) {
  const start = useRef({ rise, reduceMotion }).current;
  const shown = useSharedValue(start.rise === null ? 1 : 0);
  const below = useSharedValue(start.rise === null || start.reduceMotion ? 0 : RISE);
  useEffect(() => {
    if (start.rise === null) return;
    if (start.reduceMotion) {
      shown.value = withTiming(1, timing('fadeIn', true));
      return;
    }
    shown.value = withDelay(start.rise, withTiming(1, timing('fadeIn')));
    below.value = withDelay(start.rise, withSpring(0, SMOOTH));
  }, [start, shown, below]);
  return useAnimatedStyle(() => ({ opacity: shown.value, transform: [{ translateY: below.value }] }));
}

/** A plan row: the label over the model's words, a pencil trailing; a row the person rewrote shows
 *  their words as typed and "Edited". Tapped, it becomes a field with Save and Cancel in place. M25:
 *  the row's own frame grows into the text area as a `smooth` layout transition and shrinks back on
 *  Save or Cancel, from wherever it has reached; the words are there at once, and only Save and
 *  Cancel fade in. Under Reduce Motion it changes at once. */
function PlanRowView({ row, isName = false, editing, rise, onStart, onSave, onCancel }: Readonly<PlanRowViewProps>) {
  const t = useTokens();
  const s = styles(t);
  const riseStyle = useRowRise(rise, t.reduceMotion);
  return (
    <Animated.View style={[s.rowFrame, riseStyle]} layout={t.reduceMotion ? undefined : REFLOW}>
      {editing ? <RowEditor row={row} isName={isName} onSave={onSave} onCancel={onCancel} /> : <RowShown row={row} isName={isName} onStart={onStart} />}
    </Animated.View>
  );
}

/** A row being edited: its label, a field holding its words, and Save and Cancel. Either puts the
 *  keyboard away as the field goes: Android otherwise hands the focus, and the keyboard, to the
 *  page's next field. */
function RowEditor({ row, isName, onSave, onCancel }: Readonly<Pick<PlanRowViewProps, 'row' | 'isName' | 'onSave' | 'onCancel'>>) {
  const t = useTokens();
  const s = styles(t);
  const [draft, setDraft] = useState(row.text);
  const block = useRef<ViewInstance>(null);
  const field = { value: draft, onChangeText: setDraft, accessibilityLabel: row.label.length > 0 ? row.label : COPY.planRowFieldLabel, revealTarget: block, autoFocus: true };
  const savable = isName ? proposedNameFrom(draft) !== undefined : draft.trim().length > 0;
  return (
    <View ref={block} style={s.rowEditing}>
      {row.label.length > 0 ? (
        <Text type="footnote" header color="text-2">
          {row.label}
        </Text>
      ) : null}
      {isName ? <TextField {...field} maxLength={PROPOSED_NAME_MAX_CHARS} returnKeyType="done" /> : <TextArea {...field} />}
      <Animated.View style={s.rowActions} entering={t.reduceMotion ? undefined : FADES_IN}>
        <Button
          label={COPY.cancel}
          variant="plain"
          size="medium"
          onPress={() => {
            Keyboard.dismiss();
            onCancel();
          }}
        />
        <Button
          label={COPY.planRowSave}
          variant="ink"
          size="medium"
          disabled={!savable}
          onPress={() => {
            Keyboard.dismiss();
            onSave(draft);
          }}
        />
      </Animated.View>
    </View>
  );
}

/** A row at rest, which a tap opens for editing; the row that says what the app won't do is plain text. */
function RowShown({ row, isName, onStart }: Readonly<Pick<PlanRowViewProps, 'row' | 'isName' | 'onStart'>>) {
  const t = useTokens();
  const s = styles(t);
  const label = [row.label, row.text, row.edited ? COPY.planRowEdited : ''].filter((part) => part.length > 0).join(', ');
  const words = (
    <View style={s.grow}>
      {row.label.length > 0 ? (
        <Text type="footnote" header color="text-2">
          {row.label}
        </Text>
      ) : null}
      {row.edited || isName ? <Text>{row.text}</Text> : <WhimProse text={row.text} style={{ ...wrappingType(t, 'body'), color: t.colors.text }} />}
    </View>
  );
  if (row.leftOut) {
    return (
      <View style={s.row} accessible accessibilityLabel={label}>
        {words}
      </View>
    );
  }
  return (
    <Pressable
      onPress={onStart}
      pressRetentionOffset={PRESS_RETENTION}
      style={s.row}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={COPY.planRowEditHint}
    >
      {words}
      {row.edited ? (
        <Text type="footnote" color="text-2">
          {COPY.planRowEdited}
        </Text>
      ) : (
        <Icon name="pencil" size={iconBesideText(t, 16)} color={t.colors['text-2']} />
      )}
    </Pressable>
  );
}

interface PlanRowsProps {
  /** A new app's proposed name, shown as the first row. */
  name?: FlowName;
  rows: readonly FlowPlanRow[];
  /** The plan is on its way: skeleton rows stand in. */
  arriving: boolean;
  changing: boolean;
  editingRow: EditedRow | null;
  /** The section moves on `smooth` when its place changes: false while the questions above it land. */
  reflows: boolean;
  onEditing: (row: EditedRow | null) => void;
  onChangeName: (text: string) => void;
  onChangeRow: (index: number, text: string) => void;
}

/** "What I'll make" and its rows, or their skeletons. With neither (the plan did not arrive) no label
 *  is drawn: it would head an empty gap. M8: rows that land while the page is up rise in, staggered
 *  (`PlanRowViewProps.rise`); the section moves on `smooth` as the questions above it land or fold,
 *  and at once under Reduce Motion, where a row's edit is instant too. */
function PlanRows({ name, rows, arriving, changing, editingRow, reflows, onEditing, onChangeName, onChangeRow }: Readonly<PlanRowsProps>) {
  const t = useTokens();
  const s = styles(t);
  const [openedOnPlan] = useState(rows.length > 0);
  if (!arriving && rows.length === 0) return null;
  const shown: { id: EditedRow; row: FlowPlanRow; save: (text: string) => void }[] = [
    ...(name ? [{ id: 'name' as const, row: { label: COPY.planNameLabel, ...name }, save: onChangeName }] : []),
    ...rows.map((row, index) => ({ id: index, row, save: (text: string) => onChangeRow(index, text) })),
  ];
  return (
    <Animated.View style={s.planSection} layout={reflows && !t.reduceMotion ? REFLOW : undefined}>
      <Text type="footnote" header color="text-2">
        {planMakeHeader(changing)}
      </Text>
      {arriving ? <RowsSkeleton editing={changing} /> : null}
      <View style={s.rows}>
        {shown.map(({ id, row, save }, place) => (
          <PlanRowView
            key={`${id}:${row.label}`}
            row={row}
            isName={id === 'name'}
            editing={editingRow === id}
            rise={openedOnPlan ? null : staggerDelay(place, t.reduceMotion)}
            onStart={() => onEditing(id)}
            onSave={(text) => {
              save(text);
              onEditing(null);
            }}
            onCancel={() => onEditing(null)}
          />
        ))}
      </View>
    </Animated.View>
  );
}

/** M9: the making ember sets out from Make it at 48, or the button's height where that is less, so
 *  it is drawn within the button. */
export const MAKE_IT_EMBER = Math.min(48, buttonMetrics('large').height);

const CENTRED = { alignItems: 'center', justifyContent: 'center' } as const;

/** Make it, with the place over its centre that the making ember sets out from. The ember shows there
 *  only on a frame it has set out on and the travel layer cannot draw it yet, as a run that has not
 *  started burns (the Making page's first look), so it is seen from the first frame of its travel. */
function MakeItPlace({ children }: Readonly<{ children: React.ReactNode }>) {
  const { ref, departing } = useTravelSource('make-it');
  return (
    <View>
      {children}
      <View style={[StyleSheet.absoluteFill, CENTRED]} pointerEvents="none">
        <View ref={ref} collapsable={false} style={{ width: MAKE_IT_EMBER, height: MAKE_IT_EMBER }}>
          <Animated.View style={[departing, { transform: [{ scale: MAKE_IT_EMBER / 48 }] }]}>
            <Ember size={48} state="working" activity={0} />
          </Animated.View>
        </View>
      </View>
    </View>
  );
}

export function PlanPage({ screen, editing, onBack, onAnswer, onChangeName, onChangeRow, onMake, onTryAgain, onMakeInstead }: Readonly<PlanPageProps>) {
  const t = useTokens();
  const s = styles(t);
  const changing = editing !== undefined;
  const gated = useRetryGate(screen.notice?.retryAt);
  const [editingRow, setEditingRow] = useState<EditedRow | null>(null);
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const [openedOnQuestions] = useState(screen.questions.length > 0);
  // M8: questions landing fade in where they are, so the plan section they push down jumps with
  // them: a section gliding down would cross them. Only once they have faded in does it move on
  // `smooth`, as one above it folds or reopens — not from the next render, which the phone may draw
  // in the same frame as the jump. Before they land it has no transition to drop: Reanimated takes a
  // dropped one up after the frame it was dropped in.
  const questionCount = screen.questions.length;
  const [placedFor, setPlacedFor] = useState(questionCount);
  useEffect(() => {
    if (placedFor === questionCount) return;
    const placed = setTimeout(() => setPlacedFor(questionCount), FADE_IN.duration);
    return () => clearTimeout(placed);
  }, [placedFor, questionCount]);
  const extents = useRef<Record<string, BlockExtent>>({});
  const handleBack = () => {
    if (planBackAction(editingRow !== null) === 'cancel-edit') setEditingRow(null);
    else onBack();
  };
  useSheetBack(handleBack, { control: true });
  const onScrollOffset = useCallback(
    (offset: number) => setFolded((current) => foldedAt(current, offset, extents.current, screen.answers)),
    [screen.answers],
  );
  const reopen = (id: string) => setFolded((current) => new Set([...current].filter((other) => other !== id)));
  const recordExtent = (id: string, extent: BlockExtent) => {
    extents.current[id] = extent;
  };
  const quoted = <Text type="title2" italic>{quotedWords(screen.text)}</Text>;

  if (screen.limit) {
    return (
      <KeyboardShell
        host="sheet"
        contentContainerStyle={s.content}
        footer={
          <View style={s.footer}>
            <Button label={COPY.planMakeInstead} variant="ember" onPress={onMakeInstead} />
            <Button label={COPY.planChangeIdea} variant="plain" onPress={onBack} />
          </View>
        }
      >
        {editing ? <ChangingLine app={editing} copy={onCopy(screen)} /> : null}
        <Text type="title1">{COPY.planLimitHeadline}</Text>
        {quoted}
        <Text>{screen.limit.reason}</Text>
        <View style={s.card}>
          <Text type="footnote" header color="text-2">
            {COPY.planLimitCardLead}
          </Text>
          <Text>{screen.limit.alternative}</Text>
        </View>
      </KeyboardShell>
    );
  }

  const showChoices = screen.asking || screen.questions.length > 0;
  const planArriving = screen.loading && !screen.problem;
  return (
    <KeyboardShell
      host="sheet"
      contentContainerStyle={s.content}
      onScrollOffset={onScrollOffset}
      keepsVisibleContent
      footer={
        <View style={s.footer}>
          {screen.problem ? <ProblemNotice problem={screen.problem} /> : null}
          {screen.notice ? <FlowNoticeBlock notice={screen.notice} /> : null}
          {screen.problem ? (
            <Button label={COPY.planTryAgain} variant="ember" haptic="handoff" onPress={onTryAgain} />
          ) : (
            <MakeItPlace>
              <Button
                label={changing ? COPY.planBuildEdit : COPY.planBuild}
                variant="ember"
                haptic="handoff"
                busy={screen.loading ? COPY.planBusy : undefined}
                disabled={gated || editingRow !== null}
                onPress={onMake}
              />
            </MakeItPlace>
          )}
        </View>
      }
    >
      {editing ? <ChangingLine app={editing} copy={onCopy(screen)} /> : null}
      <Text type="title1">{planHeadline(changing)}</Text>
      {quoted}
      {showChoices ? (
        <Text type="footnote" header color="text-2">
          {COPY.planChoicesHeader}
        </Text>
      ) : null}
      {screen.asking ? <QuestionsSkeleton /> : null}
      {screen.questions.map((question) => (
        <QuestionRow
          key={question.id}
          question={question}
          answer={screen.answers[question.id] ?? { choices: [], other: '', decide: true }}
          folded={folded.has(question.id) && isAnswered(screen.answers[question.id])}
          fadesIn={!openedOnQuestions}
          onAnswer={(change) => onAnswer(question.id, change)}
          onReopen={() => reopen(question.id)}
          onExtent={(extent) => recordExtent(question.id, extent)}
        />
      ))}
      <PlanRows
        name={screen.name}
        rows={screen.rows}
        arriving={planArriving}
        changing={changing}
        editingRow={editingRow}
        reflows={questionCount > 0 && placedFor === questionCount}
        onEditing={setEditingRow}
        onChangeName={onChangeName}
        onChangeRow={onChangeRow}
      />
    </KeyboardShell>
  );
}
