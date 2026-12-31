/**
 * release-config — the launcher's one release-time constant surface (design D6; spec
 * release-config "One domain constant derives every Whim URL", "The consent version is declared
 * with the release configuration"). `WHIM_DOMAIN` is declared exactly once, here, and every Whim
 * URL is derived from it. No other launcher source may hold a literal of the domain or of a
 * derived URL — `test/release-config.suite.ts` scans for and fails on that.
 *
 * Before a domain was chosen this held `example.com`, IANA-reserved (RFC 2606), so an
 * unconfigured build could never reach anyone's real server. `WHIM_DOMAIN` here must stay in
 * lockstep with `WHIM_DOMAIN` in `release/whim-release.xcconfig` — the domain-lockstep suite
 * fails the gate if they drift (platform-release-readiness task 12.5).
 *
 * No React Native import — this module must load under the Node acceptance suite.
 */
import type { AppPlatform } from './app-info';

export const WHIM_DOMAIN = 'anycognition.ca';

const WEB_ORIGIN = `https://whim.${WHIM_DOMAIN}`;

export const RELEASE = Object.freeze({
  /** The compiled-in production generation server (release-config "The compiled-in server is
   *  used unless the user sets an override"). */
  serverUrl: `https://api.whim.${WHIM_DOMAIN}`,
  /** Bare host the app-link parser matches against, case-insensitively. */
  webHost: `whim.${WHIM_DOMAIN}`,
  webOrigin: WEB_ORIGIN,
  privacyPolicyUrl: `${WEB_ORIGIN}/privacy`,
  termsUrl: `${WEB_ORIGIN}/terms`,
  /** The French twins of the two legal pages (legal-surface-v2 design D6). Links read them only
   *  through `legal-language.ts`, keyed by the active legal language. */
  privacyPolicyUrlFr: `${WEB_ORIGIN}/fr/privacy`,
  termsUrlFr: `${WEB_ORIGIN}/fr/terms`,
  supportUrl: `${WEB_ORIGIN}/support`,
  /** Every app link is this base plus `encodeURIComponent(id)` (design D15). */
  appLinkBase: `${WEB_ORIGIN}/a/`,
});

/** Whim's own store records (request-envelope D5; spec app-update-gate "The store identifiers SHALL
 *  live in the release configuration"). The Play package is the native release app id —
 *  `checks/test/release/domain-lockstep.suite.ts` fails the gate if the two drift. */
export const STORE_IDS = Object.freeze({
  appStoreId: '6814891009',
  playPackage: 'com.anycognition.whim',
});

/** One platform's store listing: `store` opens the store app, `web` is the https listing the update
 *  screen falls back to when the store app can't open (emulators, simulators, no Play Store). */
export interface StoreListing {
  readonly store: string;
  readonly web: string;
}

/** An Android package's Google Play listing. */
export function playListing(packageName: string): StoreListing {
  return Object.freeze({
    store: `market://details?id=${packageName}`,
    web: `https://play.google.com/store/apps/details?id=${packageName}`,
  });
}

export const STORE_LISTINGS: Readonly<Record<AppPlatform, StoreListing>> = Object.freeze({
  ios: Object.freeze({
    store: `itms-apps://apps.apple.com/app/id${STORE_IDS.appStoreId}`,
    web: `https://apps.apple.com/app/id${STORE_IDS.appStoreId}`,
  }),
  android: playListing(STORE_IDS.playPackage),
});

/**
 * The AI-data consent version this build asks for (design D4). The only place this value is
 * written — `ai-consent.ts#consentStatus` compares a stored grant's `version` against it, and
 * nothing else compares against a different value. It moves only under the re-consent rule
 * (spec ai-data-consent "The consent version changes only when the disclosure manifest widens"):
 * it equals the highest version in `contract/src/disclosure-manifest.ts`, and the disclosure
 * release check (gate, release preflight, deploy) refuses anything else.
 */
export const AI_CONSENT_VERSION = 2;

/**
 * The terms-of-use version this build asks users to accept (legal-surface-v2 design D5; spec
 * terms-acceptance "Terms acceptance is versioned apart from consent"). The only place this value
 * is written — `terms-acceptance.ts#termsStatus` compares a stored acceptance's `version` against
 * it. It moves independently of `AI_CONSENT_VERSION`: a terms bump never re-asks for consent, and a
 * consent bump never re-shows the terms.
 */
export const TERMS_VERSION = 1;
