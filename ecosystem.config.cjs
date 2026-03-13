const path = require("path");
const ROOT = __dirname;

module.exports = {
  apps: [{
    name: "feishu-claude",
    script: "start.sh",
    cwd: ROOT,
    interpreter: "bash",
    env: {
      NODE_ENV: "production",
    },
    autorestart: true,
    max_restarts: 10,
    restart_delay: 5000,
    log_file: path.join(ROOT, "data/feishu-claude.log"),
    error_file: path.join(ROOT, "data/feishu-claude-error.log"),
    merge_logs: true,
    log_date_format: "YYYY-MM-DD HH:mm:ss",
    watch: false,
  }],
};
