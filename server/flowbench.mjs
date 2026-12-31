import { build } from 'esbuild';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { serverBundleTarget } from './build.mjs';
import { nodeTarget } from '../scripts/lib/node-major.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, 'src', 'flowbench', 'drive.ts');
const bundle = serverBundleTarget('flowbench-driver', here);

await build({
  entryPoints: [entry],
  ...bundle,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: nodeTarget(),
  logLevel: 'warning',
});

let exitCode = 2;
try {
  const drive = await import(pathToFileURL(bundle.outfile));
  const args = drive.parseArgs(process.argv.slice(2));
  const report = await drive.runFlowBenchmark(args);
  if (args.jsonPath) drive.writeJsonReport(report, args.jsonPath);
  process.stdout.write(drive.formatMarkdownReport(report));
  exitCode = report.summary.failures + report.summary.providerUnavailable === 0 ? 0 : 1;
} catch (error) {
  console.error(`flowbench.mjs: ${error instanceof Error ? error.message : String(error)}`);
  exitCode = 2;
}
process.exit(exitCode);
