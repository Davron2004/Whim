/**
 * static-check-pipeline — public entry (design D8, `handoff/contract.md`).
 *
 * Chain C wires the parse gate + import allowlist + forbidden-global walk (tasks 3.2–4.3).
 * The parse gate runs FIRST and ALONE (req "Parse gate runs first and alone") — on a syntax
 * error the report carries only `parse_error` diagnostics, no later pass runs. Chain D adds
 * the remaining table-driven passes (manifest/capabilities/screens/SDK-lint/schema) to the
 * `PASSES` array below; Chain E is responsible for the final ordering/purity/determinism
 * review (tasks 7.x) — this file stays a straight composition, no pass-internal state leaks
 * across `runStaticChecks` calls (every call parses fresh and starts a new diagnostics array).
 */

import type { AppliedSchema } from '../src/host/storage-engine/schema';
import type { StorageSurface } from './storage-surface';
import { CheckReport, Diagnostic } from './contract';
import { parseSource } from './internal/parse';
import { buildContext, Pass, type DeclaredField } from './internal/scope';
import { importAllowlistPass } from './passes/import-allowlist';
import { forbiddenGlobalsPass } from './passes/forbidden-globals';
import { manifestExtractionPass } from './passes/manifest-extraction';
import { capabilityDirectionsPass } from './passes/capabilities';
import { screenGraphPass } from './passes/screens';
import { sdkLintPass } from './passes/sdk-lint';
import { webviewFloorPass } from './passes/webview-floor';
import { schemaCheckPass } from './passes/schema-check';
import { storageContinuityPass } from './passes/storage-continuity';

// The storage-surface scanner is public but is NOT a pass: the edit turn's prompt context and
// the continuity check must read ONE extractor (generation-pipeline req "The storage-surface
// instruction and the drift check read one scanner"), and the server imports it from here.
export { scanStorageSurface } from './storage-surface';
export type { StorageSurface } from './storage-surface';
// The burned-id view the schema pass enforces; the server states its floor from the same function.
export { burnedSchema, declaredOnlyCollections, nextCollectionId } from './passes/schema-check';
export type { DeclaredField } from './internal/scope';

/** Passes that run once the source parses, in order. Manifest extraction runs before the
 *  passes that consume `ctx.manifest` (capabilities/screens/schema). */
const PASSES: readonly Pass[] = [
  importAllowlistPass,
  forbiddenGlobalsPass,
  manifestExtractionPass,
  capabilityDirectionsPass,
  screenGraphPass,
  sdkLintPass,
  webviewFloorPass,
  schemaCheckPass,
  storageContinuityPass,
];

/**
 * Runs the pipeline over one candidate source.
 *
 * `appliedSchema` and `previousSurface` are the two EDIT-TURN inputs: each is what the app the
 * candidate replaces already occupies (its physical schema, its named storage locations), and
 * each switches on the continuity rule that guards it (`schema_identity_drift` in the schema
 * pass, `storage_surface_drift`/`storage_surface_dynamic` in the continuity pass). Absent, a
 * candidate is a first generation and neither rule constrains it. `declaredFields` (an edit turn)
 * are burned ids no column holds yet: the schema pass counts them in the floor and fixes their
 * type, and still requires a default from a candidate that names one, except where `baseSchema` (the
 * schema of the version being changed) shows that no saved version can lack it.
 */
export function runStaticChecks(
  source: string,
  opts?: { appliedSchema?: AppliedSchema; declaredFields?: readonly DeclaredField[]; baseSchema?: unknown; previousSurface?: StorageSurface; filename?: string },
): CheckReport {
  const { sourceFile, diagnostics: parseDiagnostics } = parseSource(source, opts?.filename);
  if (parseDiagnostics.length > 0) {
    return { ok: false, diagnostics: parseDiagnostics };
  }

  const diagnostics: Diagnostic[] = [];
  const ctx = buildContext(source, sourceFile, (d) => diagnostics.push(d), opts?.appliedSchema, opts?.previousSurface, opts?.declaredFields, opts?.baseSchema);
  for (const pass of PASSES) pass(ctx);

  return { ok: diagnostics.length === 0, diagnostics, manifest: ctx.manifest };
}
