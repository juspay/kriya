#!/usr/bin/env node

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkRepository, collectAnchors, extractLinks, slugify } from './check-links.mjs';

const CHECKER_PATH = fileURLToPath(new URL('./check-links.mjs', import.meta.url));
const GIT_ENV = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))
  ),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
};

/** Build a temporary Git repository from a path → content map, track every file, and clean up afterwards. */
function withRepository(files, check) {
  const repository = mkdtempSync(join(tmpdir(), 'check-links-selftest-'));
  try {
    execFileSync('git', ['init', '--quiet'], { cwd: repository, env: GIT_ENV });
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repository, path)), { recursive: true });
      writeFileSync(join(repository, path), content);
    }
    execFileSync('git', ['add', '--all'], { cwd: repository, env: GIT_ENV });
    check(repository);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
}

test('slugify follows GitHub heading anchor rules', () => {
  assert.equal(slugify('Hello, World!'), 'hello-world');
  assert.equal(slugify('`createTask()` API'), 'createtask-api');
  assert.equal(slugify('[Linked](https://example.com) heading'), 'linked-heading');
  assert.equal(slugify('snake_case and-dash'), 'snake_case-and-dash');
  assert.equal(slugify('Rocket 🚀 Launch'), 'rocket--launch');
  assert.equal(slugify('Custom {#explicit-id}'), 'custom');
});

test('collectAnchors numbers duplicate headings and keeps explicit ids', () => {
  const anchors = collectAnchors(
    [
      '# Setup',
      '## Setup',
      '### Options {#opts}',
      '<a id="manual"></a>',
      '```',
      '# Not a heading',
      '```',
    ].join('\n')
  );
  assert.deepEqual([...anchors].sort(), ['manual', 'options', 'opts', 'setup', 'setup-1']);
});

test('extractLinks finds every link form and ignores code', () => {
  const source = [
    'See [guide](docs/guide.md#install "Title") and ![logo](img/logo.png).',
    '[ref]: ../other.md',
    'Autolink <https://example.com/a> and <a href="page.md">html</a>.',
    'Inline `[skip](skipped.md)` stays ignored.',
    '```md',
    '[skip](also-skipped.md)',
    '```',
    '<!-- [skip](commented.md) -->',
    '[spaced](<path with spaces.md>)',
  ].join('\n');
  assert.deepEqual(
    extractLinks(source).map(({ target, line }) => `${line}:${target}`),
    [
      '1:docs/guide.md#install',
      '1:img/logo.png',
      '2:../other.md',
      '3:https://example.com/a',
      '3:page.md',
      '9:path with spaces.md',
    ]
  );
});

test('checkRepository accepts valid links and collects external URLs without fetching them', () => {
  withRepository(
    {
      'README.md':
        '[Docs](docs/index.md#getting-started) [Root](/README.md) [Dir](docs/) [Web](https://example.com)\n',
      'docs/index.md': '# Getting Started\n[Back](../README.md) [Self](#getting-started)\n',
    },
    repository => {
      const report = checkRepository(repository);
      assert.deepEqual(report.problems, []);
      assert.equal(report.localLinks, 5);
      assert.deepEqual([...report.externalUrls.keys()], ['https://example.com']);
    }
  );
});

test('checkRepository reports missing files, missing anchors and links escaping the repository', () => {
  withRepository(
    {
      'README.md': [
        '# Title',
        '[Gone](missing.md)',
        '[Bad anchor](#nope)',
        '[Escape](../../outside.md)',
      ].join('\n'),
    },
    repository => {
      assert.deepEqual(checkRepository(repository).problems, [
        'README.md:2: missing file for "missing.md"',
        'README.md:3: missing anchor "#nope" for "#nope"',
        'README.md:4: link "../../outside.md" leaves the repository',
      ]);
    }
  );
});

test('checkRepository skips targets that Git ignores because they are generated at build time', () => {
  withRepository(
    { '.gitignore': 'generated/\n', 'README.md': '[API](generated/README.md)\n' },
    repository => assert.deepEqual(checkRepository(repository).problems, [])
  );
});

test('the CLI exits non-zero and names the broken link', () => {
  withRepository({ 'README.md': '[Gone](missing.md)\n' }, repository => {
    const result = spawnSync(process.execPath, [CHECKER_PATH], {
      cwd: repository,
      env: GIT_ENV,
      encoding: 'utf8',
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /README\.md:1: missing file for "missing\.md"/);
  });
});
