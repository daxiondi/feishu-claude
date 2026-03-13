# Feishu Claude Code Bridge

[中文文档](./README.zh.md)

A bridge service that connects **Feishu (Lark)** to **Claude Code**, letting you control your local development environment from your phone via Feishu messages.

## Features

- **Chat with Claude Code** in Feishu — full streaming output, rendered as interactive cards
- **Per-project context isolation** — each Feishu group = one project = independent Claude session
- **Auto-create groups** — when you start a new Claude terminal session on your computer, a Feishu group is automatically created and linked, so you can seamlessly continue on your phone
- **Session resume** — `/resume <session_id>` links an existing Claude session to a group
- **Loop tasks** — `/loop 5m <prompt>` for recurring scheduled prompts
- **Persistence** — group→session mappings and loop tasks survive service restarts
- **pm2 + launchd** — runs persistently, auto-restarts on crash, survives reboots

## Architecture

```
Phone (Feishu app)
      │  messages
      ▼
Feishu WebSocket (long-poll)
      │
      ▼
Bridge Service (Node.js, this repo)
      │  Claude Agent SDK
      ▼
Claude Code (local process)
      │  tools: file read/write, bash, browser, etc.
      ▼
Your codebase
```

## Prerequisites

- **Node.js** ≥ 22
- **Claude Code** installed and authenticated (`claude` CLI available, `ANTHROPIC_AUTH_TOKEN` set)
- **Feishu developer account** with a bot app created
- **pm2** (optional, for production): `npm install -g pm2`

## Setup

### 1. Clone and install

```bash
git clone https://github.com/YOUR_USERNAME/feishu-claude.git
cd feishu-claude
npm install
```

### 2. Create Feishu bot app

1. Go to [Feishu Open Platform](https://open.feishu.cn/app)
2. Create a new app → **Custom App**
3. Enable **Bot** capability
4. Under **Permissions**, enable:
   - `im:message` (send/receive messages)
   - `im:chat` (create/manage groups)
   - `contact:user.id:readonly` (user identity)
5. Under **Event Subscriptions**, enable:
   - `im.message.receive_v1` (receive messages)
6. Copy your **App ID** and **App Secret**

### 3. Configure

```bash
cp config.example.json config.json
```

Edit `config.json`:

```json
{
  "feishu": {
    "appId": "cli_your_app_id",
    "appSecret": "your_app_secret",
    "mode": "websocket"
  },
  "claude": {
    "defaultCwd": "/Users/you/projects",
    "maxTurns": 50,
    "maxBudgetUsd": 5.0,
    "allowedProjects": {
      "myapp": "/Users/you/projects/myapp",
      "backend": "/Users/you/projects/backend"
    }
  },
  "ownerOpenId": "ou_your_feishu_open_id",
  "allowedUsers": []
}
```

**`ownerOpenId`**: Your Feishu user open_id. Required for auto-creating groups. To find it: start the service, send any message to the bot, and check the logs — it prints the sender's open_id.

**`allowedUsers`**: Whitelist of open_ids who can use the bot. Empty array = allow everyone who messages the bot.

### 4. Build and run

```bash
npm run build
npm start
```

Or with pm2 for production:

```bash
pm2 start ecosystem.config.cjs
pm2 save

# Enable auto-start on boot (run the command pm2 outputs):
pm2 startup
```

## Commands

| Command | Description |
|---------|-------------|
| `/help` | Show all commands |
| `/session` | Show current session ID |
| `/resume <id>` | Resume an existing Claude session |
| `/new` | Clear current project context (start fresh) |
| `/cd <path or name>` | Switch working directory |
| `/loop <interval> <prompt>` | Schedule a recurring task (e.g. `/loop 5m check for errors`) |
| `/loop list` | List active loop tasks |
| `/loop stop <id>` | Stop a loop task |
| `/status` | Show service status |

## How It Works

### One group = one project = one context

Each Feishu group maintains an independent Claude session. Switching groups switches project context. Creating a new group starts a clean context.

### Auto session linking

When you run `claude` in a terminal, the service detects the new session via `~/.claude/projects/` filesystem watch and automatically creates a Feishu group. You'll receive an invite — open the group on your phone and continue the conversation.

### Session persistence

Group→session mappings are saved to `data/groups.json`. On restart, existing groups are restored without creating duplicates.

## Project Structure

```
feishu-claude/
├── src/
│   ├── main.ts                    # Entry point
│   ├── core/
│   │   ├── config-schema.ts       # Config types and loader
│   │   ├── logger.ts              # Structured logger
│   │   └── dedup.ts               # Message deduplication
│   ├── claude/
│   │   ├── agent.ts               # Claude Agent SDK runner
│   │   ├── session-manager.ts     # Per-project session state
│   │   ├── session-watcher.ts     # Auto-create groups for new sessions
│   │   ├── commands.ts            # /command handlers
│   │   ├── loop.ts                # Recurring task scheduler
│   │   └── formatter.ts           # Feishu card formatter
│   └── messaging/
│       └── dispatch.ts            # Incoming message router
├── config.example.json
├── ecosystem.config.cjs           # pm2 config
├── start.sh                       # Start script (sources shell env)
└── tsconfig.json
```

## License

MIT
