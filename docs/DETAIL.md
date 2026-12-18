# Long-term memory

Unofficial third-party long-term memory for DeepSeek Harness. Everything stays on this machine: the store is one SQLite file, and there is no network call in the plugin.

## What it does

- **Five memory kinds.** `global` and `persona` inject on every turn; `project` activates only when that project is mentioned; `ephemeral` lives inside one session; `general` is picked by relevance.
- **Relevance-filtered injection.** Keyword scoring blended with a local hashed n-gram vector layer, capped by a byte budget so memory never crowds out the conversation.
- **Review inbox.** Automatic candidates land as `pending` and are not injected until you accept them. The memory tool's explicit writes take effect immediately.
- **Native Memory page in Settings.** Settings → Memory lists entries, approves the inbox, adds and deletes memories, and toggles memory on or off. It talks to the Host over the same origin as the GUI, so no extra port and no separate server.
- **Optional local page.** The older standalone page (bundled `server.js` + `ui.html`) still works if you prefer it, and shares the same store.
- **Updates never touch memory files.** The store lives outside the plugin directory.

## Using it

The agent calls the `remember` tool; you can also manage everything from Settings → Memory:

- `list` / `read` / `search` to look things up.
- `add` to save a fact you want kept.
- `update` to correct a stale entry, `remove` to delete one — deletion always asks for a second confirmation.

Language follows your interface language.

## Limitations

- Windows is the primary target for the optional single-file manager and the standalone page shortcuts. The memory store, the tool and the Settings page work wherever Node has SQLite or the JSON fallback.
- The Settings page and the standalone page read the same file but are separate processes; both use an optimistic write lock, so they do not overwrite each other.
- Vector similarity is a zero-dependency local approximation, not an embedding model. It is meant to improve recall, not to replace keyword search.

MIT License. Not affiliated with DeepSeek.
