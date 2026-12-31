## Context

`attemptName` was left as the one place to plug a name in. The rewrite already returns the text the person approves, and no state is kept on the server between calls.

## Decisions

**D1. The rewrite proposes the name.** It is the first model call that knows what the app is, and its answer is on screen while the person reads. *Rejected:* a call of its own (more cost and another wait); taking the name from the pipeline's plan stage as a stream event (it arrives after the tile is on Home, so the tile would still rename itself).

**D2. One optional field each way, no new protocol level.** The level rises when an older client would not understand something. An unknown field on a known body is stripped by every client, the released one included, which then sends no name back and gets the generator's, as today. *Rejected:* level 3, which would also change when "needs a newer Whim" tiles clear.

**D3. One rule reads a name, on both sides.** `proposedNameFrom` makes one line of it, drops quotation marks and characters that draw nothing or turn the text around them, and refuses what is longer than 24 characters or has no letter or digit. The server uses it on the model's reply and on the request, the phone on the response and on what the person types. A name that fails is no name: it never refuses a request or costs a second model call. *Rejected:* cutting a long name, since half a name reads as a mistake; a `400` for a bad one, which would lose the person their app over its label.

**D4. The name is a row of the plan.** The page's rule is that a plan row can be tapped and changed, and there is nowhere else in Whim to rename an app, so the name is the first row and edits in place, as one line. It is plain text, not agent prose. Editing it does not switch the build to the hand-edited prompt: the name travels beside the prompt. *Rejected:* the name in the headline or a line of its own, which would be the one thing on the plan that can't be changed.

**D5. The harness guarantees the name, the prompt only asks.** The record is delivered under the requested name even when the source declares another, and the phone installs a new app under the name its tile had. *Rejected:* a diagnostic and a repair turn for a wrong `defineApp` name: a paid call for a label.

**D6. Two apps may have the same name.** They already may: a copy has its app's name, and generators repeat themselves. Apps are told apart by id everywhere. *Rejected:* numbering the new one, or sending the installed names to the server to avoid them, which would send more about the person than the request needs.

**D7. The safety check covers the name.** The person can type it, so it goes into the build's check with the prompt and the answers.

**D8. The output limits stay.** A name is about 10 tokens and the rewrite's limit has 2,000 to spare beside the text it repeats.

## Risks / Trade-offs

- A name written before the code can fit the finished app a little worse than one the generator would pick. The person sees it first and can change it.
- The rewrite prompt grew, so the plan rows could shift slightly. One benchmark run before the deploy shows it.
