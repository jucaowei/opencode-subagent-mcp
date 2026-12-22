# DeepSeek MCP 0.2.0-local.3

基于 opencode-subagent-mcp 0.2.0，使用上级目录的 node_modules。更新上游时需复核本地修改。

OpenCode 2 默认 auto 会话不附加全局允许规则。指定 tools 时，插件从拒绝全部开始，只开启所列工具对应的权限，叠加敏感文件和危险命令规则。OpenCode 会对原生权限规则求值并管理项目批准。工具白名单、文件匹配和命令模式不能提供操作系统隔离。仅在可信项目运行。

status 支持 timeout_seconds，取值 0 到 120，默认立即返回。include_result 默认为 false。设为 true 后可读取终态的 result.text、result.structured、result.error、result.fullOutputPath 等字段。顶层 usage 包含 total。查询和超时不会重新调用模型或取消任务。已移除独立的 wait 工具与 auto_recover 参数。

同一 ID 仅缓存最近一轮最终报告，包含回复正文，文件权限 0600。下一轮开始时清除上一轮缓存。history 和默认 status 不返回正文。旧版任务可用 recover 的 inspect_only=true 从原目录导入已有报告。恢复执行需要显式传入原始目录和 message。权限事件仅记录当轮插件收到的最近 20 条。

OPENCODE_SUBAGENT_RETRY_SECONDS 限制单次服务端退避，零或不设置表示不加限制。
OPENCODE_SUBAGENT_STATE_DIR 可覆盖 ~/.local/state/opencode-subagent-mcp/jobs。元数据包含工作目录及任务标题，无自动过期。请勿在标题中写入秘密。

在本目录运行 node --test *.test.mjs 做离线验证。回滚时从对应时间的 backups 目录恢复 default-high.mjs 和 SKILL.md。重启 MCP 客户端。
