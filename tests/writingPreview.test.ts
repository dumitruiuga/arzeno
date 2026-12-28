import { describe, expect, it } from 'vitest';
import { writingPreview } from '../src/agent/arzeno/PartialWrites';

/** The arguments as they stream: cut before the closing quote and brace. */
const partial = (value: Record<string, string>) => JSON.stringify(value).slice(0, -2);

describe('writingPreview', () => {
  it('shows the last lines of the content written so far', () => {
    const content = Array.from({ length: 500 }, (_, i) => `line ${i} "q" \\n`).join('\n');
    const preview = writingPreview('write_file', partial({ file_path: 'a.ts', content }))!;
    expect(preview.split('\n')).toHaveLength(8);
    expect(preview.endsWith('line 499 "q" \\n')).toBe(true);
  });

  it('shows the new text of an edit, not the old one', () => {
    expect(writingPreview('edit_file', partial({ file_path: 'a.ts', old_string: 'before', new_string: 'after\nțară' }))).toBe('after\nțară');
    expect(writingPreview('edit_file', '{"file_path":"a.ts","old_string":"bef')).toBeUndefined();
  });

  it('shows what any other tool is about', () => {
    expect(writingPreview('run_terminal', '{"description":"Build","command":"npm run bui')).toBe('npm run bui');
    expect(writingPreview('grep', '{"pattern":"fn main","path":"src"}')).toBe('fn main');
    expect(writingPreview('read_file', '{"file_path":"src/a.ts')).toBe('src/a.ts');
    expect(writingPreview('todo_write', '{"todos":[')).toBeUndefined();
  });
});
