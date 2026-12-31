/** Runs the release-tooling suites; each exports `run()` and uses checks/test/harness.ts. */

import { run as runNativeConfig } from './native-config.suite';
import { run as runHermesEntry } from './hermes-entry.suite';
import { run as runIosProject } from './ios-project.suite';
import { run as runIosSeams } from './ios-seams.suite';
import { run as runAndroidProject } from './android-project.suite';
import { run as runAssets } from './assets.suite';
import { run as runStoreListing } from './store-listing.suite';
import { run as runReleaseCli } from './release-cli.suite';
import { run as runDomainLockstep } from './domain-lockstep.suite';
import { run as runNativeNetworkDeny } from './native-network-deny.suite';
import { run as runWebviewMainFrame } from './webview-main-frame.suite';
import { run as runWebviewEgress } from './webview-egress.suite';
import { run as runSecureRandom } from './secure-random.suite';
import { run as runDisclosure } from './disclosure.suite';
import { run as runSourceMaps } from './source-maps.suite';
import { run as runUpgradeCheck } from './upgrade-check.suite';
import { run as runAndroidDevScript } from './android-dev-script.suite';
import { run as runStorageDump } from './storage-dump.suite';

export async function runReleaseSuites(): Promise<void> {
  await runNativeConfig();
  await runHermesEntry();
  await runIosProject();
  await runIosSeams();
  await runAndroidProject();
  await runAssets();
  await runStoreListing();
  await runReleaseCli();
  await runDomainLockstep();
  await runNativeNetworkDeny();
  await runWebviewMainFrame();
  await runWebviewEgress();
  await runSecureRandom();
  await runDisclosure();
  await runSourceMaps();
  await runUpgradeCheck();
  await runAndroidDevScript();
  await runStorageDump();
}
