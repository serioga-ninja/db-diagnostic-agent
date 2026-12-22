import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';

const only = process.argv[2] ?? ''; // "07" runs one case, nothing runs all of them
const files = readdirSync('cases').filter((f) => f.endsWith('.json') && f.startsWith(only));
mkdirSync('results', { recursive: true });

for (const file of files) {
  const { sql, expected } = JSON.parse(readFileSync(`cases/${file}`, 'utf-8'));
  console.log(`\n##### ${file}`);

  // only the SQL goes to the agent, "expected" stays here
  const run = spawnSync(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    input: `Why is this query slow?\n\n${sql}`,
    encoding: 'utf-8',
  });
  const output = run.stdout + run.stderr;
  const finished = run.status === 0 && output.includes('=== Final report ===');
  console.log(finished ? 'report ready' : 'NO REPORT (error or MAX_STEPS reached)');

  writeFileSync(
    `results/${file.replace('.json', '.md')}`,
    `# ${file}\n\n## Expected\n\n${expected}\n\n## Agent\n\n${output}\n`,
  );
}
