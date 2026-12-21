import fs from 'fs/promises';
import path from 'path';
import { config } from './config.js';

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next']);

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
  const matches: string[] = [];

  for await (const filePath of walkFiles(rootDir)) {
    const content = await fs.readFile(filePath, 'utf-8');
    const lines = content.split('\n');
    // relative to CODEBASE_ROOT, which is also what read_file resolves against
    const displayPath = path.relative(rootDir, filePath);

    lines.forEach((line, i) => {
      if (regex.test(line)) {
        const start = Math.max(0, i - 1);
        const end = Math.min(lines.length, i + 2);
        const context = lines.slice(start, end).join('\n');
        matches.push(`${displayPath}:${i + 1}\n${context}`);
      }
    });
  }

  return matches.length > 0 ? matches.join('\n\n---\n\n') : 'No matches found.';
}
