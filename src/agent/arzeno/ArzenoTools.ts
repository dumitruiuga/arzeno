import { ToolDefinition } from '../../types';
import { BROWSER_TOOL_SCHEMA } from '../browser/BrowserTool';

/**
 * Arzeno's tool set, keeping the
 * extension's snake_case naming. Descriptions double as usage instructions,
 * so they are intentionally explicit.
 */
export const ARZENO_TOOL_SCHEMAS: ToolDefinition[] = [
  {
    name: 'read_file',
    description: [
      'Reads a file from the workspace. Returns lines in `cat -n` format (line number, tab, content), starting at 1.',
      '- file_path may be workspace-relative or absolute (inside the workspace).',
      '- By default reads up to 2000 lines from the start. For large files pass offset (1-based start line) and limit (number of lines).',
      '- Lines longer than 2000 characters are truncated.',
      '- You must read a file with this tool before editing or overwriting it; edits fail if the file changed on disk since your last read.',
      '- Call it for several files in the same response when you need them; independent reads run in parallel.',
      '- Reading a directory is an error: use list_directory or glob instead.'
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path of the file to read.' },
        offset: { type: 'integer', minimum: 1, description: '1-based line to start reading from. Only provide for large files.' },
        limit: { type: 'integer', minimum: 1, description: 'Number of lines to read. Only provide for large files.' }
      },
      required: ['file_path']
    }
  },
  {
    name: 'write_file',
    description: [
      'Writes a file, creating parent folders as needed and overwriting any existing file.',
      '- If the file already exists you must read_file it first, or the write fails.',
      '- Prefer edit_file for changes to existing files; use write_file for new files or complete rewrites.',
      '- With append: true the content is added to the end of the file instead (the file is created if missing): use it to write a large file in several calls, one part per call. Content written to a file you are writing in parts that does not start like the file is taken as its next part and added to the end too; content that starts like a whole file (its imports, <!DOCTYPE html>…) replaces it.',
      '- Never create documentation or README files unless the user asked for them.'
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path of the file to write.' },
        append: { type: 'boolean', description: 'Add content to the end of the file instead of replacing it. Default false.' },
        content: { type: 'string', description: 'Full file content, or with append: true the part to add at the end.' }
      },
      required: ['file_path', 'content']
    }
  },
  {
    name: 'edit_file',
    description: [
      'Performs an exact string replacement in a file.',
      '- You must read_file the file in this conversation before editing it.',
      '- old_string must match the file exactly, including indentation. Do not include the line-number prefix from read_file output (everything up to and including the tab).',
      '- The edit fails if old_string occurs more than once; add surrounding context to make it unique, or set replace_all to change every occurrence (useful for renames).',
      '- new_string must differ from old_string. Preserve the file\'s existing style.'
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path of the file to modify.' },
        old_string: { type: 'string', description: 'Exact text to replace.' },
        new_string: { type: 'string', description: 'Replacement text.' },
        replace_all: { type: 'boolean', default: false, description: 'Replace every occurrence of old_string.' }
      },
      required: ['file_path', 'old_string', 'new_string']
    }
  },
  {
    name: 'multi_replace_string_in_file',
    description: [
      'Applies several exact replacements to one file atomically, in order. Each edit follows the edit_file rules (exact match, unique unless replace_all).',
      'If any edit fails, nothing is written. Prefer it over several edit_file calls on the same file. Read the file first.'
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path of the file to modify.' },
        edits: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              old_string: { type: 'string' },
              new_string: { type: 'string' },
              replace_all: { type: 'boolean', default: false }
            },
            required: ['old_string', 'new_string']
          }
        }
      },
      required: ['file_path', 'edits']
    }
  },
  {
    name: 'glob',
    description: [
      'Fast file-pattern matching across the workspace. Supports patterns such as "**/*.ts" or "src/**/*.{ts,tsx}".',
      'Returns matching paths sorted by modification time (newest first). Use it to find files by name.',
      'Dependency and build folders (node_modules, dist, out, .git, ...) are skipped unless the pattern names them.'
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern to match.' },
        path: { type: 'string', description: 'Folder to search in. Defaults to the workspace root. Omit it rather than passing "undefined".' }
      },
      required: ['pattern']
    }
  },
  {
    name: 'grep',
    description: [
      'Content search across the workspace with full regular-expression syntax (JavaScript flavour).',
      '- Use it instead of running grep/rg/Select-String through run_terminal.',
      '- Filter files with glob (e.g. "*.ts", "src/**/*.tsx") or type (e.g. "ts", "py", "cs").',
      '- output_mode: "files_with_matches" (default, paths only), "content" (matching lines, supports context lines and -n), "count".',
      '- Escape literal braces and parentheses in patterns. Use multiline: true for patterns that span lines.',
      '- head_limit and offset page through large result sets.'
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regular expression to search for.' },
        path: { type: 'string', description: 'File or folder to search. Defaults to the workspace root.' },
        glob: { type: 'string', description: 'Glob filter for file paths.' },
        type: { type: 'string', description: 'File type/extension filter, e.g. "ts", "js", "py", "rust", "cs".' },
        output_mode: { type: 'string', enum: ['content', 'files_with_matches', 'count'] },
        case_insensitive: { type: 'boolean', description: 'Case-insensitive search (like rg -i).' },
        line_numbers: { type: 'boolean', description: 'Show line numbers in content mode (like rg -n). Defaults to true.' },
        context_after: { type: 'integer', description: 'Lines of context after each match, content mode (like rg -A).' },
        context_before: { type: 'integer', description: 'Lines of context before each match, content mode (like rg -B).' },
        context: { type: 'integer', description: 'Lines of context before and after each match, content mode (like rg -C).' },
        multiline: { type: 'boolean', description: 'Let . match newlines and patterns span lines.' },
        head_limit: { type: 'integer', description: 'Return only the first N results. Defaults to 250.' },
        offset: { type: 'integer', description: 'Skip the first N results.' }
      },
      required: ['pattern']
    }
  },
  {
    name: 'list_directory',
    description: 'Lists the entries of one folder (folders end with "/"). Prefer glob and grep when you know what you are looking for.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Folder path. Defaults to the workspace root.' } }
    }
  },
  {
    name: 'run_terminal',
    description: [
      'Executes a command in a real shell (PowerShell on Windows, bash elsewhere) with the workspace as the default working directory, and returns combined stdout/stderr plus the exit code.',
      '- Pipes, &&, ;, redirection and environment variables work. Each call starts a fresh shell: pass cwd instead of relying on a previous cd.',
      '- Quote paths that contain spaces. Always give a short description (5-10 words) of what the command does.',
      '- Do NOT use it for things dedicated tools do better: read_file instead of cat/Get-Content, glob instead of find/ls -R, grep instead of grep/rg/Select-String, edit_file/write_file instead of sed/echo redirection.',
      '- timeout_ms defaults to 120000 (max 600000). For servers or watchers set run_in_background: true and poll with shell_output.',
      '- Output over 30000 characters is truncated in the middle.',
      '- Read-only commands (git status/diff/log, ls, version checks) run without approval; everything else asks the user first. Destructive commands ask the user every time (the worst ones twice): run one only when the task really needs it.',
      '- Git safety: never update git config, never push --force to main/master, never skip hooks (--no-verify), never commit or push unless the user asked you to. Do not use interactive flags (git rebase -i, git add -i).'
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The command to run.' },
        description: { type: 'string', description: 'Short description of what the command does.' },
        cwd: { type: 'string', description: 'Working directory, relative to the workspace root. Defaults to ".".' },
        timeout_ms: { type: 'integer', description: 'Timeout in milliseconds (default 120000, max 600000).' },
        run_in_background: { type: 'boolean', description: 'Start the command in the background and return a shell id immediately.' }
      },
      required: ['command']
    }
  },
  {
    name: 'shell_output',
    description: 'Returns new output (since the last call) and status of a background command started with run_terminal run_in_background. Optional filter keeps only lines matching a regex.',
    parameters: {
      type: 'object',
      properties: {
        shell_id: { type: 'string' },
        filter: { type: 'string', description: 'Regex; only matching lines are returned.' }
      },
      required: ['shell_id']
    }
  },
  {
    name: 'kill_shell',
    description: 'Stops a background command started with run_terminal run_in_background.',
    parameters: { type: 'object', properties: { shell_id: { type: 'string' } }, required: ['shell_id'] }
  },
  {
    name: 'memory',
    description: [
      'Saves a fact that should survive this conversation; saved entries are shown in the system prompt of later ones.',
      'target "user": who the user is and how they want work done, in every project. target "project": conventions, commands, environment quirks and decisions of this project that the code does not show.',
      'Save it when the user states a preference or corrects you, or when you learn something non-obvious that will matter again. Write a short statement of fact. Never save task progress, what a commit or file already records, secrets, or passing errors.',
      'action add appends; replace and remove change the one entry containing old_text.'
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', enum: ['user', 'project'] },
        action: { type: 'string', enum: ['add', 'replace', 'remove'] },
        content: { type: 'string', description: 'The new entry (add, replace).' },
        old_text: { type: 'string', description: 'Text found in exactly one existing entry (replace, remove).' }
      },
      required: ['target', 'action']
    }
  },
  {
    name: 'session_search',
    description: 'Looks up earlier conversations of this project. Use it when the user refers to something done or discussed before ("as last time", "the bug we fixed"), instead of asking them to repeat it. With query: conversations containing all its words. Without arguments: the most recent ones. With conversation_id: reads that conversation, from message number "from".',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        conversation_id: { type: 'string' },
        from: { type: 'integer' }
      }
    }
  },
  {
    name: 'todo_write',
    description: [
      'Creates and updates a structured task list for the current session, shown to the user as progress.',
      'Use it for work with 3 or more distinct steps, when the user gives several tasks, or after new instructions. Skip it for single trivial tasks and pure questions.',
      'Rules: send the complete list every time; exactly one task is in_progress while you work; mark a task completed immediately when it is fully done (never when tests fail or work is partial); add follow-up tasks you discover; remove tasks that are no longer relevant.',
      'Each task has content (imperative, e.g. "Run tests"), activeForm (present continuous, e.g. "Running tests") and status.'
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string' },
              activeForm: { type: 'string' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] }
            },
            required: ['content', 'status']
          }
        }
      },
      required: ['todos']
    }
  },
  {
    name: 'ask_user',
    description: [
      'Asks the user a multiple-choice question and waits for the answer. Use it only when you are blocked on a decision that is genuinely the user\'s to make and cannot be resolved from the request, the code, or sensible defaults.',
      'Give 2-4 concise options; the user can always type a different answer. Put the recommended option first and add "(Recommended)" to its label.',
      'Do not use it to ask permission for tool calls (the extension already asks) or to ask "should I proceed?".'
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'The complete question, ending with a question mark.' },
        options: {
          type: 'array',
          minItems: 2,
          maxItems: 4,
          items: {
            type: 'object',
            properties: { label: { type: 'string' }, description: { type: 'string' } },
            required: ['label']
          }
        },
        multi_select: { type: 'boolean', default: false }
      },
      required: ['question', 'options']
    }
  },
  {
    name: 'web_fetch',
    description: [
      'Fetches a URL (http/https), converts HTML to readable text, and returns it. When prompt is given and the page is long, the page is condensed to what the prompt asks for.',
      'Only fetch URLs the user gave you or that appear in files/tool results; never guess URLs. Requires user approval.'
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Fully-formed http(s) URL.' },
        prompt: { type: 'string', description: 'What information to extract from the page.' }
      },
      required: ['url']
    }
  },
  {
    name: 'task',
    description: [
      'Launches a sub-agent with its own fresh context to handle an independent, multi-step job, and returns its final report.',
      'subagent_type "explore": read-only search agent (read_file, glob, grep, list_directory) for broad codebase questions - you only get the conclusion, not the file dumps. Say how thorough it should be.',
      'subagent_type "general-purpose": can also edit files and run commands; use it for self-contained chunks of work.',
      'The sub-agent cannot see this conversation: write a complete, self-contained prompt and state exactly what it must return. Its result is not shown to the user; summarize what matters.',
      'Explore sub-agents run concurrently: when you have several independent questions, launch them all in the same response (one task call each) instead of one after another.',
      'Do not use it for a single file read or a lookup you can do directly with grep/glob.'
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        description: { type: 'string', description: 'Short (3-5 word) description of the task.' },
        prompt: { type: 'string', description: 'The complete task for the sub-agent.' },
        subagent_type: { type: 'string', enum: ['explore', 'general-purpose'] }
      },
      required: ['description', 'prompt']
    }
  },
  {
    name: 'delete_file',
    description: 'Deletes one file from the workspace. Always requires user approval. The deletion can be undone from the chat. Never delete tests or user files the user did not ask you to remove.',
    parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] }
  },
  {
    name: 'write_temp_file',
    description: 'Writes a scratch/intermediate file to the agent scratchpad (outside the project, under ~/.arzeno/temp). Use it for temporary scripts or notes instead of the project tree. Files older than 24 hours are removed.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path relative to the scratchpad folder.' },
        content: { type: 'string' }
      },
      required: ['file_path', 'content']
    }
  },
  {
    name: 'list_skills',
    description: 'Lists installed skills (SKILL.md workflows in .github/skills, .arzeno/skills, ~/.arzeno/skills).',
    parameters: { type: 'object', properties: { query: { type: 'string' } } }
  },
  {
    name: 'load_skill',
    description: 'Loads a skill\'s full instructions. When the task matches a listed skill, load it first and follow it instead of your default approach.',
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }
  },
  {
    name: 'search_skills',
    description: 'Searches the online skills.sh catalog (read-only). Use install_skill with the exact id to install one; the user is asked to approve.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }
  },
  {
    name: 'install_skill',
    description: 'Installs a skills.sh skill after user approval and returns its instructions. skill_id must be copied exactly from a search_skills result, including the "skills.sh:" prefix; never invent ids.',
    parameters: { type: 'object', properties: { skill_id: { type: 'string', description: 'Exact id from search_skills, e.g. skills.sh:owner/repo/skill' } }, required: ['skill_id'] }
  },
  {
    name: 'apply_patch',
    description: [
      'Changes several files in one call with a patch: adds, updates (several places in a file) and deletes files. All or nothing: if any part does not match, nothing is written.',
      'Format:',
      '*** Begin Patch',
      '*** Add File: path/new.ts      (each following line starts with +)',
      '*** Update File: path/file.ts  (optional next line: *** Move to: new/path.ts)',
      '@@ optional line of context, such as the function the change is in',
      ' unchanged line (starts with a space)',
      '-removed line',
      '+added line',
      '*** Delete File: path/old.ts',
      '*** End Patch',
      '- Give 2-3 unchanged lines around each change so it can be located. Read the files you update first.',
      '- Prefer edit_file for one small change; use this for changes that span several files or places.'
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: { patch: { type: 'string', description: 'The whole patch, from *** Begin Patch to *** End Patch.' } },
      required: ['patch']
    }
  },
  {
    name: 'web_search',
    description: [
      'Searches the web and returns titles, URLs and snippets. Use it to find documentation, error messages, library versions or anything that is not in the project; then read the best result with web_fetch.',
      'Write a specific query (a few keywords, versions and error text), not a sentence. Requires user approval.'
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: 'The search query.' } },
      required: ['query']
    }
  },
  {
    name: 'terminal',
    description: [
      'A shell that stays open between calls, so cd, exported variables, an activated virtual environment, a Python/Node REPL or an ssh session keep their state. For one-off commands use run_terminal.',
      '- action "open" (optional cwd) returns an id; "send" writes the input line to that terminal and returns the output that followed (wait_ms: how long to wait for output, default 1500); "read" returns output that arrived since; "list"; "close".',
      '- There is no real terminal behind it: programs that need one (vim, top, password prompts) do not work. Close terminals you no longer need.'
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['open', 'send', 'read', 'list', 'close'] },
        id: { type: 'string', description: 'Terminal id (send, read, close).' },
        input: { type: 'string', description: 'The line to send (send).' },
        cwd: { type: 'string', description: 'Starting folder, relative to the workspace (open).' },
        wait_ms: { type: 'integer', description: 'Milliseconds to wait for output after sending (default 1500, max 60000).' }
      },
      required: ['action']
    }
  },
  {
    name: 'worktree',
    description: [
      'Git worktrees: separate checkouts of the repository on their own branch, so a risky or parallel change does not touch the main working tree.',
      '- action "create" (name, optional base branch/commit) makes .arzeno/worktrees/<name> on branch arzeno/<name>; "list"; "remove" (name).',
      '- Work in a worktree by using its folder as the prefix of file_path and as cwd of run_terminal.'
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'list', 'remove'] },
        name: { type: 'string', description: 'Worktree name (letters, digits, . _ -).' },
        base: { type: 'string', description: 'Branch or commit to start from (create). Defaults to HEAD.' },
        force: { type: 'boolean', description: 'Remove even with uncommitted changes (remove).' }
      },
      required: ['action']
    }
  },
  {
    name: 'lsp',
    description: [
      'Code intelligence from the language server of the file (TypeScript/JavaScript, Python, Go, Rust, C# when installed, or the servers set in settings.json). More exact than grep for symbols.',
      '- definition / references / hover need file_path, line and character (both 1-based, as read_file shows them).',
      '- symbols lists the symbols of file_path; workspace_symbols searches the project by query (needs file_path of any file of that language); diagnostics lists the errors and warnings of file_path.',
      'If no language server is available the tool says so: use grep instead.'
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['definition', 'references', 'hover', 'symbols', 'workspace_symbols', 'diagnostics'] },
        file_path: { type: 'string' },
        line: { type: 'integer', minimum: 1 },
        character: { type: 'integer', minimum: 1 },
        query: { type: 'string', description: 'Search text (workspace_symbols).' }
      },
      required: ['action', 'file_path']
    }
  },
  {
    name: 'goal',
    description: [
      'A goal for work that takes several turns: set it when the user gives you a larger objective ("get the tests green", "migrate X to Y"). While a goal is active and not complete, you are asked to keep going instead of stopping after a status report.',
      '- action "set" (objective, with the check that proves it is done), "get", "complete" (only when the objective is really met and verified; reason is required: what you ran or checked and what it showed), "blocked" (reason: you need something only the user can give), "pause".'
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['set', 'get', 'complete', 'blocked', 'pause'] },
        objective: { type: 'string', description: 'The objective and how to verify it (set).' },
        reason: { type: 'string', description: 'Why it is blocked, or what was verified (blocked, complete).' }
      },
      required: ['action']
    }
  },
  {
    name: 'schedule',
    description: [
      'Schedules a prompt to run later in this project, as if the user had sent it: once at a time, every N minutes, or daily. It runs only while Arzeno is open.',
      '- action "create": prompt plus one of at (ISO date-time), every_minutes (at least 1) or daily_at ("HH:MM", local time). "list"; "delete" (id).'
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'list', 'delete'] },
        prompt: { type: 'string', description: 'What to do when it runs (create).' },
        at: { type: 'string', description: 'ISO date-time for a single run.' },
        every_minutes: { type: 'integer', minimum: 1 },
        daily_at: { type: 'string', description: 'Local time HH:MM.' },
        id: { type: 'string', description: 'Schedule id (delete).' }
      },
      required: ['action']
    }
  },
  BROWSER_TOOL_SCHEMA
];

/** Offered only in plan mode: hands the finished plan to the user for approval. */
export const EXIT_PLAN_MODE_SCHEMA: ToolDefinition = {
  name: 'exit_plan_mode',
  description: [
    'Use this tool when you are in plan mode and have finished planning an implementation: it shows your plan to the user and asks them to approve it.',
    '- If the user approves, plan mode ends immediately and you continue in the same turn with all tools (edit files, run commands) to implement the plan.',
    '- If the user rejects it, you get their feedback: revise the plan and call this tool again, or stop if they ask you to.',
    '- Only use it for tasks that require writing code. For research or questions ("explain X", "where is Y"), just answer; do not call this tool.',
    '- Investigate first: the plan must name the concrete files, the change in each, the order, and how the result will be verified.',
    '- Do not ask "is this plan okay?" with ask_user; this tool is how a plan is approved.'
  ].join('\n'),
  parameters: {
    type: 'object',
    properties: {
      plan: { type: 'string', description: 'The implementation plan, in concise Markdown (headings, numbered steps, file paths).' }
    },
    required: ['plan']
  }
};

/** Built-in tools that are rarely needed: with deferRareTools they are listed only after tool_search finds them. */
export const RARE_BUILTIN_TOOLS = ['lsp', 'goal', 'schedule', 'worktree', 'terminal', 'install_skill', 'search_skills'];

/** Offered only while some tools are deferred: finds them by keyword and makes them callable. */
export const TOOL_SEARCH_SCHEMA: ToolDefinition = {
  name: 'tool_search',
  description: 'Find additional tools that are not listed yet (built-in extras and MCP servers) by keyword. Returns their names and descriptions and makes the matches available to call from your next step. Use it when the task needs an integration that none of the listed tools covers.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Keywords describing what you need, e.g. "github issues" or "database query".' }
    },
    required: ['query']
  }
};

/** Tools that never change files, run commands, or reach the network: auto-approved and safe to run in parallel. */
export const ARZENO_READ_ONLY_TOOLS = new Set([
  'read_file', 'glob', 'grep', 'list_directory', 'shell_output', 'session_search', 'todo_write', 'list_skills', 'load_skill', 'search_skills', 'ask_user', 'task', 'exit_plan_mode', 'lsp', 'goal', 'tool_search'
]);

/** Tools that can run concurrently within one model response. */
export const ARZENO_CONCURRENCY_SAFE_TOOLS = new Set(['read_file', 'glob', 'grep', 'list_directory', 'list_skills', 'load_skill', 'search_skills', 'lsp']);

/** Explore sub-agents only search; skill tools are left out (small models loaded random skills instead of working). */
export const EXPLORE_TOOL_NAMES = ['read_file', 'glob', 'grep', 'list_directory'];

/** The task tool as offered in read-only modes (plan/explore/review): only the read-only explore sub-agent exists there. */
export const READ_ONLY_TASK_SCHEMA: ToolDefinition = {
  name: 'task',
  description: [
    'Launches a read-only explore sub-agent (read_file, glob, grep, list_directory) with its own fresh context for broad codebase questions, and returns its final report.',
    'It CANNOT run commands, builds, installs or version checks, and cannot change anything: in this mode nobody can. Do not use it for that; state in your plan which commands will be run once the user switches to Agent mode.',
    'The sub-agent cannot see this conversation: write a complete, self-contained prompt and state exactly what it must return.',
    'Do not use it for a single file read or a lookup you can do directly with grep/glob.'
  ].join('\n'),
  parameters: {
    type: 'object',
    properties: {
      description: { type: 'string', description: 'Short (3-5 word) description of the task.' },
      prompt: { type: 'string', description: 'The complete task for the sub-agent.' }
    },
    required: ['description', 'prompt']
  }
};

export function toolsByName(names: string[]): ToolDefinition[] {
  return ARZENO_TOOL_SCHEMAS.filter((tool) => names.includes(tool.name));
}
