import { runTask } from './tasks/runner.js';

const [taskDir, claudeBin] = process.argv.slice(2);
if (!taskDir || !claudeBin) {
  process.stderr.write('usage: runner-main <task-dir> <claude-bin>\n');
  process.exit(2);
}

runTask({ taskDir, claudeBin }).then(
  () => process.exit(0),
  (err: unknown) => {
    process.stderr.write(`runner failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  },
);
