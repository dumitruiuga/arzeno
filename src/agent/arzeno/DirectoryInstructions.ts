import * as fs from 'fs';
import * as path from 'path';

const MAX_CHARS = 8000;

/**
 * AGENTS.md files of subfolders, given to the model with the first tool result that touches their folder. The
 * system prompt holds only the root one, and adding to it later would throw away the model's prompt cache.
 */
export class DirectoryInstructions {
  private readonly shown = new Set<string>();

  constructor(private readonly root: string) {}

  /** Forget what was shown: after a compaction the earlier tool results are gone. */
  reset(): void {
    this.shown.clear();
  }

  /** The instructions not yet shown that apply to a file inside the project, outermost first. */
  forFile(absolutePath: string): string {
    const relative = path.relative(this.root, path.dirname(absolutePath));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return '';
    const parts: string[] = [];
    let folder = this.root;
    for (const segment of relative.split(path.sep)) {
      folder = path.join(folder, segment);
      const file = path.join(folder, 'AGENTS.md');
      if (this.shown.has(file) || file === absolutePath) continue;
      try {
        // A link that leaves the project would put an outside file in the conversation.
        const real = fs.realpathSync.native(file);
        const inside = path.relative(fs.realpathSync.native(this.root), real);
        if (inside.startsWith('..') || path.isAbsolute(inside)) continue;
        const text = fs.readFileSync(real, 'utf8').replace(/^﻿/, '').trim();
        this.shown.add(file);
        if (text) parts.push(`Instructions for files under ${path.relative(this.root, folder).replace(/\\/g, '/')}/ (its AGENTS.md):\n${text.slice(0, MAX_CHARS)}`);
      } catch {
        // No instructions in this folder.
      }
    }
    return parts.length ? `\n\n<system-reminder>\n${parts.join('\n\n')}\n</system-reminder>` : '';
  }
}
