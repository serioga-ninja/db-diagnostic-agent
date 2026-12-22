import fs from 'fs/promises';
import path from 'path';
import { config } from './config.js';

// .claude holds git worktrees: full copies of the same code, so every match would repeat
const IGNORED_DIRS = new Set(['node_modules', '.git', '.claude', 'dist', 'build', '.next']);

// search_codebase output limits: one broad pattern must not fill the model's context
const MAX_OUTPUT_CHARS = 12_000;
const MAX_MATCHES_PER_FILE = 3;
const MAX_LINE_CHARS = 300;
const MAX_LISTED_FILES = 60;

// the only files search_codebase indexes and read_file returns: keeps .env, keys etc. out
const SOURCE_FILE = /\.(ts|js|tsx|jsx)$/;

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  // a different drive on Windows yields an absolute path, not one starting with '..'
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

function assertReadable(root: string, target: string, requested: string): void {
  if (!isInside(root, target)) {
    throw new Error(`Access denied: "${requested}" is outside the analyzed codebase`);
  }
  if (!SOURCE_FILE.test(target)) {
    throw new Error(`Access denied: "${requested}" is not a source file (.ts, .js, .tsx, .jsx)`);
  }
}

export async function readProjectFile(
  filePath: string,
  rootDir: string = config.CODEBASE_ROOT,
): Promise<string> {
  const root = path.resolve(rootDir);
  const resolved = path.resolve(root, filePath);
  assertReadable(root, resolved, filePath);

  // path.resolve does not follow symlinks: a link inside the codebase, even one named *.ts,
  // can point outside it or at a .env
  const [realRoot, realPath] = await Promise.all([fs.realpath(root), fs.realpath(resolved)]);
  assertReadable(realRoot, realPath, filePath);

  return fs.readFile(realPath, 'utf-8');
}

async function* walkFiles(dir: string): AsyncGenerator<string> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walkFiles(fullPath);
    } else if (entry.isFile() && SOURCE_FILE.test(entry.name)) {
      // isFile() is false for symlinks, so a link out of the codebase is never read
      yield fullPath;
    }
  }
}

export async function searchCodebase(
  pattern: string,
  rootDir: string = config.CODEBASE_ROOT,
): Promise<string> {
  const regex = new RegExp(pattern, 'i');
  const files: { path: string; count: number; matches: string[] }[] = [];

  for await (const filePath of walkFiles(rootDir)) {
    const lines = (await fs.readFile(filePath, 'utf-8')).split('\n');
    // relative to CODEBASE_ROOT, which is also what read_file resolves against
    const file = { path: path.relative(rootDir, filePath), count: 0, matches: [] as string[] };

    lines.forEach((line, i) => {
      if (!regex.test(line)) return;
      file.count++;
      if (file.matches.length < MAX_MATCHES_PER_FILE) {
        const context = lines.slice(Math.max(0, i - 1), i + 2).map(clipLine);
        file.matches.push(`${file.path}:${i + 1}\n${context.join('\n')}`);
      }
    });
    if (file.count > 0) files.push(file);
  }

  return files.length > 0 ? formatMatches(files) : 'No matches found.';
}

function clipLine(line: string): string {
  return line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line;
}

function formatMatches(files: { path: string; count: number; matches: string[] }[]): string {
  const separator = '\n\n---\n\n';
  const shown: string[] = [];
  const shownPerFile = new Map<string, number>();
  let size = 0;

  // the first match of every file, then the second...: a file late in the walk is not cut off
  // by an early one with many matches
  fill: for (let round = 0; round < MAX_MATCHES_PER_FILE; round++) {
    for (const file of files) {
      const match = file.matches[round];
      if (match === undefined) continue;
      if (size + match.length > MAX_OUTPUT_CHARS) break fill;
      shown.push(match);
      size += match.length + separator.length;
      shownPerFile.set(file.path, round + 1);
    }
  }

  const total = files.reduce((sum, file) => sum + file.count, 0);
  if (shown.length === total) return shown.join(separator);

  const cut = files
    .map((file) => ({ path: file.path, hidden: file.count - (shownPerFile.get(file.path) ?? 0) }))
    .filter((file) => file.hidden > 0);
  const listed = cut.slice(0, MAX_LISTED_FILES).map((file) => `${file.path} (${file.hidden})`);
  if (cut.length > listed.length) listed.push(`...and ${cut.length - listed.length} more files`);

  return [
    ...shown,
    `Showing ${shown.length} of ${total} matches in ${files.length} files. ` +
      `Use a narrower pattern or read_file to see the rest. Not shown:\n${listed.join('\n')}`,
  ].join(separator);
}
