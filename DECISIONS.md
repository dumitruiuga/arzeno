# UI Redesign Decisions

- The existing React state, message types, callbacks, and VS Code message contracts remain unchanged. This redesign changes only rendered markup and CSS.
- `data-theme` is applied to the document root because it lets the entire webview use the same token contract, including light mode, without duplicating component logic.
- `system` remains a supported persisted choice. The header control cycles `system -> light -> dark` so the compact shell does not need a text-heavy theme menu.
- Tool details use an anchored in-flow popover instead of a full-screen overlay. This keeps the conversation context visible and makes the chip the only disclosure control.
- A shared `ToolChip` owns the disclosure and copy affordance. File paths, commands, memory keys, and tool output remain monospace inside the detail view.
- Functional color is limited to blue information, green success, yellow pending/warning, red error, and purple memory/DVCR accents.