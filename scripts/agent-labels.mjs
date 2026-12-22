#!/usr/bin/env node
// Manage the agent-ops label taxonomy (docs/agent-ops/labels.json).
//
//   node scripts/agent-labels.mjs ensure [--dry-run]
//   node scripts/agent-labels.mjs check
//   node scripts/agent-labels.mjs list
//
// `ensure` creates missing labels and updates drifted color/description with
// `gh label create --force`. `check` is read-only and exits non-zero when the
// repository is missing labels or has drifted definitions.

import { parseArgs, loadConfig, loadTaxonomy, printJson, fail } from './agent-lib/runtime.mjs';
import { ghJson, resolveRepo, ensureTaxonomy } from './agent-lib/github.mjs';
import { flattenTaxonomy, diffLabels } from './agent-lib/labels-core.mjs';

const USAGE = `Usage: node scripts/agent-labels.mjs <command> [options]

Commands:
  ensure             Create missing labels / update drifted color+description (idempotent)
  check              Read-only: exit 1 when labels are missing or drifted
  list               Print the local label taxonomy (no network)

Options:
  --repo <owner/name>  Repository (default: docs/agent-ops/config.json repository)
  --dry-run            ensure: show what would change without calling gh
  --json               Machine-readable output
  --help               Show this help
`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  if (!command || args.help) {
    process.stdout.write(USAGE);
    return;
  }
  const config = loadConfig();
  const taxonomy = loadTaxonomy();
  const repo = resolveRepo(args.repo, config);

  if (command === 'list') {
    const labels = flattenTaxonomy(taxonomy);
    if (args.json) {
      printJson(labels);
    } else {
      for (const label of labels) {
        process.stdout.write(`${label.name.padEnd(28)} #${label.color}  ${label.description}\n`);
      }
    }
    return;
  }

  if (command === 'ensure') {
    const dryRun = args['dry-run'] === true;
    const result = ensureTaxonomy(repo, taxonomy, { dryRun });
    if (args.json) {
      printJson({ repo, dryRun, created: result.changed.map((label) => label.name), ...result.diff });
      return;
    }
    process.stdout.write(`Label taxonomy for ${repo}: ${result.diff.ok.length} up to date, ${result.diff.missing.length} missing, ${result.diff.outdated.length} drifted.\n`);
    for (const label of result.changed) {
      process.stdout.write(`  ${dryRun ? 'would ensure' : 'ensured'} ${label.name}\n`);
    }
    if (result.changed.length === 0) process.stdout.write('Nothing to do.\n');
    return;
  }

  if (command === 'check') {
    const existing = ghJson(['label', 'list', '--repo', repo, '--limit', '200', '--json', 'name,color,description']) ?? [];
    const diff = diffLabels(taxonomy, existing);
    if (args.json) {
      printJson({ repo, missing: diff.missing.map((label) => label.name), outdated: diff.outdated });
    } else {
      process.stdout.write(`Label taxonomy for ${repo}: ${diff.ok.length} up to date, ${diff.missing.length} missing, ${diff.outdated.length} drifted.\n`);
      for (const label of diff.missing) process.stdout.write(`  MISSING ${label.name}\n`);
      for (const entry of diff.outdated) process.stdout.write(`  DRIFT   ${entry.label.name} (${entry.differences.join(', ')})\n`);
    }
    if (diff.missing.length > 0 || diff.outdated.length > 0) {
      process.stderr.write('Run `node scripts/agent-labels.mjs ensure` to reconcile.\n');
      process.exitCode = 1;
    }
    return;
  }

  fail(`Unknown command: ${command}\n\n${USAGE}`);
}

main().catch((error) => {
  process.stderr.write(`error: ${error.message}\n`);
  process.exit(1);
});
