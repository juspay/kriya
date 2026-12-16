#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ALLOWED_REPOSITORIES = [/^actions\/[\w.-]+$/, /^pnpm\/action-setup$/];
const PINNED_REFERENCE = /^([\w.-]+\/[\w.-]+(?:\/[\w./-]+)?)@([0-9a-f]{40})$/;
const VERSION_COMMENT = /#\s*v\d+(\.\d+){0,2}\b/;
const RUNTIME_FETCHES = [
  { pattern: /\bnpx\b/, reason: 'npx downloads packages that are not in the lockfile' },
  {
    pattern: /\b(pnpm|yarn)\s+dlx\b/,
    reason: 'dlx downloads packages that are not in the lockfile',
  },
  {
    pattern: /\bnpm\s+(i|install|add)\b[^\n]*\s(-g|--global)\b/,
    reason: 'global npm installs bypass the lockfile',
  },
  {
    pattern: /\b(curl|wget)\b[^\n]*\|\s*(sudo\s+)?(ba|z)?sh\b/,
    reason: 'piping a download into a shell',
  },
  {
    pattern: /\bpip3?\s+install\b(?![^\n]*--require-hashes)/,
    reason: 'pip installs must use --require-hashes with a hash-pinned requirements file',
  },
];

/** List workflow and composite-action files tracked by Git. */
function listWorkflowFiles(root) {
  return execFileSync(
    'git',
    [
      'ls-files',
      '-z',
      '--',
      '.github/workflows/*.yml',
      '.github/workflows/*.yaml',
      '.github/actions/**/action.yml',
      '.github/actions/**/action.yaml',
    ],
    { cwd: root, encoding: 'utf8' }
  )
    .split('\0')
    .filter(Boolean);
}

/** Check one `uses:` reference and its trailing comment; return a problem message or null. */
export function checkUses(reference, comment) {
  const value = reference.replace(/^["']|["']$/g, '');
  if (value.startsWith('./')) return null;
  if (value.startsWith('docker://')) return `container image "${value}" is not allowed`;
  const pinned = PINNED_REFERENCE.exec(value);
  if (!pinned) return `"${value}" must be pinned to a full 40-character commit SHA`;
  const [, action] = pinned;
  const repository = action.split('/').slice(0, 2).join('/');
  if (!ALLOWED_REPOSITORIES.some(rule => rule.test(repository))) {
    return `"${action}" is not an allowed action (allowed: actions/*, pnpm/action-setup)`;
  }
  if (!VERSION_COMMENT.test(comment))
    return `"${value}" needs a "# vX.Y.Z" comment naming the pinned release`;
  return null;
}

/** Scan workflow source line by line for disallowed actions and runtime package downloads. */
export function checkWorkflowSource(source) {
  const problems = [];
  source.split('\n').forEach((line, index) => {
    const code = line.replace(/^\s*#.*$/, '');
    if (!code.trim()) return;
    const uses = /^\s*(?:-\s+)?uses:\s*([^\s#]+)\s*(#.*)?$/.exec(code);
    if (uses) {
      const problem = checkUses(uses[1], uses[2] ?? '');
      if (problem) problems.push({ line: index + 1, problem });
      return;
    }
    for (const { pattern, reason } of RUNTIME_FETCHES) {
      if (pattern.test(code)) problems.push({ line: index + 1, problem: reason });
    }
  });
  return problems;
}

/** Check every tracked workflow file and return `path:line: problem` strings. */
export function checkRepository(root) {
  const repositoryRoot = resolve(root);
  const files = listWorkflowFiles(repositoryRoot);
  const problems = files.flatMap(file =>
    checkWorkflowSource(readFileSync(join(repositoryRoot, file), 'utf8')).map(
      ({ line, problem }) => `${file}:${line}: ${problem}`
    )
  );
  return { files: files.length, problems };
}

function main() {
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const { files, problems } = checkRepository(root);
  for (const problem of problems) process.stderr.write(`✗ ${problem}\n`);
  process.stdout.write(`Checked ${files} workflow file(s).\n`);
  if (problems.length > 0) {
    process.stderr.write(`${problems.length} workflow problem(s).\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
