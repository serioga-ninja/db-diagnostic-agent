// pnpm ui                              the web interface, on this computer only
// pnpm ui --server.address 0.0.0.0     any other option goes to Streamlit
// Uses the Python in .venv directly, so nobody has to activate it. The first run creates it.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const windows = process.platform === 'win32';
const bin = path.resolve('.venv', windows ? 'Scripts' : 'bin');
const python = path.join(bin, windows ? 'python.exe' : 'python');
const streamlit = path.join(bin, windows ? 'streamlit.exe' : 'streamlit');

const run = (command: string, args: string[]) =>
  spawnSync(command, args, { stdio: 'inherit' }).status === 0;

function findPython(): string {
  // running it, not looking it up: on Windows "python" can be a stub that opens the Microsoft Store
  const works = (command: string) =>
    spawnSync(command, ['-c', 'import sys; sys.exit(sys.version_info < (3, 10))']).status === 0;
  const found = (windows ? ['python', 'py'] : ['python3', 'python']).find(works);
  if (!found) {
    console.error('Python 3.10 or newer is needed: https://www.python.org/downloads/');
    process.exit(1);
  }
  return found;
}

// streamlit is missing too when an earlier install was interrupted
if (!existsSync(python) || !existsSync(streamlit)) {
  console.log('First run: installing Streamlit into .venv, this takes a minute');
  const installed =
    (existsSync(python) || run(findPython(), ['-m', 'venv', '.venv'])) &&
    run(python, ['-m', 'pip', 'install', '-r', 'ui/requirements.txt']);
  if (!installed) {
    console.error('The installation failed, see the messages above');
    process.exit(1);
  }
}

const ui = spawn(python, ['-m', 'streamlit', 'run', 'ui/app.py', ...process.argv.slice(2)], {
  stdio: 'inherit',
});
// Ctrl+C reaches Streamlit as well: wait until it has shut down
process.on('SIGINT', () => {});
process.on('SIGTERM', () => ui.kill());
ui.on('exit', (code) => process.exit(code ?? 0));
