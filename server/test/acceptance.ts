/**
 * Harness server + contract acceptance suite (harness-server-skeleton).
 * Run via `npm run server:test` (server/test/run.mjs type-checks both workspaces, bundles this with
 * esbuild, and runs it under Node). Each area lives in its own *.test.ts module; this file sequences
 * them and reports. Sections are added as chains lead (contract → server core → metering → wrapper).
 */
import { report } from './harness';
import { runContractTests } from './contract.suite';
import { runServerCoreTests } from './server-core.suite';
import { runMeteringTests } from './metering.suite';
import { runOpenRouterTests } from './openrouter.suite';
import { runPromptsTests } from './prompts.suite';
import { runMachineTests } from './machine.suite';
import { runSourceBlockTests } from './source-block.suite';
import { runStagesTests } from './stages.suite';
import { runRunStageTests } from './run-stage.suite';
import { runWireV2Tests } from './wire-v2.suite';
import { runLoggingTests } from './logging.suite';
import { runConfigTests } from './config.suite';
import { runLedgerTests } from './ledger.suite';
import { runResolverTests } from './resolver.suite';
import { runAdmissionTests } from './admission.suite';
import { runPolicyTests } from './policy.suite';
import { runReportsTests } from './reports.suite';
import { runAdminTests } from './admin.suite';
import { runAdminPurgeTests } from './admin-purge.suite';
import { runImportSqliteTests } from './import-sqlite.suite';
import { runMigrateWaitlistTests } from './migrate-waitlist.suite';
import { runDeviceRecordsTests } from './device-records.suite';
import { runRoutesUnaryTests } from './routes-unary.suite';
import { runRoutesGenerateTests } from './routes-generate.suite';
import { runDisconnectTests } from './disconnect.suite';
import { runProdBuildTests } from './prod-build.suite';
import { runDeployConfigTests } from './deploy-config.suite';
import { runFlowbenchTests } from './flowbench.suite';
import { runRequestEdgeTests } from './request-edge.suite';
import { runDiagnosticsTests } from './diagnostics.suite';
import { runWaitlistTests } from './waitlist.suite';
import { runBetaSignupTests } from './beta-signup.suite';
import { runBetaSiteTests } from './beta-site.suite';
import { runWireLevelTests } from './wire-level.suite';
import { runStoreConformanceTests } from './store-conformance.suite';
import { runDeviceTextTests } from './device-text.suite';
import { runProviderBreakerTests } from './provider-breaker.suite';
import { runCostGuardsTests } from './cost-guards.suite';
import { runStubStorageFixtureTests } from './stub-storage-fixture.suite';

runContractTests();
await runServerCoreTests();
await runMeteringTests();
await runOpenRouterTests();
await runPromptsTests();
await runMachineTests();
runSourceBlockTests();
await runStagesTests();
await runRunStageTests();
await runWireV2Tests();
await runLoggingTests();
runConfigTests();
await runLedgerTests();
await runResolverTests();
await runAdmissionTests();
await runPolicyTests();
await runReportsTests();
await runAdminTests();
await runAdminPurgeTests();
await runImportSqliteTests();
await runMigrateWaitlistTests();
await runDeviceRecordsTests();
await runRoutesUnaryTests();
await runRoutesGenerateTests();
await runDisconnectTests();
await runProdBuildTests();
await runDeployConfigTests();
await runFlowbenchTests();
await runRequestEdgeTests();
await runDiagnosticsTests();
await runWaitlistTests();
await runBetaSignupTests();
await runBetaSiteTests();
await runWireLevelTests();
await runStoreConformanceTests();
await runDeviceTextTests();
await runProviderBreakerTests();
await runCostGuardsTests();
await runStubStorageFixtureTests();

report();
