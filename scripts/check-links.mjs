#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXTERNAL_TIMEOUT_MS = 20_000;
const EXTERNAL_ATTEMPTS = 3;
const EXTERNAL_CONCURRENCY = 8;
const RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const EXTERNAL_IGNORE = [
  /^https?:\/\/(localhost|127\.0\.0\.1)([:/]|$)/,
  /^https:\/\/github\.com\/juspay\/kriya\/(compare|commit|tree|blob|issues|pull)\//,
];
const SKIPPED_SCHEMES = /^(mailto|tel|data|javascript|ftp):/i;
const EXTERNAL_SCHEME = /^https?:\/\//i;

/** Replace fenced code, inline code and HTML comments with spaces so offsets and line numbers survive. */
function maskNonProse(source) {
  const blank = text => text.replace(/[^\n]/g, ' ');
  const lines = source.split('\n');
  let fence = null;
  const masked = lines.map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      return blank(line);
    }
    if (marker) {
      fence = marker[1];
      return blank(line);
    }
    return line;
  });
  return masked
    .join('\n')
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/(`+)[^\n]*?\1/g, blank);
}

/** Convert heading text to the anchor GitHub and MkDocs generate for it. */
export function slugify(heading) {
  return heading
    .replace(/\s*\{[^}]*\}\s*$/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/[*`]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}_\- ]/gu, '')
    .replace(/ /g, '-');
}

/** Collect every anchor a Markdown document exposes: headings (with duplicate suffixes) and explicit ids. */
export function collectAnchors(source) {
  const prose = maskNonProse(source);
  const anchors = new Set();
  const seen = new Map();
  for (const line of prose.split('\n')) {
    const heading = /^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      const base = slugify(heading[1]);
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      anchors.add(count === 0 ? base : `${base}-${count}`);
      const explicit = /\{[^}]*#([\w-]+)[^}]*\}\s*$/.exec(heading[1]);
      if (explicit) anchors.add(explicit[1]);
    }
  }
  for (const match of prose.matchAll(/<[a-z][^>]*\s(?:id|name)\s*=\s*["']([^"']+)["']/gi)) {
    anchors.add(match[1]);
  }
  return anchors;
}

/** Extract link targets with 1-based line numbers from inline links, reference definitions, autolinks and HTML. */
export function extractLinks(source) {
  const prose = maskNonProse(source);
  const lineStarts = [0];
  for (let index = 0; index < prose.length; index++) {
    if (prose[index] === '\n') lineStarts.push(index + 1);
  }
  const lineOf = offset => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (lineStarts[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    return low + 1;
  };
  const patterns = [
    /\]\(\s*<([^>\n]+)>[^)\n]*\)/g,
    /\]\(\s*([^\s()<>]+(?:\([^\s()]*\)[^\s()<>]*)*)(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*\)/g,
    /^ {0,3}\[[^\]\n]+\]:\s*<?([^\s>]+)>?/gm,
    /<(https?:\/\/[^\s>]+)>/g,
    /<(?:a|img|source)\b[^>]*?\s(?:href|src)\s*=\s*["']([^"']+)["']/gi,
  ];
  const links = [];
  for (const pattern of patterns) {
    for (const match of prose.matchAll(pattern)) {
      links.push({ target: match[1], line: lineOf(match.index) });
    }
  }
  return links.sort((left, right) => left.line - right.line);
}

/** List Markdown files tracked by Git, so ignored and generated output is never scanned. */
function listMarkdownFiles(root) {
  return execFileSync('git', ['ls-files', '-z', '--', '*.md'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
}

/** Report whether Git ignores a path, which marks it as build output that exists only after generation. */
function isIgnoredByGit(root, path) {
  try {
    execFileSync('git', ['check-ignore', '-q', '--', path], { cwd: root, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Return 'file', 'directory' or null without throwing on missing paths. */
function pathKind(path) {
  try {
    const stats = statSync(path);
    if (stats.isDirectory()) return 'directory';
    return stats.isFile() ? 'file' : null;
  } catch {
    return null;
  }
}

/** Check one local link target and return a problem message, or null when it resolves. */
function checkLocalLink(root, file, target, anchorCache) {
  const [pathAndQuery, fragment] = target.split('#', 2);
  const pathPart = pathAndQuery.split('?', 1)[0];
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathPart);
  } catch {
    return `malformed link "${target}"`;
  }
  const absoluteFile = resolve(root, file);
  const destination = decodedPath
    ? resolve(
        decodedPath.startsWith('/') ? root : dirname(absoluteFile),
        decodedPath.replace(/^\/+/, '')
      )
    : absoluteFile;

  if (destination !== root && !destination.startsWith(root + sep)) {
    return `link "${target}" leaves the repository`;
  }
  const kind = pathKind(destination);
  if (!kind) {
    return isIgnoredByGit(root, relative(root, destination))
      ? null
      : `missing file for "${target}"`;
  }
  if (!fragment || kind !== 'file' || extname(destination).toLowerCase() !== '.md') return null;

  if (!anchorCache.has(destination)) {
    anchorCache.set(destination, collectAnchors(readFileSync(destination, 'utf8')));
  }
  const anchor = decodeURIComponent(fragment).toLowerCase();
  return anchorCache.get(destination).has(anchor)
    ? null
    : `missing anchor "#${fragment}" for "${target}"`;
}

/** Scan every tracked Markdown file and return local problems plus the external URLs that were found. */
export function checkRepository(root) {
  const repositoryRoot = resolve(root);
  const anchorCache = new Map();
  const problems = [];
  const externalUrls = new Map();
  const files = listMarkdownFiles(repositoryRoot);
  let localLinks = 0;

  for (const file of files) {
    const source = readFileSync(join(repositoryRoot, file), 'utf8');
    for (const { target, line } of extractLinks(source)) {
      const location = `${file}:${line}`;
      if (EXTERNAL_SCHEME.test(target)) {
        const locations = externalUrls.get(target) ?? [];
        locations.push(location);
        externalUrls.set(target, locations);
        continue;
      }
      if (SKIPPED_SCHEMES.test(target) || /^[a-z][a-z\d+.-]*:/i.test(target)) continue;
      localLinks++;
      const problem = checkLocalLink(repositoryRoot, file, target, anchorCache);
      if (problem) problems.push(`${location}: ${problem}`);
    }
  }
  return { files: files.length, localLinks, problems, externalUrls };
}

/** Request a URL with a timeout, falling back from HEAD to GET for servers that reject HEAD. */
async function probeUrl(url) {
  let lastError = 'no response';
  for (let attempt = 1; attempt <= EXTERNAL_ATTEMPTS; attempt++) {
    for (const method of ['HEAD', 'GET']) {
      try {
        const response = await fetch(url, {
          method,
          redirect: 'follow',
          signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS),
          headers: { 'user-agent': 'kriya-link-check' },
        });
        await response.body?.cancel();
        if (response.ok) return null;
        lastError = `HTTP ${response.status}`;
        if (method === 'HEAD' && !RETRY_STATUSES.has(response.status)) continue;
        if (!RETRY_STATUSES.has(response.status)) return lastError;
        break;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }
    await new Promise(done => setTimeout(done, attempt * 2_000));
  }
  return lastError;
}

/** Probe external URLs with bounded concurrency and return one problem line per dead URL. */
export async function checkExternalUrls(externalUrls) {
  const queue = [...externalUrls.keys()].filter(
    url => !EXTERNAL_IGNORE.some(rule => rule.test(url))
  );
  const problems = [];
  const worker = async () => {
    for (let url = queue.shift(); url; url = queue.shift()) {
      const failure = await probeUrl(url);
      if (failure) problems.push(`${externalUrls.get(url).join(', ')}: ${failure} for ${url}`);
    }
  };
  await Promise.all(Array.from({ length: EXTERNAL_CONCURRENCY }, worker));
  return problems.sort();
}

async function main() {
  const external = process.argv.includes('--external');
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const report = checkRepository(root);
  const problems = [...report.problems];
  if (external) problems.push(...(await checkExternalUrls(report.externalUrls)));

  for (const problem of problems) process.stderr.write(`✗ ${problem}\n`);
  const scope = external
    ? `${report.localLinks} local links and ${report.externalUrls.size} external URLs`
    : `${report.localLinks} local links (external URLs skipped; use --external)`;
  process.stdout.write(`Checked ${scope} in ${report.files} Markdown files.\n`);
  if (problems.length > 0) {
    process.stderr.write(`${problems.length} broken link(s).\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
