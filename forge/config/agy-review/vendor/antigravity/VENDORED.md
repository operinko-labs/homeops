Vendored from https://github.com/anderson-spider/spider-claude-mods
path plugins/antigravity at commit 45b1734768aa0ce1decf670675e5374496baa74f (plugin v3.0.0).
LICENSE is the repository-root MIT license.

Modified for agy-review, each change marked "agy-review addition" in the code: a `--repo-tools <server script>` flag
(cli/main.ts, cli/run.ts) runs ../../repo-tools.ts as the session's MCP server `repo` (cli/acp.ts passes `mcpServers`),
the read-only rules name its tools (cli/run.ts rulesOf), and the policy allows mcp_repo_grep, mcp_repo_find_files and
mcp_repo_list_dir by name, and agy's call_mcp_tool when it names one of those three on the server `repo` (newer agy
lazy-loads MCP tools and calls them that way, as an "execute" action) (cli/policy.ts). agy 1.5's CLI has no search tools of its own, only read_file and
run_command, which the read-only policy refuses. Everything else is unmodified.
