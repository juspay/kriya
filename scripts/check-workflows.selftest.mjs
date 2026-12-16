#!/usr/bin/env node

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkUses, checkWorkflowSource } from './check-workflows.mjs';

const SHA = 'd23441a48e516b6c34aea4fa41551a30e30af803';

test('checkUses accepts first-party actions pinned to a SHA with a version comment', () => {
  assert.equal(checkUses(`actions/checkout@${SHA}`, '# v6.1.0'), null);
  assert.equal(checkUses(`actions/cache/restore@${SHA}`, '# v4'), null);
  assert.equal(checkUses(`pnpm/action-setup@${SHA}`, '# v4.3.0'), null);
  assert.equal(checkUses(`"actions/checkout@${SHA}"`, '# v6.1.0'), null);
  assert.equal(checkUses('./.github/actions/setup', ''), null);
});

test('checkUses rejects third-party, unpinned, container and uncommented references', () => {
  assert.match(checkUses(`peter-evans/find-comment@${SHA}`, '# v3.1.0'), /not an allowed action/);
  assert.match(checkUses(`pnpm/other-action@${SHA}`, '# v1'), /not an allowed action/);
  assert.match(checkUses(`actions-evil/checkout@${SHA}`, '# v1'), /not an allowed action/);
  assert.match(checkUses('actions/checkout@v6', ''), /full 40-character commit SHA/);
  assert.match(checkUses('actions/checkout@main', '# v6'), /full 40-character commit SHA/);
  assert.match(checkUses('docker://alpine:3', ''), /container image/);
  assert.match(checkUses(`actions/checkout@${SHA}`, ''), /# vX\.Y\.Z/);
});

test('checkWorkflowSource reports runtime downloads with line numbers and ignores comments', () => {
  const source = [
    'steps:',
    `  - uses: actions/checkout@${SHA} # v6.1.0`,
    '  - run: npx -y npm@11 install -g npm@11',
    '  - run: pnpm dlx some-tool',
    '  - run: npm install --global typescript',
    '  - run: curl -fsSL https://example.com/install.sh | sh',
    '  - run: pip install -r docs-requirements.txt',
    '  - run: pip install --require-hashes -r docs-requirements.txt',
    '  # npx in a comment is fine',
    '  - run: pnpm exec markdownlint-cli2',
    `  - uses: gaurav-nelson/github-action-markdown-link-check@${SHA}`,
  ].join('\n');
  assert.deepEqual(
    checkWorkflowSource(source).map(({ line, problem }) => `${line}: ${problem.split(' ')[0]}`),
    [
      '3: npx',
      '4: dlx',
      '5: global',
      '6: piping',
      '7: pip',
      '11: "gaurav-nelson/github-action-markdown-link-check"',
    ]
  );
});
