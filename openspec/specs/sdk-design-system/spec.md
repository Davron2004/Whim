# sdk-design-system Specification

## Purpose
TBD - created by archiving change sdk-design-system. Update Purpose after archive.
## Requirements
### Requirement: Components resolve semantic tokens through the active theme

SDK components SHALL accept only semantic tokens (colour roles, space, radius, text sizes) and resolve them through the active host-supplied theme, falling back to the built-in default theme whenever no theme (or an invalid one) is present.

The built-in default theme SHALL be the light scheme of the shared token module (`src/design/tokens.ts`) with the `slate` tint. There is no theme catalogue: no preset set, no accent set, no shape variants, and no user picker. Because every consumer resolves roles rather than values, a bundle built before this change SHALL re-render under the new values, in the phone's scheme and the app's assigned tint, with no rebuild, no per-app palette pinning, and no code change of its own.

#### Scenario: A themed launch restyles token consumers

- **WHEN** the host supplies a valid theme at delivery and a bundle renders a component with `color="primary"`
- **THEN** the rendered value SHALL be the readable text form of the theme's tint for its scheme, not a hard-coded constant

#### Scenario: No theme means defaults, never breakage

- **WHEN** a bundle runs with no theme supplied (baked delivery, invariant scenario pages, dev probes)
- **THEN** every token SHALL resolve to the default light theme and rendering SHALL be unaffected

#### Scenario: A pre-existing app re-skins with no migration

- **WHEN** a mini-app built against the v2 tokens is launched after this change on a phone in dark mode
- **THEN** it SHALL render in the dark scheme with its assigned tint purely through token resolution, and no per-app palette record or migration step SHALL exist in the delivery path

### Requirement: The host-supplied theme is inert, sanitized data

The theme crossing the host→iframe boundary SHALL be pure data: the resolved colour roles (including `sheet`, `sheet-group` and `thumb`), `scheme` (`'light'` or `'dark'`), `tint` (one of the ten tint names), `fontScale` (a number), `reduceMotion` and `increaseContrast` (booleans) and `platform` (`'ios'` or `'android'`). The SDK SHALL sanitize it field by field before use: colours against the hex pattern, `scheme`, `tint` and `platform` against their closed sets, `fontScale` clamped to 0.85–2.0, booleans by type; every invalid or missing field SHALL take its default (`light`, `slate`, 1, false, false, `android`) and the sanitizer SHALL NOT throw. The SDK SHALL read the theme once at mount; a change of the phone's settings SHALL apply at the app's next open.

#### Scenario: A malformed theme cannot corrupt rendering

- **WHEN** the theme global contains a non-hex colour, `scheme: 'sepia'`, `tint: 'chartreuse'` and `fontScale: 9`
- **THEN** the SDK SHALL use the default colour, `light`, `slate` and 2.0 respectively, and SHALL NOT throw

#### Scenario: Theme delivery adds no capability

- **WHEN** the extended theme rides the existing init frame
- **THEN** no new message kind, CSP directive, resolver entry, or bridge capability SHALL exist in the diff, and the sandbox-isolation invariants SHALL pass unmodified

#### Scenario: The chrome inset stays out of the theme

- **WHEN** the host delivers a theme together with `chromeInsetBottom`
- **THEN** the sanitized theme the bundle can read SHALL NOT contain `chromeInsetBottom`

### Requirement: The component kit renders under the unchanged containment contract

Every SDK component, including the additions of this change (`Icon`, `Stepper`, `DateInput`, `Picker`, `toast`, the `Screen` header), SHALL render via the existing React-to-DOM path with inline token-resolved styles and inline SVG only, SHALL expose no DOM concept, style, class, hex or pixel value in its props, and SHALL give each children-style `List` child wrapper unique React identity even when primitive child values repeat.

#### Scenario: The gallery app runs contained

- **WHEN** the style-gallery fixture (which uses every component) is built and delivered
- **THEN** it SHALL render through the standard loader path with the invariant suites green and no widening of any containment leg

#### Scenario: Native control chrome stays suppressed

- **WHEN** an input-bearing component (TextInput, Slider, Checkbox, DateInput, Picker) renders
- **THEN** stray native artifacts SHALL be suppressed purely via SDK styles, never via sandbox or CSP changes

#### Scenario: Repeated list primitives render without key collisions

- **WHEN** a children-style `List` receives two child strings or numbers with the same value
- **THEN** its wrappers SHALL retain unique React keys and rendering SHALL emit no duplicate-key diagnostic

### Requirement: A finger that drags does not tap
A touch that has moved more than 10 px from where it landed SHALL be a drag and not a tap, on both platforms and for everything a mini-app shows, a `Modal`'s content and scrim included: the press feedback lets go and does not come back, a held `Stepper` stops repeating, and neither a click nor a step follows. A touch that stays within 10 px SHALL tap. An activation no touch made (a mouse, a keyboard, a screen reader) SHALL always land. What follows the finger itself (a `Slider`, a `Switch`'s knob, a `Modal`'s own drag, a scroll) and text selection SHALL keep working. A render that replaces what the finger landed on SHALL change none of this.

#### Scenario: A short swipe on a button
- **WHEN** a person puts a finger on a button in an app that fits the phone, moves it 15 px any way and lifts it, even back where it landed
- **THEN** the button lets go and nothing is pressed

#### Scenario: A finger that trembles
- **WHEN** the finger moves 8 px between landing and lifting
- **THEN** the button is pressed

#### Scenario: A short swipe on a sheet
- **WHEN** the same short swipe is made on a button in an open `Modal`, or on its scrim
- **THEN** nothing is pressed and the sheet stays open

#### Scenario: Scrolling from a stepper
- **WHEN** a person puts a finger on a `Stepper`'s plus and scrolls the page with it
- **THEN** the value stays; a tap there steps once as it ends, and holding for 400 ms steps and then repeats at 8 a second until the finger lifts

#### Scenario: Right after a drag
- **WHEN** a person taps, or a screen reader or a keyboard activates a control, right after a drag
- **THEN** the control acts

### Requirement: A switch's knob slides under a finger
A `Switch` SHALL be set by sliding its knob as well as by a tap, on both platforms: past the slop, a finger that goes sideways from the track SHALL carry the knob along it, and letting go SHALL set the side the knob is nearer to, or the one a flick goes to. `onChange` SHALL be called once, at the release, and only when the side is another one; the knob SHALL then spring to that side, at once under Reduce Motion. A finger that goes up or down from it SHALL scroll the page and change nothing.

#### Scenario: Slid past the middle
- **WHEN** a person slides the knob of a switch that is off past the middle of its track and lets go
- **THEN** `onChange` is called with `true` once, as the finger lifts, and the knob goes on to its end

#### Scenario: Let go too soon, or refused
- **WHEN** the finger rests and lets go before the middle, or the app still keeps the old `value` after the wait
- **THEN** the knob springs back

#### Scenario: Scrolling from a switch
- **WHEN** the finger that lands on the track goes up or down
- **THEN** the page scrolls and the switch stays as it was

### Requirement: A switch waits for the app where it was sent
A `Switch` set by a tap, a key or a slide SHALL show the side asked for at once, knob and colours, and stay there while the app answers; if `value` has not changed after 600 ms it SHALL spring back to the side `value` names. A tap or slide during the wait SHALL start from the side last asked for, and `onChange` SHALL be called once for each change of side. `aria-checked` SHALL always be the app's `value`, and nothing of the wait SHALL be visible to the app.

#### Scenario: An app that saves first
- **WHEN** the app sets its state 150 ms after `onChange`
- **THEN** the knob has gone to its side and its colour with it, and never moves back

#### Scenario: On, then off before the app answers
- **WHEN** a person turns a switch on and off again before the app has answered the first
- **THEN** `onChange` is called with `true` and then `false`, and the switch ends off without going on again

#### Scenario: The app takes its change back
- **WHEN** the app sets `value` as asked and then back
- **THEN** the knob follows `value` at once

### Requirement: Interactive components surface state only through declared callbacks

Every interactive component SHALL report user interaction exclusively through its declared `onChange`/`onPress`-style props and the existing ui-event telemetry, holding no ambient authority.

#### Scenario: A toggle round-trips through its callback

- **WHEN** the user flips a Switch bound to app state via `onChange`
- **THEN** the app SHALL observe exactly one callback with the new boolean and no other channel SHALL carry the interaction

### Requirement: Loading skeletons derive their geometry from exported component constants

A component whose loading state is drawn SHALL export the size constants that determine its geometry, and its skeleton SHALL import them rather than restating any value. A skeleton SHALL animate with `breathe` and no other motion.

A skeleton SHALL be shown only when the thing is genuinely coming **and** its shape is already known. It SHALL NOT be used for an empty result or for a state that may never fill. Where a count is known, the skeleton SHALL use that exact count and exact geometry; where rows stream in, the placeholder rows SHALL use varying widths, because identical bars read as a progress bar.

#### Scenario: No layout jump on load

- **WHEN** a skeleton is replaced by the real component it stands in for
- **THEN** the occupied geometry SHALL be identical, because both resolved the same exported constants

#### Scenario: Skeletons are not used for emptiness

- **WHEN** a surface has no content and none is being fetched
- **THEN** an empty-state affordance SHALL be shown, never a skeleton

### Requirement: One token module is the single source of design values

Every design value (colour roles per scheme, ember, status, tints, type scale, spacing, radii, shadows, springs, timings and layout constants) SHALL be defined once in `src/design/tokens.ts`, a pure-data module with no React Native or DOM import, and the shell, the SDK theme and the runtime page SHALL import it. The token tables in `docs/design/system.md`, the token block in `docs/design/mockups/index.html` and the palette proof's input SHALL be generated from it, and a fast-gate check SHALL fail when any of them drifts.

#### Scenario: A hand-edited doc table fails the gate

- **WHEN** someone changes `text-2`'s light value in `system.md` without changing the module
- **THEN** the token parity check SHALL fail, naming the table and both values

#### Scenario: No second source

- **WHEN** `src/host/**` and `src/sdk/**` are scanned for colour hex literals and spring configs outside the token module
- **THEN** none SHALL be found, apart from documented exemptions listed in the check

### Requirement: Colour roles exist in light and dark with reserved status hues

The token module SHALL define every colour role of `system.md` §2.1–2.3 in a light and a dark value, and the three status hues (`positive`, `danger`, `warning`) and the ember SHALL be reserved: no tint and no other role SHALL equal or approach them. Every text role SHALL reach at least 4.5:1 on the surfaces it is specified for and `border` at least 3:1 on `surface`, in both schemes, checked by the gate.

#### Scenario: Contrast floors are enforced

- **WHEN** the contrast check computes every specified text pair in both schemes
- **THEN** every pair SHALL meet its floor, and lowering `text-2` below 4.5:1 on `fill` SHALL fail the check

#### Scenario: Danger never fills a button

- **WHEN** an SDK `Button variant="danger"` renders in either scheme
- **THEN** its background SHALL be `danger-soft` with a `danger-text` label, never the `danger` fill

### Requirement: Ten named app tints with a proven palette

The token module SHALL define exactly ten tints, `slate`, `stone`, `ocean`, `blue`, `indigo`, `violet`, `purple`, `orchid`, `berry` and `rose`, each with a light and a dark value as in `system.md` §2.4. The palette proof SHALL show every tint at least 20 ΔE2000 from every status form and the ember in normal vision and at least 10 under deutan, protan and tritan simulation, and the WCAG floors of §2.4; changing a tint SHALL require rerunning the proof.

#### Scenario: The proof reads the module

- **WHEN** `palette-check.py` runs
- **THEN** it SHALL read the tint values generated from the token module and print every table with all floors met

### Requirement: The system font carries the whole type system

Text in the shell SHALL use the platform system font and text in apps SHALL use `system-ui`, on the type scale of `system.md` §2.7 with its size-specific tracking; on iOS the shell SHALL leave out the scale's positive tracking, since the system font already opens small sizes. No custom font file SHALL ship in the app, and Instrument Sans, IBM Plex Mono, Newsreader and Space Grotesk SHALL NOT appear in shell or SDK source. Counting numbers SHALL use tabular figures. Inside apps nothing SHALL render below 13 px before `fontScale`.

#### Scenario: The retired faces are gone

- **WHEN** `src/`, `android/app/src/main/assets/` and the iOS project are searched for the retired face names and `.ttf` files
- **THEN** none SHALL be found

#### Scenario: Small text on an iPhone is not opened twice

- **WHEN** a shell caption renders on iOS and on Android
- **THEN** its letter-spacing SHALL be 0 on iOS and the scale's positive value on Android, and a `title1` SHALL carry its negative tracking on both

#### Scenario: SDK caption is the in-app floor

- **WHEN** `Text size="caption"` renders with `fontScale` 1
- **THEN** its font size SHALL be 13 px with an 18 px line height

### Requirement: An app names its tint and glyph, and every name resolves

`defineApp` SHALL accept `tint` (a tint name or up to three ranked names) and `icon` (a string), both static literals extracted like `capabilities`. One shared resolver SHALL map a tint name through the alias map of `system.md` §2.4 and an icon name through the glyph alias map and keyword table of §3.1; an unknown tint SHALL fall back to the tint at (hash of the app id) mod 10 and an unknown glyph to the keyword match or `circle`, each with a build diagnostic. No name SHALL fail a build, cost a repair turn, or render blank.

#### Scenario: A legacy icon name resolves

- **WHEN** an app declares `icon: 'home'`
- **THEN** the tile SHALL show `house` and the build SHALL record an alias diagnostic, not an error

#### Scenario: An unknown tint is deterministic

- **WHEN** two builds of the same app id declare `tint: 'chartreuse'`
- **THEN** both SHALL resolve to the same tint and record a fallback diagnostic

### Requirement: One vendored icon set draws every icon

Every icon in the shell and the SDK SHALL come from one vendored Lucide subset (`lucide-static@0.460.0`, attribution kept) stored as path data: the 147-glyph set offered to the generator, the chrome set the components draw, and `circle` for fallback only. The shell SHALL draw them with `react-native-svg` and the SDK as inline SVG. No icon SHALL be a typed character or emoji.

#### Scenario: Icon renders inside the sandbox

- **WHEN** an app renders `<Icon name="timer" />`
- **THEN** an inline SVG with the vendored path SHALL render, with no network request and no CSP change

### Requirement: SDK components follow the system's defaults

SDK components SHALL take their sizes, radii, colours and states from `system.md` §7.2: capsule buttons 52 high; `Text` `color` limited to `text`, `text-muted`, `primary`, `positive`, `danger`, `warning`, each resolving to its readable text form; `Row` defaulting to `align="center"` and `justify="start"`; `Card` and `List` on `sheet-group` inside a `Modal`; status `Badge` tones carrying their icon; disabled shown as `fill` with `text-3`, never by opacity. Every control SHALL reach a 44 px (iOS) or 48 px (Android) target with real padding. Type tokens SHALL multiply by `fontScale`; from 1.35, a `Button` SHALL take a whole line of its `Row` or two-column `Grid`, so paired buttons stack, while a `Grid` of three or more columns SHALL keep them at every text size, and a `SegmentedControl` SHALL lay its options out one per line, its thumb moving vertically. A `Row` SHALL never put an `Icon` on a line of its own above the `Text` or `Stack` that follows it. A `Stepper`'s capsule SHALL grow with its value.

#### Scenario: Buttons in a Grid stack at large text

- **WHEN** two `Button`s render in a `Grid` with `columns={2}` and `fontScale: 1.35`
- **THEN** they SHALL sit one above the other, each as wide as the grid, and a `Grid` without buttons SHALL keep its columns

#### Scenario: A keypad keeps its columns

- **WHEN** 16 `Button`s render in a `Grid` with `columns={4}` and `fontScale: 2` on a 360 px wide phone
- **THEN** they SHALL sit in four rows of four, each at least 48 px wide and high with its label inside it

#### Scenario: Long segment labels at large text

- **WHEN** a `SegmentedControl` with the options Morning, Afternoon and Evening renders on a 360 px wide screen with `fontScale: 2`
- **THEN** each option SHALL take a line of its own, at least one target high, and no label SHALL reach outside its option

#### Scenario: Words wrap beside their icon

- **WHEN** a `Row` of an `Icon` and a `Text` too long for the rest of the line renders with `fontScale: 2`
- **THEN** the text SHALL wrap beside the icon, inside the row

#### Scenario: A word too long for a line

- **WHEN** an app shows a link or any text with no space, longer than the line, in a `Text`, any text of a `ListItem`, or the label of a field, `Switch`, `Checkbox`, `Stepper` or `Slider`
- **THEN** it SHALL break at the line's edge and go on under it, the page SHALL NOT scroll sideways, and a word that fits a line SHALL stay whole

#### Scenario: A list row whose texts do not fit side by side

- **WHEN** a `ListItem` titled Groceries with the `trailing` text "Due Friday 12 December, 18:30" renders on a 360 px wide phone, or any `ListItem` with `trailing` renders with `fontScale` 1.35 or more
- **THEN** the trailing text SHALL go under the title and subtitle, and no word of the title SHALL be broken to make room for it

#### Scenario: A stepper at large text

- **WHEN** a `Stepper` labelled Laps and one labelled Glasses of water today render on a 360 px wide phone with `fontScale: 2`
- **THEN** each value SHALL keep the capsule's fill above and below it, the first label SHALL sit beside its capsule and the second above it

#### Scenario: A control meets its target

- **WHEN** a `Checkbox` renders with `platform: 'android'`
- **THEN** its tappable row SHALL be at least 48 px high

#### Scenario: Increase Contrast outlines surfaces

- **WHEN** the theme carries `increaseContrast: true`
- **THEN** `Card` and `List` SHALL draw a 1 px `border` outline and `text-muted` SHALL resolve to `text`

### Requirement: The SDK adds components and deprecates without removing

The SDK SHALL add `Icon`, `Stepper`, `DateInput`, `Picker`, `toast(text)`, `Screen` `title` and `action`, `icon` on `Button`, `ListItem` and `EmptyState`, and `ProgressBar` `variant: 'ring'` and `label`, as specified in `system.md` §7.2. `Heading` and the `radius` prop of `Button` and `Card` SHALL keep working, `defineApp` SHALL keep accepting `tileColor` and ignore it, and all three SHALL be absent from `docs/sdk-reference.md`. No export SHALL be removed.

#### Scenario: An installed app using Heading still renders

- **WHEN** a bundle built before this change renders `<Heading size="title">`
- **THEN** it SHALL render as `Text size="title"` with no error

#### Scenario: Screen gives a header with automatic back

- **WHEN** an app with two screens navigates to the second and that screen has `title`
- **THEN** a header SHALL show a back control that calls `nav.back()`, and the root screen's header SHALL show none

### Requirement: Keyed lists animate and unkeyed lists stay still

`List` SHALL accept `items`, `keyBy` (a property name or a function) and `renderItem`. Rows of a keyed list that mount after the first render SHALL enter and rows that unmount SHALL leave with the motion of `system.md` M24; a children-style `List` SHALL NOT animate. Duplicate or index-shaped keys SHALL produce a development diagnostic and switch that list's motion off.

#### Scenario: Removing a keyed row animates that row

- **WHEN** an item is removed from a keyed list of three
- **THEN** only the removed row SHALL play the leave motion, and the other rows SHALL close the gap

#### Scenario: Index keys never animate the wrong row

- **WHEN** `keyBy` returns the array index
- **THEN** a diagnostic SHALL be recorded and the list SHALL update without enter or leave motion

### Requirement: SDK motion uses the shell's springs and honours Reduce Motion

The SDK SHALL play its motion with the springs of the token module, compiled at build time into CSS `linear()` easings and played through the Web Animations API, falling back to the nearest cubic-bezier when `CSS.supports('animation-timing-function', 'linear(0, 1)')` is false; retargetable motion (switch knob, segment and slider thumbs, sheet drag) SHALL run a `requestAnimationFrame` spring that keeps its velocity. With `reduceMotion: true` every component SHALL show the reduced form of `system.md` §4.5. The SDK SHALL expose no public motion API.

#### Scenario: Reduce Motion is honoured as a pair

- **WHEN** a `Modal` opens with `reduceMotion: false` and again with `reduceMotion: true`
- **THEN** the first SHALL produce a running slide animation and the second only a cross-fade

#### Scenario: A Modal is dragged by its whole top strip

- **WHEN** a finger goes down on the grabber of an open `Modal`, beside it, or on its title, and moves down
- **THEN** the sheet SHALL follow the finger, the same wherever on the strip it went down

#### Scenario: A Modal leaves with its content on it

- **WHEN** an app clears what a `Modal` shows in the same step that sets `visible` to `false`
- **THEN** the sheet SHALL leave with the title and content it last showed

### Requirement: SDK controls emit no haptics

No SDK component SHALL trigger a haptic. An app SHALL get haptics only through `cues.haptic`.

#### Scenario: A switch toggle is silent

- **WHEN** a `Switch` is toggled in an app with the `cues` capability
- **THEN** no `cues.haptic` syscall SHALL be made

### Requirement: The style gallery shows every component and variant

`fixtures/style-gallery.app.tsx` SHALL show every exported SDK component, every variant and every prop value of a closed set, the disabled, empty and error states, and every motion preset, split into screens by topic and written idiomatically (one filled button per screen, `danger` beside a `secondary`, keyed lists). A change that adds, changes or removes an SDK component SHALL update the gallery in the same change, and a fast-gate check SHALL fail when an exported component is missing from it.

#### Scenario: A new component without a gallery entry fails

- **WHEN** a component is exported from `vc-sdk` but not used in the style gallery
- **THEN** the gallery coverage check SHALL fail, naming the component

