# 飞书 Claude Code 桥接服务

将**飞书（Lark）**与 **Claude Code** 打通的桥接服务，让你随时随地通过手机飞书消息控制本地开发环境。

## 功能特性

- **在飞书里和 Claude Code 对话** — 完整流式输出，以交互卡片形式呈现
- **项目上下文隔离** — 一个飞书群 = 一个项目 = 独立的 Claude 会话
- **自动创建群组** — 电脑新开 Claude 终端时，自动创建飞书群并关联会话，手机无缝接续
- **会话恢复** — `/resume <session_id>` 将现有 Claude 会话绑定到群组
- **定时任务** — `/loop 5m <提示词>` 创建周期性执行的 Claude 任务
- **持久化** — 群组与会话的映射关系、定时任务在服务重启后自动恢复
- **pm2 + launchd** — 后台持久运行，崩溃自动重启，开机自启

## 架构

```
手机（飞书 App）
      │  消息
      ▼
飞书 WebSocket 长连接
      │
      ▼
桥接服务（Node.js，本仓库）
      │  Claude Agent SDK
      ▼
Claude Code（本地进程）
      │  工具：文件读写、bash、浏览器等
      ▼
你的代码库
```

## 前置要求

- **Node.js** ≥ 22
- **Claude Code** 已安装并完成认证（`claude` 命令可用，`ANTHROPIC_AUTH_TOKEN` 已设置）
- **飞书开放平台账号**，并已创建机器人应用
- **pm2**（可选，生产环境推荐）：`npm install -g pm2`

## 安装配置

### 1. 克隆并安装依赖

```bash
git clone https://github.com/daxiondi/feishu-claude.git
cd feishu-claude
npm install
```

### 2. 创建飞书机器人应用

1. 进入[飞书开放平台](https://open.feishu.cn/app)
2. 新建应用 → **自建应用**
3. 开启**机器人**能力
4. 在**权限管理**中开启：
   - `im:message`（发送和接收消息）
   - `im:chat`（创建和管理群组）
   - `contact:user.id:readonly`（获取用户身份）
5. 在**事件订阅**中开启：
   - `im.message.receive_v1`（接收消息事件）
6. 复制 **App ID** 和 **App Secret**

### 3. 配置文件

```bash
cp config.example.json config.json
```

编辑 `config.json`：

```json
{
  "feishu": {
    "appId": "cli_你的app_id",
    "appSecret": "你的app_secret",
    "mode": "websocket"
  },
  "claude": {
    "defaultCwd": "/Users/你的用户名/projects",
    "maxTurns": 50,
    "maxBudgetUsd": 5.0,
    "allowedProjects": {
      "myapp": "/Users/你的用户名/projects/myapp",
      "backend": "/Users/你的用户名/projects/backend"
    }
  },
  "ownerOpenId": "ou_你的飞书open_id",
  "allowedUsers": []
}
```

**`ownerOpenId`**：你的飞书用户 open_id，用于自动创建群组。获取方法：启动服务后向机器人发一条消息，查看日志中打印的 sender open_id。

**`allowedUsers`**：允许使用机器人的 open_id 白名单。留空数组表示允许所有人。

**`allowedProjects`**：命名项目目录，配合 `/cd` 命令使用。

### 4. 构建并运行

**开发模式：**

```bash
npm run build
npm start
```

**生产模式（pm2）：**

```bash
npm run build
pm2 start ecosystem.config.cjs
pm2 save

# 配置开机自启（执行 pm2 startup 输出的那条命令）：
pm2 startup
```

## 命令列表

| 命令 | 说明 |
|------|------|
| `/help` | 显示所有命令 |
| `/session` | 查看当前会话 ID |
| `/resume <id>` | 恢复已有的 Claude 会话 |
| `/new` | 清除当前项目上下文（重新开始） |
| `/cd <路径或名称>` | 切换工作目录 |
| `/loop <间隔> <提示词>` | 创建定时任务（如 `/loop 5m 检查有没有报错`） |
| `/loop list` | 查看当前定时任务 |
| `/loop stop <id>` | 停止某个定时任务 |
| `/status` | 查看服务状态 |

## 工作原理

### 一群一项目一上下文

每个飞书群维护独立的 Claude 会话。切换群组即切换项目上下文。新建群组即开始全新上下文。

### 自动会话关联

在终端运行 `claude` 时，服务通过监听 `~/.claude/projects/` 目录变化检测到新会话，自动创建飞书群并邀请你加入。手机收到群邀请后即可在群里接续电脑上的对话。

### 持久化

群组与会话的映射关系保存在 `data/groups.json`。服务重启后自动恢复，不会重复创建群组。

## 项目结构

```
feishu-claude/
├── src/
│   ├── main.ts                    # 入口
│   ├── core/
│   │   ├── config-schema.ts       # 配置类型与加载
│   │   ├── logger.ts              # 日志
│   │   └── dedup.ts               # 消息去重
│   ├── claude/
│   │   ├── agent.ts               # Claude Agent SDK 执行器
│   │   ├── session-manager.ts     # 每项目会话状态管理
│   │   ├── session-watcher.ts     # 监听新会话，自动建群
│   │   ├── commands.ts            # /命令处理器
│   │   ├── loop.ts                # 定时任务调度器
│   │   └── formatter.ts           # 飞书卡片格式化
│   └── messaging/
│       └── dispatch.ts            # 消息路由分发
├── config.example.json            # 配置示例
├── ecosystem.config.cjs           # pm2 配置
├── start.sh                       # 启动脚本（加载 shell 环境变量）
└── tsconfig.json
```

## License

MIT
