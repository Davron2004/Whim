/**
 * copy — every user-facing string on the LAUNCHER surface, in one place (launcher-shell / #5).
 *
 * The spec requires the launcher surface to speak PRODUCT VERBS only: no git terminology, no
 * mechanism names (realm, lineage, snapshot ids in hash form), no internal identifiers.
 * Centralizing the copy here makes that checkable — `product-verbs.suite.ts` asserts this table
 * carries no forbidden vocabulary (the "product-verbs guard"). Every concept has one name, the
 * glossary of `system.md` §8 ("Make a copy", never fork; "Use this version", never restore), and
 * `COPY_KINDS` below says which keys are controls, which speak as the person, and which are prose,
 * where the maker may say "I". `checks/test/repo/design-system.suite.ts` lints both.
 *
 * v2 (shell-redesign-v2 / group B): the whole redesigned shell's copy is seeded here in one pass,
 * verbatim from `the v2 handoff README (removed by decision #75; in git history)` and the prototypes, so the screen chains READ strings
 * rather than writing them. Every string is voice-checked: sentence case, no exclamation marks,
 * outcome not mechanism, and unambiguous when rendered flat (Whim Syntax discipline rule 5 —
 * `whim-prose.suite.ts` asserts it).
 *
 * Whim Syntax rule 7: these are what the product is OFFERING, not what it is TELLING you, so the
 * renderer never marks them (`render.ts#isOffering`). Agent prose — summaries, the user's own
 * prompts — is not in this table and never should be.
 *
 * (The DevProbeScreen — a __DEV__-only surface — deliberately shows mechanism diagnostics; it is
 * NOT the launcher surface and is out of this table's scope.)
 */
import type { WideningId } from '@whim/contract';
import type { LegalLanguage } from './legal-language';

export const COPY = {
  // ── home: Your apps (design-system-v1 15.x; system.md §3.2, §9) ─────────────
  homeTitle: 'Your apps',
  homeComposerPlaceholder: 'Make an app…',
  /** The composer bar when a description is in progress: the words, so the person sees their draft. */
  homeComposerDraftLabel: 'Make an app, draft in progress',
  homeComposerHint: 'Opens the describe sheet',
  homeSearchLabel: 'Search your apps',
  homeSearchEmpty: 'No app has that name.',
  homeLoadingLabel: 'Loading your apps',
  homeOfflineNotice: 'Offline. Your apps still work; making new ones needs a connection.',
  homeEmptyTitle: 'Make your first app',
  homeEmptyLine: 'A timer, a tracker, a dice roller. Say it in plain words.',
  /** The three idea chips on an empty Home; each opens the describe sheet with its words. */
  homeIdeaTimer: 'A timer for my pour-over',
  homeIdeaTracker: 'A plant watering tracker',
  homeIdeaDice: 'A dice roller for game night',
  exampleBadge: 'Example',
  settingsTitle: 'Settings',
  actionOpen: 'Open',
  actionChangeIt: 'Change it',
  actionMakeCopy: 'Make a copy',
  actionCustomize: 'Customize tile',
  actionShareLink: 'Share link',
  actionDelete: 'Delete',
  actionDetails: 'Details',
  actionStop: 'Stop',
  actionStopChange: 'Stop the change',
  actionWhatHappened: 'What happened',
  actionTryAgain: 'Try again',
  actionDiscard: 'Discard',
  actionDiscardChange: 'Discard the change',
  actionDiscardAll: 'Discard all',
  actionUpdateWhim: 'Update Whim',
  cancel: 'Cancel',
  // ── tile states (system.md §3.2) ────────────────────────────────────────────
  tileMaking: 'Making…',
  /** A making or changing tile whose stream sent no progress event for 40 s: the words the Making
   *  page's stall line starts with. */
  tileStuck: 'No progress',
  tileQueued: 'Waiting…',
  tileFailed: 'Didn’t work',
  tileStopped: 'Stopped',
  tileNeedsUpdate: 'Needs update',
  tileChanging: 'Changing…',
  tileChangeFailed: 'Change didn’t work',
  tileCopy: 'Copy',
  /** A ready app that reads and writes the same saved data as another: one an older Whim made by
   *  changing an earlier version, and the app it came from. History and Ready name the other. */
  tileSharesData: 'Shares data',
  /** An app delivered without a name, from a description with no words to make one from. */
  appUnnamed: 'Your app',
  tileHintOpens: 'Opens the app',
  tileHintProgress: 'Shows progress',
  tileHintFailure: 'Shows what happened',
  tileHintUpdate: 'Shows the update',
  tileHintOlder: 'Shows the list',
  /** The screen-reader name of the long-press action a tile offers. */
  tileMenuAction: 'Show actions',
  /** The list the "2 didn't work" tile opens. */
  olderTitle: 'Attempts that didn’t work',
  // ── delete, discard, copy (Undo toasts; the copy question) ──────────────────
  toastUndo: 'Undo',
  discardedToast: 'Discarded',
  /** An Undo that found nothing to restore: said in the system's voice, never silence. */
  undoTooLateToast: 'Too late to undo.',
  /** A Delete or Discard storage would not write down: nothing was hidden and nothing will go. */
  removeFailed: 'Couldn’t remove this right now.',
  copyMadeToast: 'Copy made',
  copyFailedToast: 'Couldn’t make the copy. Your app is unchanged.',
  copyQuestionTitle: 'Copy the data, or start fresh?',
  copyQuestionData: 'Copy the data',
  copyQuestionFresh: 'Start fresh',
  copyQuestionFreshSubtitle: 'The copy starts empty.',
  /** History's copy question, asked from a version that would hide some of the current version's
   *  saved data: the hidden-data line in a copy's terms (a copy never "returns", so nothing "comes
   *  back" to it). */
  copyQuestionHiddenData: 'If you copy the data, this version won’t show some of it. It isn’t deleted.',
  /** A "Copy the data" that failed, by `DataCopyError` kind, each offering "Start fresh"
   *  (app-data-copy "A failed copy creates nothing and says so"). */
  copyNoRoomToast: 'There wasn’t room to copy the data. Your app is unchanged.',
  copyUnreadableToast: 'Couldn’t read the saved data to copy. Your app is unchanged.',
  copyDataFailedToast: 'Couldn’t copy the data. Your app is unchanged.',
  customizeTitle: 'Customize tile',
  customizeTintHeader: 'Colour',
  customizeGlyphHeader: 'Glyph',
  customizeSearchLabel: 'Search glyphs',
  customizeSearchEmpty: 'No glyph has that name.',
  customizeReset: 'Use the original tile',
  /** What an `interrupted` pending-build record's failure page says (system.md §8 "Stopped when
   *  Whim closed"): it carries no failure payload, because nothing failed — the process that owned
   *  the stream went away. Stated plainly rather than borrowed from a generic stream-error string,
   *  which would claim a failure that never happened. */
  interruptedBuildReason: 'Making stopped when Whim closed.',
  backLabel: 'Back',
  /** The shell's surfaces (design-system-v1 11.1–11.3): a sheet's close control, a toast's
   *  dismiss action for screen readers, a text field's clear button. */
  sheetClose: 'Close',
  toastDismiss: 'Dismiss',
  fieldClear: 'Clear text',

  // ── the making sheet: Describe and Plan (design-system-v1 16.x; system.md §8, §9) ──────────
  flowContinue: 'Continue',
  composeHeadline: 'What should it do?',
  /** Change mode's headline: "Changing <app name>" sits over it (`editingEyebrow`). */
  composeHeadlineEdit: 'What should change?',
  composeHelper: 'Plain words are enough. I’ll ask if anything’s unclear.',
  /** Change mode's field placeholder — `homeComposerPlaceholder` stays the new-app one (it is
   *  shared with the home screen's own composer). */
  composePlaceholderEdit: 'Add, change, or remove something…',
  /** A change asked for while the app is on an older version (system.md §9 Older version): where it
   *  should go, asked before anything is sent. */
  olderVersionTitle: 'You’re on an older version',
  olderVersionNewest: 'Change the newest version',
  olderVersionCopy: 'Change a copy of this one',
  olderVersionFailed: 'Couldn’t go to the newest version. Try again.',
  planHeadline: 'Here’s the plan',
  /** Change mode's plan headline — the SAME approval gate, over a change instead of a new app. */
  planHeadlineEdit: 'Here’s the change',
  planChoicesHeader: 'A few choices',
  planMakeHeader: 'What I’ll make',
  planMakeHeaderEdit: 'What I’ll change',
  /** Under a question that takes several picks. */
  clarifyPickMany: 'Pick any that fit.',
  /** The option every question ends with, selected until the person picks something else. */
  clarifyDecide: 'Decide for me',
  /** The typed "Other" answer's placeholder, on a question that allows one. */
  clarifyOtherPlaceholder: 'Or type your own answer',
  /** A question answered and scrolled out of view, read as one line: a hint for screen readers. */
  planQuestionReopenHint: 'Change your answer',
  planBuild: 'Make it',
  /** Change mode's primary action. */
  planBuildEdit: 'Make the change',
  /** The primary action's busy words while the plan is still being written. */
  planBusy: 'Writing the plan…',
  /** The plan row holding a new app's proposed name. */
  planNameLabel: 'Name',
  planRowSave: 'Save',
  planRowEdited: 'Edited',
  planRowEditHint: 'Edit this part of the plan',
  planRowFieldLabel: 'Edit this part of the plan',
  planTryAgain: 'Try again',
  /** Can't make as asked: the headline, the card that offers the nearest thing, and its two actions. */
  planLimitHeadline: 'I can’t make this as asked',
  planLimitCardLead: 'I could make this instead…',
  planMakeInstead: 'Make that instead',
  planChangeIdea: 'Change my idea',
  /** What the question and plan skeletons are, for screen readers, and the busy words under them. */
  workingClarify: 'Thinking about what to ask',
  workingPlan: 'Writing the plan',
  workingPlanEdit: 'Writing up the change',

  // ── the making sheet: Making, Ready, Failure (design-system-v1 17.x; system.md §8, §9) ──────
  buildStepReading: 'Reading your plan',
  buildStepWriting: 'Writing the app',
  buildStepChecking: 'Checking it runs safely',
  buildStepInstalling: 'Putting it on your home screen',
  /** A step's state as a screen reader hears it after the step's name. */
  makingStepDone: 'done',
  makingStepCurrent: 'in progress',
  makingStepWaiting: 'not started',
  /** The Making page's time lines (system.md §8), chosen by elapsed time against `MAKING_TIMES`. */
  makingTimeUsual: 'Usually 1–2 min. You can leave; it keeps going.',
  makingTimeLonger: 'Taking longer than most. Still going.',
  makingTimeSlow: 'This one’s slow. I’ll keep at it; you can leave.',
  /** First in line; further back, `makingQueueLine` counts the runs ahead. */
  makingQueuedNext: 'Waiting for a free spot. You’re next.',
  readyOnHome: 'It’s on your home screen.',
  /** The Ready page after a change: the app was already on the home screen; Open it shows the change. */
  readyChanged: 'It opens with your change.',
  readyOpen: 'Open it',
  readyDone: 'Done',
  failureTitle: 'Couldn’t make this',
  failureChangeDescription: 'Change the description',
  failureTryAgainAsIs: 'Try again as it is',
  /** The person stopped the run (Stop on the Making page or the tile's menu). */
  failureStopped: 'You stopped making this.',
  /** A run only a newer Whim can finish (system.md §8). */
  failureNeedsUpdate: 'Finishing this needs the latest Whim.',
  /** The stream dropped before its end (#151): never a suggestion to reword. */
  failureConnection: 'I lost the connection to the server partway through.',
  failureOfflineNotice: 'Offline. Try again turns on when you’re back online.',
  /** A change asked for on a copy of an app that was deleted before the copy could be made. */
  failureCopyOfDeleted: 'The app this was to be a copy of was deleted.',
  failureOtherAppsUntouched: 'Your other apps are untouched',
  failureCurrentVersionWorks: 'Your current version still works',
  /** A plan request no server answered (system.md §8: a connection problem before anything was
   *  made is not a failure, the page stays with Try again). */
  planOffline: 'I couldn’t reach the server. Check your connection, then try again.',
  // ── the run timeline (generation-observability, design D7) ──────────────────
  /** The timeline's heading: the failure page's collapsed row. */
  timelineTitle: 'What happened',
  /** No journal survived for this attempt — the section says so rather than inventing a run. */
  timelineEmpty: 'Nothing was recorded for this attempt.',
  /** A stage the attempt is still in, on the live build's timeline — no duration is invented for it. */
  timelineStillGoing: 'still going',
  /** A stage an attempt that has ended was still in when its journal stops (the app closed mid-build,
   *  say): it didn't finish, and no duration is invented for it either. */
  timelineDidNotFinish: 'didn’t finish',
  // One plain-words label per generation stage. `check`, `run` and `repair` share ONE named build
  // step on the progress screen, but the timeline is a list of what happened in order, so each
  // stage the device actually saw gets its own line.
  timelineStagePlan: 'Read the plan',
  timelineStageGenerate: 'Wrote the app',
  timelineStageCheck: 'Checked it',
  timelineStageRun: 'Tried it out',
  timelineStageRepair: 'Fixed what didn’t work',

  // ── history (4a) ────────────────────────────────────────────────────────────
  actionHistory: 'History',
  /** The History screen's title (system.md §9); the app's name and version count sit under it. */
  historyTitle: 'History',
  /** The badge on the version the app runs now. */
  historyCurrent: 'Current',
  historyTouchedEyebrow: 'What it touched',
  /** An older (or, after going back, a newer) version's two actions; the current one offers
   *  `actionChangeIt`. Both act at once: Undo, not a question (system.md §7.1 Timeline row). */
  historyUseVersion: 'Use this version',
  historyMakeCopyHere: 'Make a copy from here',
  historyUseVersionFailed: 'Couldn’t switch to that version.',
  historyKindAdded: 'Added',
  historyKindChanged: 'Changed',
  historyKindRemoved: 'Removed',
  historyKindLook: 'Look',
  historyKindFixed: 'Fixed',
  historyKindStart: 'Start',
  historyInstallLabel: 'Where this app began',
  /** An opened version's hidden-data line, read before either action: using it would hide fields the
   *  current version has. It speaks of using the version only: a fresh copy has no data to hide, and
   *  data a copy carries never "comes back" to it. */
  historyHiddenData: 'If you use this version, some saved data won’t show. It isn’t deleted and comes back when you return.',
  /** The three history wait states (`version-history`, flow-wait-hygiene): the first-load
   *  skeleton's screen-reader name, the two row actions' in-flight words, and the name of the
   *  muted placeholder standing in for the hidden-data line while it is computed. */
  historyLoadingLabel: 'Looking up this app’s history',
  historyUseVersionBusy: 'Switching…',
  historyMakeCopyBusy: 'Making the copy…',
  historyReassurancePending: 'Checking what this changes',

  // ── inside a running app: the orb ───────────────────────────────────────────
  // The orb itself (system.md §6, §7.1): "Whim menu", then its state after a comma, and the one
  // custom action a screen reader offers on it.
  orbMenuOpenLabel: 'Whim menu',
  orbStateChanging: 'making a change',
  orbStateReady: 'new version ready',
  orbStateFinished: 'an app finished',
  orbStateFailed: 'change failed',
  orbMoveCorner: 'Move to the other corner',

  // ── the Whim sheet, what the orb opens (system.md §9 Whim sheet) ─────────────
  /** The row on top while a newer version than the running one waits. */
  whimSheetNewVersion: 'New version ready',
  /** Opens the running app again on its current version, in a fresh realm: the Whim sheet's row and
   *  the toast when a change lands. */
  actionReload: 'Reload',
  /** A change made while its app ran failed (system.md §9 Changing in use); its action opens the
   *  change's Failure page. The landed change's toast is `changedTitle`. */
  changeFailedToast: 'The change didn’t work',
  toastSeeWhy: 'See why',
  /** The send field's placeholder and screen-reader name, and its arrow button. */
  whimSheetAsk: 'What should change?',
  whimSheetSend: 'Send',
  /** In the send area's place while a change asked for on a copy of the running app is made. */
  whimSheetMakingCopy: 'Making your copy…',
  whimSheetBackToApps: 'Back to your apps',

  // ── the report screen (content-reporting; design D13/D14) ───────────────────
  /** The Report screen's header title on the native stack, from History and Settings. */
  reportScreenTitle: 'Report a problem',
  /** The history header's entry point — reports the version the user is currently on. */
  historyReportAction: 'Report',
  reportReasonEyebrow: 'What went wrong?',
  reportReasonBroken: 'Doesn’t work',
  reportReasonWrongResult: 'Wrong result',
  reportReasonHardToUse: 'Hard to use',
  reportReasonHarmful: 'Unsafe',
  reportReasonOffensive: 'Offensive',
  reportReasonOther: 'Something else',
  reportNotePlaceholder: 'Add a note (optional)',
  reportPreviewTitle: 'What gets sent',
  reportFieldReason: 'Reason',
  reportFieldNote: 'Note',
  reportFieldAppName: 'App',
  reportFieldPrompt: 'What you asked for',
  reportFieldSource: 'The code',
  reportIncludePrompt: 'Include what I asked for',
  reportNoCodeDisclosure: 'This version has no saved code to include.',
  /** The recipient line while reports go to Whim's own server; `reportRecipientLine` words it for
   *  a server the user chose (beta-1 D20). */
  reportDeviceIdLine: 'This phone’s Whim ID goes with your report. The report goes to AnyCognition, the company that makes Whim.',
  reportSend: 'Send report',
  reportSendBusy: 'Sending…',
  reportShowMore: 'Show more',
  reportShowLess: 'Show less',
  reportThanksDone: 'Done',
  reportDraftLoadFailed: 'Couldn’t open the report. Close it and try again.',
  reportDraftClose: 'Close',
  reportSendFailedGeneric: 'Couldn’t send the report. Check your connection and try again.',
  reportTooLarge: 'This report is too large to send. You can try leaving out what you asked for.',

  // ── mini-app boot state (`app-launcher` "The mini-app container shows a boot state before
  //    first paint") ──────────────────────────────────────────────────────────
  /** Shown under the app's own name while its realm loads, so the wait before first paint reads
   *  as Whim opening the app rather than as a blank screen. */
  appBootLabel: 'Opening…',
  /** The boot overlay's accessibility label — the screen reader gets the same fact the sighted
   *  user gets from the breathing mark. */
  appBootA11yLabel: 'Opening this app',

  // ── failure surfaces ────────────────────────────────────────────────────────
  launchFailedTitle: 'Couldn’t open this app',
  launchFailedBody:
    'Something about this app doesn’t match what’s already saved here, so it can’t open right now.',
  launchFailedBack: 'Back to your apps',
  /** The alert's message when reading an app back to open it never finished. */
  appOpenTimedOut: 'It took too long to open. Try again.',
  // The crash screen (`app-launcher` "A crashed app keeps the orb and offers a way forward"; system.md
  // §9 App crashed): its title is `appCrashedTitle`, its Reload `actionReload`, its last action
  // `launchFailedBack`.
  appCrashedBody: 'It stopped and can’t carry on right now. Your saved data is safe.',
  /** The body while the crashed launch is behind its app's current version: Reload opens that one. */
  appCrashedBehindBody: 'It stopped, and a newer version is ready. Reload to open it. Your saved data is safe.',
  appCrashedAskFix: 'Ask Whim to fix it',
  /** The request "Ask Whim to fix it" puts in the Whim sheet's field, the error attached under it. */
  appCrashedFixRequest: 'Fix the error that stops this app.',
  // What a delivered bundle that defines no app reads as (bundle-validity guard): the generation
  // came back with nothing usable, so it is refused at delivery rather than stored and only
  // discovered broken the next time the app is opened.
  failureEmptyBuild: 'The app came back empty. Try again.',
  failureHintsTitle: 'What to try',
  // The recoverable error screen the launcher's screen boundary renders (obs-v1) — plain
  // English, never the thrown error itself.
  screenErrorTitle: 'This screen stopped working',
  screenErrorBody: 'Nothing you made was lost. Try again, and it should come back.',
  screenErrorRetry: 'Try again',
  // Shown only when the failed screen is not Home (design D7; spec launcher-screen-exits "A screen
  // without a declared exit fails the fast gate") — a screen that throws on every render would
  // otherwise be a dead end with only `Try again` to press.
  screenErrorBack: 'Back to your apps',

  // ── AI-data consent (ai-data-consent, consent version 2; legal-surface-v2) ───
  // The consent screen's disclosure, shared verbatim between ask and review mode (design D5) —
  // only the bottom actions below differ by mode. Screen order is `ConsentScreen.tsx`'s; which key
  // carries each manifest category and recipient role is `CONSENT_SCREEN_COVERAGE` below.
  consentTitle: 'Before Whim makes apps for you',
  consentLead:
    'To make or change an app, Whim sends what you ask for to our server. AI companies that work for us write the code.',
  consentSentTitle: 'What gets sent',
  consentSentRequest: 'What you ask for: your description, your answers and the plan you approve',
  consentSentEdit: 'When you change an app: its name, code and description, and the layout of its data, never the data itself',
  consentSentDevice: 'An ID Whim makes for this phone, used for daily limits and usage totals.',
  consentSentErrors: 'Error details and automatic app safety checks. Technical only, never what you typed or saved.',
  consentWhyTitle: 'Why',
  consentWhy: 'To make your apps and run Whim: daily limits, stopping abuse, keeping costs in check, and finding and fixing problems.',
  consentWhoTitle: 'Who gets it',
  // "Who gets it" is one paragraph on screen, kept as one key per screen-named recipient role so
  // the coverage check can tell a dropped role from a reworded one.
  consentWho:
    'AnyCognition, the company that makes Whim, and companies that do work for us, like cloud hosting and AI providers. Some of them are outside Canada. They can’t train AI on it or use it for their own products, though some may keep it for a short time for security and legal reasons.',
  consentWhoPlatform: 'Apple or Google may also check that requests come from the real Whim app.',
  consentWhoAuthorities: 'We give information to authorities when the law requires it.',
  consentStaysTitle: 'What you save in your apps',
  // Says what Whim does with saved data, not where it can go: "It stays on your phone" may return
  // once platform-release-readiness 13.6/13.7 (the network-deny device runs, legal-surface-v2 task
  // 11.8) pass. Wording only: the consent version doesn't move.
  consentStays:
    'Nobody at Whim can read it. Whim doesn’t send it anywhere, and anything Whim ever syncs or backs up for you is encrypted on your phone with a key Whim never has.',
  consentNeverTitle: 'What we never do',
  consentNever: 'Show ads, sell your data or share it for advertising, or track you across other apps and websites.',
  consentAskFirst:
    'If we ever want to collect a new kind of information, use it for a new purpose, keep it longer, or give it to a new kind of company, we’ll ask you first.',
  consentFootnote: 'You can turn AI features and error details off in Settings. Apps you already have keep working either way.',
  // Shown above the title only when the stored grant is outdated, followed by that grant version's
  // `CONSENT_WHATS_NEW` line (spec "Consent grants are versioned").
  consentOutdatedLine: 'This has changed since you last agreed.',
  consentAgree: 'Agree to send descriptions',
  consentDecline: 'Not now',
  // The first-run sheet's three summary rows, its expandable "Full details" (the disclosure above),
  // its Language row and its terms checkbox. Prefixed `firstRun`, not `consent`: the privacy page
  // quotes every `consent` key word for word, and these are a short form of what it already quotes.
  // The first row is one sentence per manifest category, per screen-named recipient role and for
  // the purpose, joined in the order of `FIRST_RUN_SENT_KEYS`; `FIRST_RUN_COVERAGE` says which key
  // names what. The lead says what the spec has it say (what you ask for goes to our server, AI
  // companies write the code); the row's AI sentence says which things they receive, so no sentence
  // is on the sheet twice.
  firstRunLead: 'To make or change an app, Whim sends what you ask for to our server, and AI companies that work for us write the code.',
  firstRunSentTitle: 'What’s sent, and who gets it',
  firstRunSentRequest: 'What you ask for, your answers and the plan you approve.',
  firstRunSentDevice: 'An ID Whim makes for this phone.',
  firstRunSentErrors: 'Error details and app safety checks.',
  firstRunWhoAnycognition: 'They go to AnyCognition, which makes Whim.',
  firstRunWhoHosting: 'Companies that host Whim for us handle them too.',
  firstRunWhoAi: 'The AI companies get what you ask for, your answers and the plan.',
  firstRunWhoPlatform: 'Apple or Google may check that the request is from the real Whim app.',
  firstRunWhoAuthorities: 'Authorities get information when the law requires it.',
  firstRunWhy: 'All of it is used to make your apps and run Whim.',
  firstRunStaysTitle: 'What stays on your phone',
  firstRunStays: 'What you save in your apps. Nobody at Whim can read it, and Whim doesn’t send it anywhere.',
  firstRunNeverTitle: 'What we never do',
  firstRunNever: 'Show ads, sell your data, or track you across other apps and websites.',
  firstRunDetails: 'Full details',
  firstRunLanguage: 'Language',
  // The sheet's action when only the terms are due and the grant stands: it continues, and agrees to
  // nothing new.
  firstRunContinue: 'Continue',
  firstRunTermsCheck: 'I accept the Terms of use',
  // ── refusals about this phone itself (request-envelope; design D5/D7) ──────
  // What the phone says for these two refusals in place of the server's hint
  // (`service-refusal.ts#REFUSAL_RULES`). The permission line also heads the consent screen a
  // `consent_required` refusal opens, so the user knows why it is back. It is screen chrome, not
  // disclosure, so its key stays off the `consent` prefix the privacy page must quote verbatim
  // (`server/test/web-site.suite.ts`).
  updateRequiredLine: 'Update Whim to keep making and changing apps.',
  permissionRequiredLine: 'Whim needs your permission again before it can send this.',
  // The update screen (app-update-gate; design D5): what an `update_required` refusal or a build
  // below the launch-time minimum opens. It blocks the AI features only, so it says the apps stay.
  updateTitle: 'Whim needs an update',
  updateBody: 'Making and changing apps needs the latest version of Whim. The apps you already have keep working.',
  updateAction: 'Update Whim',
  updateNotNow: 'Not now',
  // Opening an app on an Android phone whose WebView is below the floor (`webview-floor.ts`).
  webViewTooOldTitle: 'Apps can’t open on this phone yet',
  webViewTooOldAction: 'Open Google Play',
  webViewTooOldBack: 'Back to your apps',
  // Review mode's action set (spec "Settings shows consent and can review or turn it off"): the
  // large button is always the safe one — keeping AI features on, or turning them on from off.
  consentReviewKeepOn: 'Keep AI features on',
  consentReviewTurnOff: 'Turn off AI features',
  consentReviewTurnOn: 'Turn on AI features',
  // Shared by every privacy policy link (the consent screen, the report sheet, the Settings About
  // row) — one key, so they can never read differently.
  privacyPolicyLabel: 'Privacy policy',
  supportLabel: 'Support',
  // The Settings About row that opens the terms of use (terms-acceptance "The terms are reachable
  // from Settings").
  termsOfUseLabel: 'Terms of use',

  // ── terms (terms-acceptance; legal-surface-v2 design D5) ────────────────────
  // The first-run sheet's checkbox row carries the acceptance (`firstRunTermsCheck`); these two are
  // its link out and the updated-terms line a guardian is asked to acknowledge.
  termsUpdatedLine: 'We’ve updated the terms of use.',
  termsLabel: 'Read the terms of use',
  // ── store age check (store-age-signals; legal-surface-v2 design D11) ─────────
  // Shown in place of the terms step when the store says the user is a minor without a parent's
  // approval (`ageBlocked*`) or under 13 (`ageUnder13*`). The AI features stay off; the apps on
  // the phone keep working. The check itself shows nothing: this screen is only for the answer that
  // stops the flow.
  ageBlockedTitle: 'A parent needs to approve Whim',
  ageBlockedBody:
    'Whim’s AI features need a parent’s approval on this account. A parent can approve Whim through the App Store or Google Play, then you can try again. The apps you already have keep working.',
  ageUnder13Title: 'Whim’s AI features are for people 13 and over',
  ageUnder13Body:
    'The App Store or Google Play says this account belongs to someone under 13, so Whim can’t make new apps for you. The apps you already have keep working.',
  ageBack: 'Back',
  // The one-tap switch the terms step and the consent screen show (legal-text-localization): it
  // names the OTHER language, in that language, so English's own entry is the French label.
  legalLanguageSwitch: 'Continuer en français',

  // ── settings ────────────────────────────────────────────────────────────────
  settingsAISectionTitle: 'AI features',
  settingsAISubtitle: 'Review what’s sent',
  settingsLanguageTitle: 'Language',
  settingsLanguageSubtitle: 'For the privacy policy, terms and consent',
  settingsAboutSectionTitle: 'About',
  settingsVersionTitle: 'Version',
  /** About's entry into the Report screen, for a problem with no particular app. */
  settingsReportProblem: 'Report a problem',
  settingsAdvancedSectionTitle: 'Advanced',
  // Advanced (legal-surface-v2 design D10; spec privacy-settings).
  settingsErrorDetailsTitle: 'Send error details',
  settingsErrorDetailsHint: 'Whim sends error details and app safety check results so we can fix problems. Never what you typed or saved.',
  // This phone: the ID sent as `x-whim-device`, and the confirm sheet before replacing it.
  settingsThisPhoneSection: 'This phone',
  settingsDeviceIdTitle: 'Phone ID',
  settingsDeviceIdCopy: 'Copy phone ID',
  settingsDeviceIdCopied: 'Phone ID copied',
  settingsDeviceIdHint: 'The ID Whim made for this phone. Include it if you ask us about your data.',
  settingsDeviceIdReset: 'Make a new ID',
  settingsDeviceIdResetTitle: 'Make a new ID?',
  settingsDeviceIdKeep: 'Keep this ID',
  settingsDeviceIdResetConfirm:
    'Whim will use a new ID from now on. Records tied to the old one are kept for up to 12 months, then deleted. Write to us if you want them deleted sooner.',
  // Shown in place of the save-time probe result while AI features are off (server-connectivity
  // "Without a current consent grant the system SHALL NOT probe").
  settingsProbeNeutral: 'Checked once AI features are on',
  settingsServerSection: 'Server',
  settingsServerWhim: 'Whim’s server',
  settingsServerOwn: 'Your own server',
  /** The safe choice of the confirm sheet before "Your own server" is first used. */
  ownServerKeep: 'Keep Whim’s server',
  serverAddressSectionTitle: 'Server address',
  serverAddressHint: 'Where Whim sends what you describe to make apps.',
  // Your own server (beta-1 design D20): the Advanced action, its confirm step, and the caption
  // under an active override. Legal keys, so each has a French twin; the refusal note is not.
  ownServerAction: 'Use your own server',
  ownServerConfirmBody:
    'That server gets everything Whim sends: your prompts and answers, the apps you change, reports, error details and this phone’s ID. Whoever runs it decides what it keeps. Whim’s privacy policy doesn’t cover it.',
  ownServerConfirm: 'Use my own server',
  ownServerCaption:
    'You chose this server, so what happens to what Whim sends there is up to you and whoever runs it. Whim’s privacy policy doesn’t cover it.',
  // Shown under the field when the address settles on one the address rule refuses; it isn't saved.
  serverAddressRefused:
    'Use an https:// address. Plain http:// works only on your own network: a private IP like 192.168.1.20, localhost, a .local name or a one-word name like devbox.',
  // The debounced save-time probe's three-way inline result (server-connectivity, design.md
  // decision 3) — shown under the server-address field a moment after the user stops typing.
  serverProbeVerified: 'Verified — this is a Whim server.',
  serverProbeUnverified: 'Something answered, but it doesn’t look like a Whim server.',
  serverProbeUnreachable: 'Can’t reach this address.',

  // ── connectivity (offline UX surfaces, design.md decision 7) ────────────────
  // The home screen's quiet indicator and the compose entry point's advisory notice, both keyed
  // off the session's `connectivity` state (server-connectivity spec "The home screen shows a
  // quiet connectivity indicator" / "The compose entry point shows a server-unreachable notice
  // without blocking generation") — the compose step opens only once AI-data consent is granted,
  // so there is no separate "no address configured" message any more (a server address always
  // exists, per `release-config`).
  promptServerUnreachable: 'Can’t reach your server right now — you can still try.',

  // ── app links (app-links; design D15/D16) ───────────────────────────────────
  appLinkMissingTitle: 'This app lives on another phone',
  appLinkMissingBody:
    'Apps made with Whim stay on the phone that made them, so this link only opens there.',
  appLinkMissingBack: 'Back to your apps',

  // ── the keyboard (beta-1 D3) ────────────────────────────────────────────────
  /** The iOS keyboard bar's one action on a multiline field: puts the keyboard away and submits
   *  nothing. */
  keyboardDone: 'Done',
} as const;

/** Who speaks in a `COPY` string (system.md §8 "Who speaks"). `control`: something the person
 *  presses, picks or toggles (a pressable row's title too), its busy words, and a field's
 *  placeholder; it speaks as the person and never in Whim's "I". `person`: a control in the
 *  person's own first person ("Include what I asked for"), or words put in a field as theirs; the
 *  "I" is theirs. `prose`: everything read rather than pressed, where the maker may say "I". */
type CopyKind = 'control' | 'person' | 'prose';

/** Every `COPY` key's kind, so the copy lint knows which strings must not carry Whim's "I". */
export const COPY_KINDS: Readonly<Record<keyof typeof COPY, CopyKind>> = {
  homeTitle: 'prose', homeComposerPlaceholder: 'control', homeComposerDraftLabel: 'control', homeComposerHint: 'prose',
  homeSearchLabel: 'control', homeSearchEmpty: 'prose', homeLoadingLabel: 'prose', homeOfflineNotice: 'prose',
  homeEmptyTitle: 'prose', homeEmptyLine: 'prose', homeIdeaTimer: 'control', homeIdeaTracker: 'control',
  homeIdeaDice: 'control', exampleBadge: 'prose', settingsTitle: 'control', actionOpen: 'control',
  actionChangeIt: 'control', actionMakeCopy: 'control', actionCustomize: 'control', actionShareLink: 'control',
  actionDelete: 'control', actionDetails: 'control', actionStop: 'control', actionStopChange: 'control',
  actionWhatHappened: 'control', actionTryAgain: 'control', actionDiscard: 'control', actionDiscardChange: 'control',
  actionDiscardAll: 'control', actionUpdateWhim: 'control', cancel: 'control',
  tileMaking: 'prose', tileStuck: 'prose', tileQueued: 'prose', tileFailed: 'prose', tileStopped: 'prose', tileNeedsUpdate: 'prose',
  tileChanging: 'prose', tileChangeFailed: 'prose', tileCopy: 'prose', tileSharesData: 'prose', appUnnamed: 'prose', tileHintOpens: 'prose', tileHintProgress: 'prose',
  tileHintFailure: 'prose', tileHintUpdate: 'prose', tileHintOlder: 'prose', tileMenuAction: 'control', olderTitle: 'prose',
  toastUndo: 'control', discardedToast: 'prose', undoTooLateToast: 'prose', removeFailed: 'prose', copyMadeToast: 'prose', copyFailedToast: 'prose',
  copyQuestionTitle: 'prose', copyQuestionData: 'control', copyQuestionFresh: 'control', copyQuestionFreshSubtitle: 'prose',
  copyQuestionHiddenData: 'prose', copyNoRoomToast: 'prose', copyUnreadableToast: 'prose', copyDataFailedToast: 'prose',
  customizeTitle: 'prose', customizeTintHeader: 'prose', customizeGlyphHeader: 'prose', customizeSearchLabel: 'control',
  customizeSearchEmpty: 'prose', customizeReset: 'control', interruptedBuildReason: 'prose', backLabel: 'control',
  sheetClose: 'control', toastDismiss: 'control', fieldClear: 'control',
  flowContinue: 'control', composeHeadline: 'prose', composeHeadlineEdit: 'prose', composeHelper: 'prose',
  composePlaceholderEdit: 'control', olderVersionTitle: 'prose', olderVersionNewest: 'control',
  olderVersionCopy: 'control', olderVersionFailed: 'prose', planHeadline: 'prose', planHeadlineEdit: 'prose', planChoicesHeader: 'prose',
  planMakeHeader: 'prose', planMakeHeaderEdit: 'prose', clarifyPickMany: 'prose', clarifyDecide: 'control',
  clarifyOtherPlaceholder: 'control', planQuestionReopenHint: 'prose', planBuild: 'control', planBuildEdit: 'control',
  planBusy: 'control', planNameLabel: 'prose', planRowSave: 'control', planRowEdited: 'prose', planRowEditHint: 'prose', planRowFieldLabel: 'prose',
  planTryAgain: 'control', planLimitHeadline: 'prose', planLimitCardLead: 'prose', planMakeInstead: 'control',
  planChangeIdea: 'control', workingClarify: 'prose', workingPlan: 'prose', workingPlanEdit: 'prose',
  buildStepReading: 'prose', buildStepWriting: 'prose', buildStepChecking: 'prose', buildStepInstalling: 'prose',
  makingStepDone: 'prose', makingStepCurrent: 'prose', makingStepWaiting: 'prose', makingTimeUsual: 'prose',
  makingTimeLonger: 'prose', makingTimeSlow: 'prose', makingQueuedNext: 'prose', readyOnHome: 'prose', readyChanged: 'prose',
  readyOpen: 'control', readyDone: 'control', failureTitle: 'prose', failureChangeDescription: 'control',
  failureTryAgainAsIs: 'control', failureStopped: 'prose', failureNeedsUpdate: 'prose', failureConnection: 'prose',
  failureOfflineNotice: 'prose', failureCopyOfDeleted: 'prose', failureOtherAppsUntouched: 'prose', failureCurrentVersionWorks: 'prose', planOffline: 'prose',
  timelineTitle: 'prose', timelineEmpty: 'prose', timelineStillGoing: 'prose', timelineDidNotFinish: 'prose',
  timelineStagePlan: 'prose', timelineStageGenerate: 'prose', timelineStageCheck: 'prose', timelineStageRun: 'prose',
  timelineStageRepair: 'prose',
  actionHistory: 'control', historyTitle: 'prose', historyCurrent: 'prose', historyTouchedEyebrow: 'prose',
  historyUseVersion: 'control', historyMakeCopyHere: 'control', historyUseVersionFailed: 'prose',
  historyKindAdded: 'prose', historyKindChanged: 'prose', historyKindRemoved: 'prose', historyKindLook: 'prose',
  historyKindFixed: 'prose', historyKindStart: 'prose', historyInstallLabel: 'prose', historyHiddenData: 'prose',
  historyLoadingLabel: 'prose', historyUseVersionBusy: 'control', historyMakeCopyBusy: 'control',
  historyReassurancePending: 'prose',
  orbMenuOpenLabel: 'control', orbStateChanging: 'prose', orbStateReady: 'prose', orbStateFinished: 'prose',
  orbStateFailed: 'prose', orbMoveCorner: 'control',
  whimSheetNewVersion: 'control', actionReload: 'control', changeFailedToast: 'prose', toastSeeWhy: 'control',
  whimSheetAsk: 'control', whimSheetSend: 'control', whimSheetMakingCopy: 'prose', whimSheetBackToApps: 'control',
  reportScreenTitle: 'control', historyReportAction: 'control', reportReasonEyebrow: 'prose', reportReasonBroken: 'control',
  reportReasonWrongResult: 'control', reportReasonHardToUse: 'control', reportReasonHarmful: 'control',
  reportReasonOffensive: 'control', reportReasonOther: 'control', reportNotePlaceholder: 'control', reportPreviewTitle: 'prose',
  reportFieldReason: 'prose', reportFieldNote: 'prose', reportFieldAppName: 'prose', reportFieldPrompt: 'prose',
  reportFieldSource: 'prose', reportIncludePrompt: 'person', reportNoCodeDisclosure: 'prose', reportDeviceIdLine: 'prose',
  reportSend: 'control', reportSendBusy: 'control', reportShowMore: 'control', reportShowLess: 'control',
  reportThanksDone: 'control', reportDraftLoadFailed: 'prose', reportDraftClose: 'control',
  reportSendFailedGeneric: 'prose', reportTooLarge: 'prose',
  appBootLabel: 'prose', appBootA11yLabel: 'prose',
  launchFailedTitle: 'prose', launchFailedBody: 'prose', launchFailedBack: 'control', appOpenTimedOut: 'prose',
  appCrashedBody: 'prose', appCrashedBehindBody: 'prose', appCrashedAskFix: 'control', appCrashedFixRequest: 'person',
  failureEmptyBuild: 'prose', failureHintsTitle: 'prose', screenErrorTitle: 'prose', screenErrorBody: 'prose',
  screenErrorRetry: 'control', screenErrorBack: 'control',
  consentTitle: 'prose', consentLead: 'prose', consentSentTitle: 'prose', consentSentRequest: 'prose',
  consentSentEdit: 'prose', consentSentDevice: 'prose', consentSentErrors: 'prose', consentWhyTitle: 'prose',
  consentWhy: 'prose', consentWhoTitle: 'prose', consentWho: 'prose', consentWhoPlatform: 'prose',
  consentWhoAuthorities: 'prose', consentStaysTitle: 'prose', consentStays: 'prose', consentNeverTitle: 'prose',
  consentNever: 'prose', consentAskFirst: 'prose', consentFootnote: 'prose', consentOutdatedLine: 'prose',
  consentAgree: 'control', consentDecline: 'control',
  firstRunLead: 'prose', firstRunSentTitle: 'prose', firstRunSentRequest: 'prose', firstRunSentDevice: 'prose',
  firstRunSentErrors: 'prose', firstRunWhoAnycognition: 'prose', firstRunWhoHosting: 'prose', firstRunWhoAi: 'prose',
  firstRunWhoPlatform: 'prose', firstRunWhoAuthorities: 'prose', firstRunWhy: 'prose', firstRunStaysTitle: 'prose',
  firstRunStays: 'prose', firstRunNeverTitle: 'prose', firstRunNever: 'prose', firstRunDetails: 'control',
  firstRunLanguage: 'control', firstRunContinue: 'control', firstRunTermsCheck: 'person',
  updateRequiredLine: 'prose', permissionRequiredLine: 'prose', updateTitle: 'prose', updateBody: 'prose',
  updateAction: 'control', updateNotNow: 'control', webViewTooOldTitle: 'prose', webViewTooOldAction: 'control', webViewTooOldBack: 'control', consentReviewKeepOn: 'control', consentReviewTurnOff: 'control',
  consentReviewTurnOn: 'control', privacyPolicyLabel: 'control', supportLabel: 'control', termsOfUseLabel: 'control',
  termsUpdatedLine: 'prose', termsLabel: 'control', ageBlockedTitle: 'prose', ageBlockedBody: 'prose',
  ageUnder13Title: 'prose', ageUnder13Body: 'prose', ageBack: 'control', legalLanguageSwitch: 'control',
  settingsAISectionTitle: 'control', settingsAISubtitle: 'prose', settingsLanguageTitle: 'control',
  settingsLanguageSubtitle: 'prose', settingsAboutSectionTitle: 'prose', settingsVersionTitle: 'prose',
  settingsReportProblem: 'control', settingsAdvancedSectionTitle: 'control', settingsErrorDetailsTitle: 'control',
  settingsErrorDetailsHint: 'prose', settingsThisPhoneSection: 'prose', settingsDeviceIdTitle: 'prose',
  settingsDeviceIdCopy: 'control', settingsDeviceIdCopied: 'prose', settingsDeviceIdHint: 'prose',
  settingsDeviceIdReset: 'control', settingsDeviceIdResetTitle: 'prose', settingsDeviceIdKeep: 'control',
  settingsDeviceIdResetConfirm: 'prose', settingsProbeNeutral: 'prose', settingsServerSection: 'prose',
  settingsServerWhim: 'control', settingsServerOwn: 'control', ownServerKeep: 'control', serverAddressSectionTitle: 'prose',
  serverAddressHint: 'prose', ownServerAction: 'control', ownServerConfirmBody: 'prose', ownServerConfirm: 'control',
  ownServerCaption: 'prose', serverAddressRefused: 'prose', serverProbeVerified: 'prose', serverProbeUnverified: 'prose',
  serverProbeUnreachable: 'prose', promptServerUnreachable: 'prose',
  appLinkMissingTitle: 'prose', appLinkMissingBody: 'prose', appLinkMissingBack: 'control',
  keyboardDone: 'control',
};

/** Who speaks in each line a function below composes, by the function's name, so the copy lint
 *  reads composed lines as it reads `COPY`. */
export const COMPOSED_KINDS: Readonly<Record<string, CopyKind>> = {
  composePlaceholder: 'control', composerContinueLine: 'control', tileOlderLine: 'control',
  crashFixWords: 'person', quotedWords: 'person', historyQuotedPrompt: 'person',
  copyQuestionDataSubtitle: 'prose', olderVersionLine: 'prose', olderVersionNewestSubtitle: 'prose',
  olderVersionCopySubtitle: 'prose', copyOfName: 'prose', sharesDataLine: 'prose', deletedToast: 'prose', discardedManyToast: 'prose', serverProbeLabel: 'prose',
  addedFieldsLine: 'prose', makingTitle: 'prose', makingRepairLine: 'prose', makingQueueLine: 'prose',
  makingStallLine: 'prose', failureCouldntRunLine: 'prose', readyTitle: 'prose', copyReadyTitle: 'prose', changedTitle: 'prose',
  appCrashedTitle: 'prose', webViewTooOldBody: 'prose', composeHeadline: 'prose', planHeadline: 'prose', planMakeHeader: 'prose',
  workingPlanPhrase: 'prose', editingEyebrow: 'prose', whimSheetVersionLine: 'prose', historyVersionCount: 'prose',
  historyRowMeta: 'prose', versionSwitchToast: 'prose', reportRecipientLine: 'prose', reportCodeLine: 'prose',
  reportThanksLine: 'prose', reportCodeSizeLabel: 'prose', timelineStageLabel: 'prose', timelineDurationLabel: 'prose',
  timelineStageLine: 'prose', timelineGrowthLine: 'prose', retryLineSeconds: 'prose', retryLineMinutes: 'prose',
  retryLineHoursFallback: 'prose', retryLineElapsed: 'prose', retryLineSameDay: 'prose', retryLineTomorrow: 'prose',
};

/** One what's-new line (legal-surface-v2 design D4): shown under `consentOutdatedLine` when the
 *  stored grant is from an older consent version. `covers` maps every widening from that version to
 *  the current one to the phrase of `text` that names it; the disclosure release check fails unless
 *  the ids equal the manifest's widenings and every phrase occurs in `text`. */
export interface ConsentWhatsNewLine {
  readonly text: string;
  readonly covers: Readonly<Record<string, string>>;
}

/** `phrase` as the covering phrase of every id in `ids`: one sentence often names several widenings. */
function naming(phrase: string, ids: readonly WideningId[]): Readonly<Record<string, string>> {
  return Object.fromEntries(ids.map((id) => [id, phrase]));
}

/** Widenings since consent version 1 that repeat per category: for each of the five categories
 *  version 1 already sent, version 2 adds a legal purpose, the authorities, a new owner and the
 *  companies that run Whim's servers, logs and email. */
const V1_CATEGORIES = ['connection-logs', 'phone-id', 'reports', 'request-material', 'usage-records'] as const;
const LEGAL_SINCE_V1 = V1_CATEGORIES.map((c): WideningId => `purpose:${c}:legal`);
const AUTHORITIES_SINCE_V1: readonly WideningId[] = ['role:authorities', ...V1_CATEGORIES.map((c): WideningId => `recipient:${c}:authorities`)];
const SUCCESSOR_SINCE_V1: readonly WideningId[] = ['role:successor', ...V1_CATEGORIES.map((c): WideningId => `recipient:${c}:successor`)];
const HOSTING_SINCE_V1: readonly WideningId[] = ['role:hosting-providers', ...V1_CATEGORIES.map((c): WideningId => `recipient:${c}:hosting-providers`)];

/** Language → the consent version a grant was given under → its what's-new line. Kept beside
 *  `COPY` rather than in it: every `COPY` value is a string its readers iterate as one. Each
 *  language names every widening in its own words, so each has its own `covers` phrases. */
export const CONSENT_WHATS_NEW: Readonly<Record<string, Readonly<Record<number, ConsentWhatsNewLine>>>> = {
  en: {
    1: {
      text: 'New: error details and automatic app safety checks, and checks by Apple or Google that requests come from the real Whim app. We may keep reports for up to 12 months, and usage records for up to 12 months after last use, instead of 90 days. We now also say that companies that run our servers, logs and email handle your requests, your phone ID, usage records, connection logs and reports; that we use your requests, usage records and connection logs to run Whim and keep it safe; and when we’d share data with authorities, because the law requires it or for fraud, security or safety problems, or with a new owner if Whim changes hands.',
      covers: {
        'category:error-details': 'error details and automatic app safety checks',
        'category:app-integrity': 'checks by Apple or Google that requests come from the real Whim app',
        'role:platform': 'checks by Apple or Google',
        'keep:reports': 'keep reports for up to 12 months',
        'keep:usage-records': 'usage records for up to 12 months after last use',
        ...naming('companies that run our servers, logs and email handle your requests, your phone ID, usage records, connection logs and reports', HOSTING_SINCE_V1),
        'purpose:request-material:operate': 'we use your requests',
        'purpose:usage-records:operate': 'usage records and connection logs to run Whim',
        'purpose:usage-records:safety': 'usage records and connection logs to run Whim and keep it safe',
        'purpose:connection-logs:operate': 'connection logs to run Whim',
        'purpose:connection-logs:safety': 'connection logs to run Whim and keep it safe',
        ...naming('share data with authorities', AUTHORITIES_SINCE_V1),
        ...naming('because the law requires it', LEGAL_SINCE_V1),
        ...naming('with a new owner if Whim changes hands', SUCCESSOR_SINCE_V1),
      },
    },
  },
  fr: {
    1: {
      text: 'Nouveau\u00a0: les détails d’erreur et les contrôles de sécurité automatiques, et les vérifications par Apple ou Google que les demandes proviennent de la véritable app Whim. Nous pouvons conserver les signalements jusqu’à 12 mois, et les registres d’utilisation jusqu’à 12 mois après la dernière utilisation, au lieu de 90 jours. Nous précisons aussi maintenant que des entreprises qui exploitent nos serveurs, nos journaux et nos courriels traitent vos demandes, l’identifiant de votre téléphone, les registres d’utilisation, les données de connexion et les signalements\u00a0; que nous utilisons vos demandes, les registres d’utilisation et les données de connexion pour faire fonctionner Whim et le garder sûr\u00a0; et dans quels cas nous communiquerions des renseignements aux autorités, parce que la loi l’exige ou pour des problèmes de fraude, de sécurité ou de sûreté, ou à un nouveau propriétaire si Whim change de mains.',
      covers: {
        'category:error-details': 'détails d’erreur et les contrôles de sécurité automatiques',
        'category:app-integrity': 'vérifications par Apple ou Google que les demandes proviennent de la véritable app Whim',
        'role:platform': 'vérifications par Apple ou Google',
        'keep:reports': 'conserver les signalements jusqu’à 12 mois',
        'keep:usage-records': 'registres d’utilisation jusqu’à 12 mois après la dernière utilisation',
        ...naming(
          'des entreprises qui exploitent nos serveurs, nos journaux et nos courriels traitent vos demandes, l’identifiant de votre téléphone, les registres d’utilisation, les données de connexion et les signalements',
          HOSTING_SINCE_V1,
        ),
        'purpose:request-material:operate': 'nous utilisons vos demandes',
        'purpose:usage-records:operate': 'registres d’utilisation et les données de connexion pour faire fonctionner Whim',
        'purpose:usage-records:safety': 'registres d’utilisation et les données de connexion pour faire fonctionner Whim et le garder sûr',
        'purpose:connection-logs:operate': 'données de connexion pour faire fonctionner Whim',
        'purpose:connection-logs:safety': 'données de connexion pour faire fonctionner Whim et le garder sûr',
        ...naming('communiquerions des renseignements aux autorités', AUTHORITIES_SINCE_V1),
        ...naming('parce que la loi l’exige', LEGAL_SINCE_V1),
        ...naming('à un nouveau propriétaire si Whim change de mains', SUCCESSOR_SINCE_V1),
      },
    },
  },
};

/** The keys the age-check screen, the terms step and the consent screen read from the active legal
 *  language's table (spec terms-acceptance "Terms are accepted in their own step…"; spec
 *  ai-data-consent "The disclosure names what is sent…"; spec legal-text-localization "Every legal
 *  copy key exists in both languages"). A runtime list, so the coverage check can require each one
 *  in every table. */
export const LEGAL_COPY_KEYS = [
  'termsUpdatedLine',
  'termsLabel',
  'ageBlockedTitle',
  'ageBlockedBody',
  'ageUnder13Title',
  'ageUnder13Body',
  'ageBack',
  'consentTitle',
  'consentLead',
  'consentSentTitle',
  'consentSentRequest',
  'consentSentEdit',
  'consentSentDevice',
  'consentSentErrors',
  'consentWhyTitle',
  'consentWhy',
  'consentWhoTitle',
  'consentWho',
  'consentWhoPlatform',
  'consentWhoAuthorities',
  'consentStaysTitle',
  'consentStays',
  'consentNeverTitle',
  'consentNever',
  'consentAskFirst',
  'consentFootnote',
  'consentOutdatedLine',
  'consentAgree',
  'consentDecline',
  'firstRunLead',
  'firstRunSentTitle',
  'firstRunSentRequest',
  'firstRunSentDevice',
  'firstRunSentErrors',
  'firstRunWhoAnycognition',
  'firstRunWhoHosting',
  'firstRunWhoAi',
  'firstRunWhoPlatform',
  'firstRunWhoAuthorities',
  'firstRunWhy',
  'firstRunStaysTitle',
  'firstRunStays',
  'firstRunNeverTitle',
  'firstRunNever',
  'firstRunDetails',
  'firstRunLanguage',
  'firstRunContinue',
  'firstRunTermsCheck',
  'consentReviewKeepOn',
  'consentReviewTurnOff',
  'consentReviewTurnOn',
  'permissionRequiredLine',
  'privacyPolicyLabel',
  'legalLanguageSwitch',
  'ownServerAction',
  'ownServerConfirmBody',
  'ownServerConfirm',
  'ownServerCaption',
] as const;

type LegalCopyKey = (typeof LEGAL_COPY_KEYS)[number];

/** One legal language's table: every legal key, as a string. English is `COPY` itself; another
 *  language supplies a table of just these keys. */
export type LegalCopyTable = { readonly [K in LegalCopyKey]: string };

/** The French legal table (legal-surface-v2 design D6): Canadian French, "vous", plain register.
 *  Every `consent` key the privacy page must quote is quoted word for word by `/fr/privacy`
 *  (`server/test/web-site.suite.ts`). A non-breaking space goes before a colon, so the colon
 *  never starts a line. */
const FRENCH: LegalCopyTable = {
  termsUpdatedLine: 'Nous avons mis à jour les conditions d’utilisation.',
  termsLabel: 'Lire les conditions d’utilisation',
  ageBlockedTitle: 'Un parent doit approuver Whim',
  ageBlockedBody:
    'Les fonctions d’IA de Whim nécessitent l’approbation d’un parent pour ce compte. Un parent peut approuver Whim dans l’App Store ou Google Play, puis vous pourrez réessayer. Les apps que vous avez déjà continuent de fonctionner.',
  ageUnder13Title: 'Les fonctions d’IA de Whim sont réservées aux personnes de 13\u00a0ans et plus',
  ageUnder13Body:
    'Selon l’App Store ou Google Play, ce compte appartient à une personne de moins de 13\u00a0ans, donc Whim ne peut pas créer de nouvelles apps pour vous. Les apps que vous avez déjà continuent de fonctionner.',
  ageBack: 'Retour',
  consentTitle: 'Avant que Whim crée des apps pour vous',
  consentLead:
    'Pour créer ou modifier une app, Whim envoie ce que vous demandez à notre serveur. Des entreprises d’IA qui travaillent pour nous écrivent le code.',
  consentSentTitle: 'Ce qui est envoyé',
  consentSentRequest: 'Ce que vous demandez\u00a0: votre description, vos réponses et le plan que vous approuvez',
  consentSentEdit:
    'Lorsque vous modifiez une app\u00a0: son nom, son code et sa description, et la structure de ses données, jamais les données elles-mêmes',
  consentSentDevice: 'Un identifiant que Whim crée pour ce téléphone, utilisé pour les limites quotidiennes et les totaux d’utilisation.',
  consentSentErrors:
    'Des détails d’erreur et des contrôles de sécurité automatiques. Uniquement techniques, jamais ce que vous tapez ou enregistrez.',
  consentWhyTitle: 'Pourquoi',
  consentWhy:
    'Pour créer vos apps et faire fonctionner Whim\u00a0: limites quotidiennes, prévention des abus, maîtrise des coûts, et détection et correction des problèmes.',
  consentWhoTitle: 'Qui les reçoit',
  consentWho:
    'AnyCognition, l’entreprise qui conçoit Whim, et des entreprises qui travaillent pour nous, comme des hébergeurs infonuagiques et des fournisseurs d’IA. Certaines sont à l’extérieur du Canada. Elles ne peuvent pas utiliser ces renseignements pour entraîner des modèles d’IA ni pour leurs propres produits, mais certaines peuvent les conserver brièvement pour des raisons de sécurité ou juridiques.',
  consentWhoPlatform: 'Apple ou Google peuvent aussi vérifier que les demandes proviennent de la véritable app Whim.',
  consentWhoAuthorities: 'Nous communiquons des renseignements aux autorités lorsque la loi l’exige.',
  consentStaysTitle: 'Ce que vous enregistrez dans vos apps',
  consentStays:
    'Personne chez Whim ne peut le lire. Whim ne l’envoie nulle part, et tout ce que Whim pourrait un jour synchroniser ou sauvegarder pour vous est chiffré sur votre téléphone avec une clé que Whim n’a jamais.',
  consentNeverTitle: 'Ce que nous ne faisons jamais',
  consentNever:
    'Afficher des publicités, vendre vos données ou les communiquer à des fins publicitaires, ou vous suivre dans d’autres apps et sites Web.',
  consentAskFirst:
    'Si nous voulons un jour recueillir un nouveau type de renseignements, les utiliser à une nouvelle fin, les conserver plus longtemps ou les confier à un nouveau type d’entreprise, nous vous le demanderons d’abord.',
  consentFootnote:
    'Vous pouvez désactiver les fonctions d’IA et les détails d’erreur dans les réglages de Whim (Settings). Les apps que vous avez déjà continuent de fonctionner dans les deux cas.',
  consentOutdatedLine: 'Ce texte a changé depuis que vous l’avez accepté.',
  consentAgree: 'Accepter d’envoyer mes descriptions',
  consentDecline: 'Pas maintenant',
  firstRunLead: 'Pour créer ou modifier une app, Whim envoie ce que vous demandez à notre serveur, et des entreprises d’IA qui travaillent pour nous écrivent le code.',
  firstRunSentTitle: 'Ce qui est envoyé, et qui le reçoit',
  firstRunSentRequest: 'Ce que vous demandez, vos réponses et le plan que vous approuvez.',
  firstRunSentDevice: 'Un identifiant que Whim crée pour ce téléphone.',
  firstRunSentErrors: 'Des détails d’erreur et des contrôles de sécurité.',
  firstRunWhoAnycognition: 'Ils vont à AnyCognition, qui conçoit Whim.',
  firstRunWhoHosting: 'Les entreprises qui hébergent Whim pour nous les traitent aussi.',
  firstRunWhoAi: 'Les entreprises d’IA reçoivent ce que vous demandez, vos réponses et le plan.',
  firstRunWhoPlatform: 'Apple ou Google peuvent vérifier que la demande vient de la véritable app Whim.',
  firstRunWhoAuthorities: 'Les autorités reçoivent des renseignements lorsque la loi l’exige.',
  firstRunWhy: 'Le tout sert à créer vos apps et à faire fonctionner Whim.',
  firstRunStaysTitle: 'Ce qui reste sur votre téléphone',
  firstRunStays: 'Ce que vous enregistrez dans vos apps. Personne chez Whim ne peut le lire, et Whim ne l’envoie nulle part.',
  firstRunNeverTitle: 'Ce que nous ne faisons jamais',
  firstRunNever: 'Afficher des publicités, vendre vos données ou vous suivre dans d’autres apps et sites Web.',
  firstRunDetails: 'Tous les détails',
  firstRunLanguage: 'Langue',
  firstRunContinue: 'Continuer',
  firstRunTermsCheck: 'J’accepte les conditions d’utilisation',
  consentReviewKeepOn: 'Garder les fonctions d’IA activées',
  consentReviewTurnOff: 'Désactiver les fonctions d’IA',
  consentReviewTurnOn: 'Activer les fonctions d’IA',
  permissionRequiredLine: 'Whim a de nouveau besoin de votre permission pour envoyer ceci.',
  privacyPolicyLabel: 'Politique de confidentialité',
  legalLanguageSwitch: 'Continue in English',
  ownServerAction: 'Utiliser votre propre serveur',
  ownServerConfirmBody:
    'Ce serveur reçoit tout ce que Whim envoie\u00a0: vos demandes et vos réponses, les apps que vous modifiez, les signalements, les détails d’erreur et l’identifiant de ce téléphone. La personne qui l’exploite décide de ce qu’il conserve. La politique de confidentialité de Whim ne s’applique pas à ce serveur.',
  ownServerConfirm: 'Utiliser mon propre serveur',
  ownServerCaption:
    'Vous avez choisi ce serveur\u00a0: ce qu’il advient de ce que Whim y envoie dépend de vous et de la personne qui l’exploite. La politique de confidentialité de Whim ne s’applique pas à ce serveur.',
};

/** Every legal language's copy table. The terms step and the consent screen read
 *  `LEGAL_COPY[language]` for the launcher's active legal language; the consent coverage check
 *  (`checks/test/repo/consent-coverage.suite.ts`) reads every table here. */
export const LEGAL_COPY: Readonly<Record<LegalLanguage, LegalCopyTable>> = { en: COPY, fr: FRENCH };

/** Which copy keys put each disclosure-manifest category, each screen-named recipient role and the
 *  purpose on a surface. Plain manifest ids: the app never imports the manifest. */
interface DisclosureCoverage {
  readonly categories: Readonly<Record<string, readonly LegalCopyKey[]>>;
  readonly roles: Readonly<Record<string, readonly LegalCopyKey[]>>;
  /** Why the data is sent. */
  readonly purpose: readonly LegalCopyKey[];
}

/** Which keys put each disclosure-manifest category and recipient role on the consent screen
 *  (legal-surface-v2 design D4). The coverage check requires an entry for every on-screen category
 *  and screen-named role of the current manifest and for the purpose, each key non-empty in every
 *  `LEGAL_COPY` table and its text naming what the entry stands for (that check holds the words);
 *  the consent UI suite requires the screen to render every key named here. */
export const CONSENT_SCREEN_COVERAGE: DisclosureCoverage = {
  categories: {
    'request-material': ['consentSentRequest', 'consentSentEdit'],
    'phone-id': ['consentSentDevice'],
    'error-details': ['consentSentErrors'],
  },
  roles: {
    anycognition: ['consentWho'],
    'ai-providers': ['consentWho'],
    'hosting-providers': ['consentWho'],
    platform: ['consentWhoPlatform'],
    authorities: ['consentWhoAuthorities'],
  },
  purpose: ['consentWhy'],
};

/** The keys of the first-run sheet's "What's sent" row, in the order its sentences read. */
export const FIRST_RUN_SENT_KEYS = [
  'firstRunSentRequest',
  'firstRunSentDevice',
  'firstRunSentErrors',
  'firstRunWhoAnycognition',
  'firstRunWhoHosting',
  'firstRunWhoAi',
  'firstRunWhoPlatform',
  'firstRunWhoAuthorities',
  'firstRunWhy',
] as const satisfies readonly LegalCopyKey[];

/** The row's text in `table`'s language. */
export function firstRunSentText(table: LegalCopyTable): string {
  return FIRST_RUN_SENT_KEYS.map((key) => table[key]).join(' ');
}

/** Which keys put each disclosure-manifest category, screen-named recipient role and the purpose on
 *  the first-run sheet's first layer, which is always visible: one sentence each, joined into the
 *  "What's sent" row. Same shape and same check as `CONSENT_SCREEN_COVERAGE`; the first layer is
 *  the short form of that disclosure and may not leave a category or role out of it. */
export const FIRST_RUN_COVERAGE: DisclosureCoverage = {
  categories: {
    'request-material': ['firstRunSentRequest'],
    'phone-id': ['firstRunSentDevice'],
    'error-details': ['firstRunSentErrors'],
  },
  roles: {
    anycognition: ['firstRunWhoAnycognition'],
    'ai-providers': ['firstRunWhoAi'],
    'hosting-providers': ['firstRunWhoHosting'],
    platform: ['firstRunWhoPlatform'],
    authorities: ['firstRunWhoAuthorities'],
  },
  purpose: ['firstRunWhy'],
};

/** The what's-new line for a grant given under `grantVersion`, in `language`, or `undefined` when
 *  that version has none (a grant from a newer build than this one). */
export function consentWhatsNewText(language: LegalLanguage, grantVersion: number): string | undefined {
  return CONSENT_WHATS_NEW[language]?.[grantVersion]?.text;
}

/** `COPY`'s language: its numbers are written the way it writes them, never the phone's locale
 *  (system.md §8 rule 7, #89). */
const COPY_LANGUAGE: LegalLanguage = 'en';

/** `n` as a copy table in `language` writes a number: "1,204" in English, "1 204" in French. With no
 *  global `Intl` (the case `retryLineHoursFallback` exists for), its plain digits. */
export function formatCount(n: number, language: LegalLanguage = COPY_LANGUAGE): string {
  return typeof Intl === 'undefined' ? String(n) : new Intl.NumberFormat(language).format(n);
}

/** `date`'s local clock time as a copy table in `language` writes it: "3:05 PM" in English, "15:05" in
 *  French, whatever the phone's locale (the retry lines' "Try again after 3:05 PM."). Only called
 *  where `Intl` exists: `retryLine` falls back to hours without it. */
export function formatClockTime(date: Date, language: LegalLanguage = COPY_LANGUAGE): string {
  return new Intl.DateTimeFormat(language, { hour: 'numeric', minute: '2-digit' }).format(date);
}

/** The "2 didn’t work" line of the tile that gathers attempts older than a day. */
export function tileOlderLine(count: number): string {
  return `${formatCount(count)} didn’t work`;
}

/** The Undo toast after a delete: "Water Counter deleted". */
export function deletedToast(name: string): string {
  return `${name} deleted`;
}

/** The Undo toast after Discard all gathered `count` attempts. */
export function discardedManyToast(count: number): string {
  return `${formatCount(count)} discarded`;
}

/** The copy question's first row says what it would copy: the data `name` has saved now. */
export function copyQuestionDataSubtitle(name: string): string {
  return `Starts with what ${name} has saved now.`;
}

/** The app's place among its versions, and the question. */
export function olderVersionLine(name: string, current: number, newest: number): string {
  return `${name} is on version ${formatCount(current)} of ${formatCount(newest)}. Where should your change go?`;
}

/** What choosing the newest version does to the app. */
export function olderVersionNewestSubtitle(name: string, current: number, newest: number): string {
  return `${name} goes to version ${formatCount(newest)} first. Version ${formatCount(current)} stays in History.`;
}

/** What choosing the copy makes, and that the app is left alone. */
export function olderVersionCopySubtitle(name: string, current: number): string {
  return `A new app made from version ${formatCount(current)}, with your change. ${name} stays as it is.`;
}

/** A copy that isn't made yet, named where the app being changed would be: "Changing a copy of Pour Timer". */
export function copyOfName(name: string): string {
  return `a copy of ${name}`;
}

/** The apps an app shares its saved data with, on its History and Ready pages. An older Whim gave both
 *  the same name, so one of the app's own name is said to be the other one. */
export function sharesDataLine(name: string, others: readonly string[]): string {
  const same = others.filter((other) => other === name).length;
  const named = others.filter((other) => other !== name);
  if (same === 1) named.push(`your other ${name}`);
  else if (same > 1) named.push(`your ${formatCount(same)} other apps named ${name}`);
  const last = named.pop() ?? '';
  const listed = named.length > 0 ? `${named.join(', ')} and ${last}` : last;
  return `Shares its saved data with ${listed}`;
}

/** The Settings screen's save-time probe result (server-connectivity, design.md decision 1;
 *  `server-probe.ts`'s `ProbeResult`). Kept as the bare literal union rather than importing
 *  `ProbeResult` — `copy.ts` stays free of any non-`react`/non-`react-native` module dependency,
 *  the same discipline `tileOlderLine` keeps. */
export function serverProbeLabel(result: 'verified' | 'unverified' | 'unreachable'): string {
  if (result === 'verified') return COPY.serverProbeVerified;
  if (result === 'unverified') return COPY.serverProbeUnverified;
  return COPY.serverProbeUnreachable;
}

/** The History screen's data-shape annotation line (design D5): "Added: notes (text)". `fields`
 *  are already formatted as "<display name> (<type>)" by `history-logic.ts`. */
export function addedFieldsLine(fields: readonly string[]): string {
  return `Added: ${fields.join(', ')}`;
}

/** The report sheet's recipient line: AnyCognition while the report goes to Whim's own server, else
 *  the server the user chose (`ownServer`, as `server-address#serverLabel` shows it), which gets the
 *  report instead (beta-1 D20). */
export function reportRecipientLine(ownServer?: string): string {
  if (ownServer === undefined) return COPY.reportDeviceIdLine;
  return `This phone’s Whim ID goes with your report. The report goes to the server you chose, ${ownServer}, not to AnyCognition.`;
}

/** Why the report carries the app's code, naming who looks at it: AnyCognition ("we") on Whim's
 *  server, whoever runs the server the user chose otherwise (#153). */
export function reportCodeLine(ownServer?: string): string {
  if (ownServer === undefined) return 'Your report includes this app’s code so we can investigate what went wrong.';
  return `Your report includes this app’s code, so whoever runs ${ownServer} can see what went wrong.`;
}

/** The thank-you once the report is sent. On the user's own server it names that server and no
 *  company: AnyCognition never sees the report (#153). */
export function reportThanksLine(ownServer?: string): string {
  if (ownServer === undefined) return 'Thanks. We’ll look into it.';
  return `Thanks. Your report went to ${ownServer}.`;
}

/** The Language row's value: the active legal language, named in itself. */
export function legalLanguageName(language: LegalLanguage): string {
  return language === 'fr' ? 'Français' : 'English';
}

/** Under `webViewTooOldTitle`: `component` is what the person updates, by its name in Google Play. */
export function webViewTooOldBody(component: string): string {
  return `Whim runs your apps with ${component}, and the one on this phone is too old to do that safely. Update it in Google Play, then come back. Your apps and what you saved are still here.`;
}

/** "<App name> is ready": the toast when a run delivers with the making sheet closed. */
export function readyTitle(name: string): string {
  return `${name} is ready`;
}

/** The toast when a change asked for on a copy is done: the copy is named as its app is, so it is said to
 *  be the copy. */
export function copyReadyTitle(name: string): string {
  return `Your copy of ${name} is ready`;
}

/** "<App name> changed": the toast when a change lands while its app runs; it offers Reload. */
export function changedTitle(name: string): string {
  return `${name} changed`;
}

/** "<App name> ran into a problem": the crash screen's title. */
export function appCrashedTitle(name: string): string {
  return `${name} ran into a problem`;
}

/** What "Ask Whim to fix it" puts in the Whim sheet's field: the request, then the error attached
 *  (`crash-report.ts#crashAttachment`) as its own paragraph. */
export function crashFixWords(attachment: string): string {
  return attachment === '' ? COPY.appCrashedFixRequest : `${COPY.appCrashedFixRequest}\n\n${attachment}`;
}

/** The person's words in quotes, as the Plan, Making and Ready pages show them: trimmed, every run
 *  of whitespace one space (dictation leaves a leading space; a typed line break is not a quote's). */
export function quotedWords(text: string): string {
  return `“${text.trim().replace(/\s+/g, ' ')}”`;
}

/** The Making page's headline: "Making Pour timer", or "Changing Water Counter". `name` is null
 *  for a new app whose plan proposed none: "Making your app". */
export function makingTitle(name: string | null, changing: boolean): string {
  return `${changing ? 'Changing' : 'Making'} ${name ?? 'your app'}`;
}

/** The row a `repair` adds under the check: "Fixing a problem · try 2 of 3". */
export function makingRepairLine(attempt: number, of: number): string {
  return `Fixing a problem · try ${formatCount(attempt)} of ${formatCount(of)}`;
}

/** The run's place in line, from the `queued` event's `position` (the runs ahead plus one). */
export function makingQueueLine(position: number): string {
  const ahead = position - 1;
  return ahead < 1 ? COPY.makingQueuedNext : `${formatCount(ahead)} ahead of you.`;
}

/** No progress event for `seconds` (counting up from the last one), keepalives or not: said as it is, with
 *  the run still going. It claims no progress, never silence: the connection may well be alive. */
export function makingStallLine(seconds: number): string {
  return `No progress for ${formatCount(seconds)} s. Still waiting.`;
}

/** The "couldn't run" failure (system.md §8): the tries the run used, and the rewording hint only
 *  where rewording can help. */
export function failureCouldntRunLine(tries: number, rewordingHelps: boolean): string {
  const tried = `I tried ${formatCount(tries)} times and couldn’t get it to run.`;
  return rewordingHelps ? `${tried} Describing it differently often helps.` : tried;
}

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;

// ── the run timeline's lines (generation-observability, design D7) ───────────
// The timeline's rows ARE copy — which words a stage reads as, how a duration is written — so they
// live here, in the one module the launcher's Node suite can import.

const TENTHS_PER_SECOND = 10;

/** A stage's plain-words label. Kept as the bare literal union rather than importing `Stage`, the
 *  same standing `serverProbeLabel` has: `copy.ts` depends on no other module. */
export function timelineStageLabel(stage: 'plan' | 'generate' | 'check' | 'run' | 'repair'): string {
  if (stage === 'plan') return COPY.timelineStagePlan;
  if (stage === 'generate') return COPY.timelineStageGenerate;
  if (stage === 'check') return COPY.timelineStageCheck;
  if (stage === 'run') return COPY.timelineStageRun;
  return COPY.timelineStageRepair;
}

/** How long a stage took: tenths of a second under a minute, `m ss` above it. A negative duration
 *  (out-of-order timestamps) reads as zero rather than as a negative. */
export function timelineDurationLabel(ms: number): string {
  const tenths = Math.round(Math.max(0, ms) / (MS_PER_SECOND / TENTHS_PER_SECOND));
  if (tenths < SECONDS_PER_MINUTE * TENTHS_PER_SECOND) return `${(tenths / TENTHS_PER_SECOND).toFixed(1)}s`;
  const totalSeconds = Math.round(Math.max(0, ms) / MS_PER_SECOND);
  const minutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE);
  return `${minutes}m ${String(totalSeconds % SECONDS_PER_MINUTE).padStart(2, '0')}s`;
}

/** One stage transition's row: what happened, then how long it took. A stage with no end reads as
 *  still going while the attempt runs, and as unfinished once the attempt has `ended`. */
export function timelineStageLine(label: string, durationMs: number | null, ended = false): string {
  if (durationMs != null) return `${label} · ${timelineDurationLabel(durationMs)}`;
  return `${label} · ${ended ? COPY.timelineDidNotFinish : COPY.timelineStillGoing}`;
}

/** The output-growth row: cumulative character COUNTS — sizes, never any of the text itself.
 *  `thinkingChars` (build-liveness B4) is a SEPARATE tally the model reasoned through before/between
 *  writing (`contract/src/index.ts`'s `thinking` event) — omitted whenever it is zero, so a run
 *  from before this change (or one whose roster model never reasoned) reads exactly as it always
 *  did. */
export function timelineGrowthLine(chars: number, thinkingChars = 0): string {
  const written = chars === 1 ? 'Wrote 1 character' : `Wrote ${formatCount(chars)} characters`;
  if (thinkingChars <= 0) return written;
  const thinking = thinkingChars === 1 ? '1 character' : `${formatCount(thinkingChars)} characters`;
  return `${written} after thinking through ${thinking}`;
}

// ── change mode reads as changing, on every page (C1) ────────────────────────
// One function per branching string, so a page reads through a function rather than an inline
// ternary — `prompt-flow-screens.suite.ts`'s static check pins that every page actually calls
// these, so the branch cannot silently regress back to one un-branched string.

/** The describe page's headline: the new-app question, or change mode's own. */
export function composeHeadline(editing: boolean): string {
  return editing ? COPY.composeHeadlineEdit : COPY.composeHeadline;
}

/** The describe field's placeholder: the new-app prompt, or change mode's own. */
export function composePlaceholder(editing: boolean): string {
  return editing ? COPY.composePlaceholderEdit : COPY.homeComposerPlaceholder;
}

/** The plan page's headline: "the plan" for a new app, "the change" for a change — the SAME
 *  approval gate either way. */
export function planHeadline(editing: boolean): string {
  return editing ? COPY.planHeadlineEdit : COPY.planHeadline;
}

/** The plan page's second section header: what will be made, or what will change. */
export function planMakeHeader(editing: boolean): string {
  return editing ? COPY.planMakeHeaderEdit : COPY.planMakeHeader;
}

/** The plan skeleton's liveness phrase (`WorkingLine`): what the wait says while the rewrite is
 *  still in flight. */
export function workingPlanPhrase(editing: boolean): string {
  return editing ? COPY.workingPlanEdit : COPY.workingPlan;
}

/** The composer when a draft waits: the start of the person's words in quotation marks. */
export function composerContinueLine(preview: string): string {
  return `Continue “${preview}”`;
}

/** The shared "you are changing this app" line, shown beside the app's tile above the Describe and
 *  Plan headlines while `editing` is present. */
export function editingEyebrow(name: string): string {
  return `Changing ${name}`;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** How long ago `at` was, in words: "just now", "5 min ago", "3 h ago", "1 day ago", "2 days ago",
 *  and from a week on the date ("Oct 3"), in the copy's language like its numbers. */
function agoWords(at: number, now: number): string {
  const diff = Math.max(0, now - at);
  if (diff < MINUTE_MS) return 'just now';
  if (diff < HOUR_MS) return `${formatCount(Math.floor(diff / MINUTE_MS))} min ago`;
  if (diff < DAY_MS) return `${formatCount(Math.floor(diff / HOUR_MS))} h ago`;
  const days = Math.floor(diff / DAY_MS);
  if (days < 7) return days === 1 ? '1 day ago' : `${formatCount(days)} days ago`;
  return new Intl.DateTimeFormat(COPY_LANGUAGE, { month: 'short', day: 'numeric' }).format(new Date(at));
}

/** The Whim sheet's version line for the running version: "Version 4 · changed 2 days ago". */
export function whimSheetVersionLine(version: number, changedAt: number, now: number): string {
  return `Version ${formatCount(version)} · changed ${agoWords(changedAt, now)}`;
}

/** How many versions History lists, under the app's name: "4 versions". */
export function historyVersionCount(versionCount: number): string {
  return versionCount === 1 ? '1 version' : `${formatCount(versionCount)} versions`;
}

/** A History row's meta line: "v4 · 2 days ago". */
export function historyRowMeta(version: string, createdAt: number, now: number): string {
  return `${version} · ${agoWords(createdAt, now)}`;
}

/** A history row's headline under `You said` (design 4a, "the prompt is the headline"): the
 *  user's own words, verbatim, in quotation marks. */
export function historyQuotedPrompt(prompt: string): string {
  return `“${prompt}”`;
}

/** How many repair tries a run is permitted: the server's own bound (`repairAttempts`), which the
 *  wire does not carry. The repair row's "of 3" and the "I tried 3 times" failure read from it. */
export const REPAIR_ATTEMPT_LIMIT = 3;

/** The toast after "Use this version", offered with Undo: "Back on version 3" when the app goes to
 *  an older version than `from`, the one that was current; "Now on version 4" when it goes to a newer
 *  one. */
export function versionSwitchToast(version: number, from: number | null): string {
  return from !== null && version > from ? `Now on version ${formatCount(version)}` : `Back on version ${formatCount(version)}`;
}

/** The report sheet's collapsed code row (content-reporting "the app's code (its size, with the
 *  full text expandable)"): "482 characters" — never the code itself until expanded. */
export function reportCodeSizeLabel(chars: number): string {
  return chars === 1 ? '1 character' : `${formatCount(chars)} characters`;
}

// ── the refusal notice's retry-window line (service-refusals; design D11) ────
// `service-refusal.ts#retryLine` owns the bucket ARITHMETIC (which of these five applies, and any
// rounding); this module owns only the WORDING, the same split `timelineStageLine` already keeps
// between `prompt-flow.ts`'s counts and its own phrasing. The line sits on its own under the
// notice's sentence, so each reads as a sentence of its own, saying what to do and when.

export function retryLineSeconds(n: number): string {
  return n === 1 ? 'Try again in about 1 second.' : `Try again in about ${formatCount(n)} seconds.`;
}

export function retryLineMinutes(n: number): string {
  return n === 1 ? 'Try again in about 1 minute.' : `Try again in about ${formatCount(n)} minutes.`;
}

/** The `Intl`-missing fallback — an hours-only estimate when no formatter could exist to build a
 *  local-time string at all. */
export function retryLineHoursFallback(n: number): string {
  return n === 1 ? 'Try again in about 1 hour.' : `Try again in about ${formatCount(n)} hours.`;
}

/** The window had already ended by the moment this line was read: naming a bucket ("in about 0
 *  seconds") would just be a stale estimate restated, so this names no number at all. */
export function retryLineElapsed(): string {
  return 'Try again shortly.';
}

/** Later the same local day: "Try again after 4:30 PM.". `time` is already formatted by the
 *  caller's injected formatter (`formatClockTime`). */
export function retryLineSameDay(time: string): string {
  return `Try again after ${time}.`;
}

/** Beyond the same local day: "Try again tomorrow after 9:00 AM.". */
export function retryLineTomorrow(time: string): string {
  return `Try again tomorrow after ${time}.`;
}
