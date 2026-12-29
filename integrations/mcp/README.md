# SovereignAI everywhere, via MCP

SovereignAI ships a built-in **MCP server** (`sovereign mcp`, stdio, zero dependencies). Any MCP-capable AI tool gains these tools:

| Tool | What it does |
|---|---|
| `ask_sovereign` | Ask through the configured persona, memory, knowledge, and model provider |
| `search_knowledge` | Search your private knowledge base |
| `search_conversations` | Search your past conversations, imported history included, by keyword; returns short excerpts (which the calling client then holds) |
| `add_knowledge` | Save a document into the knowledge base |
| `add_memory` | Store a long-term memory note |
| `list_memories` | List memory notes |

The SovereignAI database stays in the configured local state directory. MCP clients receive tool results, and `ask_sovereign` sends the prompt plus selected memory/knowledge context to whichever local or remote model provider that persona uses. Search and write tools do not call a model provider. MCP is a headless channel: it does not show the customs declaration (the preview of exactly what leaves before a remote send) — the web UI does — so a persona on a remote provider sends without asking here.

> Replace `C:/path/to/SovereignAI` below with the absolute path to this repo. `SOVEREIGN_HOME` tells the server where your config + `data/` live.

## Claude Desktop

`claude_desktop_config.json` (Settings → Developer → Edit Config):

```json
{
  "mcpServers": {
    "sovereign": {
      "command": "node",
      "args": ["--no-warnings", "C:/path/to/SovereignAI/bin/sovereign.js", "mcp"],
      "env": { "SOVEREIGN_HOME": "C:/path/to/SovereignAI" }
    }
  }
}
```

## Claude Code

```bash
claude mcp add sovereign -e SOVEREIGN_HOME=C:/path/to/SovereignAI -- node --no-warnings C:/path/to/SovereignAI/bin/sovereign.js mcp
```

## Codex CLI

`~/.codex/config.toml`:

```toml
[mcp_servers.sovereign]
command = "node"
args = ["--no-warnings", "C:/path/to/SovereignAI/bin/sovereign.js", "mcp"]
env = { SOVEREIGN_HOME = "C:/path/to/SovereignAI" }
```

## Cursor / Devin Desktop

`.cursor/mcp.json`. Devin Desktop — the editor formerly named Windsurf — reads the same shape from
`.devin/mcp_config.json` in a project or `~/.config/devin/mcp_config.json` for your user, per its
documentation in December 2026; we have not re-run this client since the rename.

```json
{
  "mcpServers": {
    "sovereign": {
      "command": "node",
      "args": ["--no-warnings", "C:/path/to/SovereignAI/bin/sovereign.js", "mcp"],
      "env": { "SOVEREIGN_HOME": "C:/path/to/SovereignAI" }
    }
  }
}
```

## Gemini CLI

`~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "sovereign": {
      "command": "node",
      "args": ["--no-warnings", "C:/path/to/SovereignAI/bin/sovereign.js", "mcp"],
      "env": { "SOVEREIGN_HOME": "C:/path/to/SovereignAI" }
    }
  }
}
```

## Try it

In any connected client: *“Use sovereign to search my knowledge for the launch codename, then remember that I confirmed it today.”*
