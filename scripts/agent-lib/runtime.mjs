// Shared CLI runtime helpers: argument parsing, repo paths and JSON file I/O.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const OPS_DIR = path.join(REPO_ROOT, 'docs', 'agent-ops');

// Minimal POSIX-ish flag parser: `--flag value`, `--flag=value`, boolean flags.
export function parseArgs(argv) {
  const args = { _: [] };
  const listFlags = new Set(['screen']);
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--') {
      args._.push(...argv.slice(index + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        const key = token.slice(2, eq);
        const value = token.slice(eq + 1);
        if (listFlags.has(key)) (args[key] ??= []).push(value);
        else args[key] = value;
        continue;
      }
      const key = token.slice(2);
      const next = argv[index + 1];
      const isFlag = next === undefined || next.startsWith('--');
      if (listFlags.has(key)) {
        if (isFlag) {
          args[key] ??= [];
        } else {
          (args[key] ??= []).push(...next.split(',').map((part) => part.trim()).filter(Boolean));
          index += 1;
        }
      } else if (isFlag) {
        args[key] = true;
      } else {
        args[key] = next;
        index += 1;
      }
      continue;
    }
    args._.push(token);
  }
  return args;
}

export function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}

export function loadConfig(root = REPO_ROOT) {
  return readJson(path.join(root, 'docs', 'agent-ops', 'config.json'));
}

export function loadTaxonomy(root = REPO_ROOT) {
  return readJson(path.join(root, 'docs', 'agent-ops', 'labels.json'));
}

export function loadBoard(root = REPO_ROOT, boardPathOverride = null) {
  const filePath = boardPathOverride ? path.resolve(boardPathOverride) : path.join(root, 'docs', 'agent-ops', 'board.json');
  return { board: readJson(filePath), filePath };
}

export function saveBoard(board, filePath) {
  writeJson(filePath, board);
}

export function loadIssueIndexMarkdown(root = REPO_ROOT) {
  return fs.readFileSync(path.join(root, 'ISSUE_INDEX.md'), 'utf8');
}

export function fail(message, code = 1) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

export function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

export function asInt(value, name) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer (got ${JSON.stringify(value)})`);
  }
  return parsed;
}

export function splitList(value) {
  if (value === undefined || value === null || value === true || value === '') return [];
  if (Array.isArray(value)) return value.flatMap((item) => String(item).split(',')).map((item) => item.trim()).filter(Boolean);
  return String(value).split(',').map((item) => item.trim()).filter(Boolean);
}
