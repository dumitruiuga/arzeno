import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ArzenoToolExecutor } from '../src/agent/arzeno/ArzenoToolExecutor';
import { configureRipgrep, findBundledRipgrep } from '../src/agent/arzeno/Ripgrep';

/** Finds the rg that ships with a local VS Code install (or VSCODE_APP_ROOT); the suite is skipped without one. */
function locateRipgrep(): string | undefined {
  const roots: string[] = [];
  if (process.env.VSCODE_APP_ROOT) roots.push(process.env.VSCODE_APP_ROOT);
  const installs = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Microsoft VS Code'),
    '/usr/share/code', '/Applications/Visual Studio Code.app/Contents/Resources'
  ].filter(Boolean) as string[];
  for (const install of installs) {
    roots.push(path.join(install, 'resources', 'app'), path.join(install, 'app'));
    try {
      for (const entry of fs.readdirSync(install)) roots.push(path.join(install, entry, 'resources', 'app'));
    } catch {
      // Not installed here.
    }
  }
  for (const root of roots) {
    const found = findBundledRipgrep(root);
    if (found) return found;
  }
  return undefined;
}

const rgPath = locateRipgrep();
let root: string;

const run = (executor: ArzenoToolExecutor, name: string, parameters: Record<string, unknown>) => executor.execute({ id: 't', name, parameters });

describe.skipIf(!rgPath)('ripgrep-backed grep and glob', () => {
  beforeAll(() => configureRipgrep(rgPath));
  afterAll(() => configureRipgrep(undefined));
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-tools-'));
    fs.mkdirSync(path.join(root, 'src', 'deep'), { recursive: true });
    fs.mkdirSync(path.join(root, '.github', 'workflows'), { recursive: true });
    fs.mkdirSync(path.join(root, 'node_modules', 'lib'), { recursive: true });
    fs.mkdirSync(path.join(root, 'generated'));
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'const alpha = 1;\nconst beta = 2;\nexport { alpha };\n');
    fs.writeFileSync(path.join(root, 'src', 'deep', 'b.tsx'), 'export const Alpha = () => null;\n');
    fs.writeFileSync(path.join(root, 'src', 'notes.md'), 'alpha in docs\n');
    fs.writeFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'name: alpha-ci\n');
    fs.writeFileSync(path.join(root, 'node_modules', 'lib', 'index.js'), 'module.exports = "alpha";\n');
    fs.writeFileSync(path.join(root, 'generated', 'out.ts'), 'export const alpha = 0;\n');
    fs.writeFileSync(path.join(root, '.gitignore'), 'generated/\n');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('lists matching files workspace-relative, including hidden config folders, skipping dependencies and .gitignore entries', async () => {
    const result = await run(new ArzenoToolExecutor(root, undefined), 'grep', { pattern: 'alpha' });
    const files = result.output.split('\n').slice(1).sort();
    // Case-sensitive: src/deep/b.tsx only contains "Alpha".
    expect(result.output.split('\n')[0]).toBe('Found 3 files');
    expect(files).toEqual(['.github/workflows/ci.yml', 'src/a.ts', 'src/notes.md'].sort());
  });

  it('formats content mode with line numbers, context markers and separators like the JS engine', async () => {
    const result = await run(new ArzenoToolExecutor(root, undefined), 'grep', { pattern: 'beta', output_mode: 'content', context: 1, path: 'src/a.ts' });
    expect(result.output).toBe('src/a.ts-1-const alpha = 1;\nsrc/a.ts:2:const beta = 2;\nsrc/a.ts-3-export { alpha };');
  });

  it('applies type, glob, case-insensitive and count options', async () => {
    const executor = new ArzenoToolExecutor(root, undefined);
    const typed = await run(executor, 'grep', { pattern: 'alpha', type: 'ts', case_insensitive: true });
    expect(typed.output.split('\n').slice(1).sort()).toEqual(['src/a.ts', 'src/deep/b.tsx']);
    const globbed = await run(executor, 'grep', { pattern: 'alpha', glob: '*.md' });
    expect(globbed.output).toBe('Found 1 file\nsrc/notes.md');
    const counted = await run(executor, 'grep', { pattern: 'alpha', output_mode: 'count', path: 'src' });
    expect(counted.output.split('\n')[0]).toBe('Found 3 matches across 2 files');
    expect(counted.output).toContain('src/a.ts:2');
  });

  it('falls back to the JavaScript engine for look-around patterns rg cannot compile', async () => {
    const result = await run(new ArzenoToolExecutor(root, undefined), 'grep', { pattern: '(?<=const )alpha', output_mode: 'content', path: 'src' });
    expect(result.success).toBe(true);
    expect(result.output).toContain('src/a.ts:1:const alpha = 1;');
  });

  it('globs with gitignore awareness and still lets a pattern name an ignored folder explicitly', async () => {
    const executor = new ArzenoToolExecutor(root, undefined);
    const ts = await run(executor, 'glob', { pattern: '**/*.ts' });
    expect(ts.output.split('\n')).toEqual(['src/a.ts']);
    const yml = await run(executor, 'glob', { pattern: '**/*.yml' });
    expect(yml.output).toBe('.github/workflows/ci.yml');
    const deps = await run(executor, 'glob', { pattern: 'node_modules/**/*.js' });
    expect(deps.output).toBe('node_modules/lib/index.js');
  });
});

describe('ripgrep discovery', () => {
  it('returns undefined when the app root has no bundled rg', () => {
    expect(findBundledRipgrep(os.tmpdir())).toBeUndefined();
  });
});
