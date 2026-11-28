import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export default function setup(): void {
  const root = fileURLToPath(new URL('..', import.meta.url));
  execSync('npx tsc -p tsconfig.build.json', { cwd: root, stdio: 'inherit' });
}
