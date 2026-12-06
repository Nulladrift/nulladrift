# Client policy formats

`nulladrift policy export` writes MCP allowlists in each client's own format. This page records
what each format is, where it was read, and what was not documented, so a change on a vendor's
side can be checked against it. Everything here was read on **30 November 2026**. Recheck a
client's page before relying on a detail marked "not documented".

A policy names servers by how they start (command and arguments) or where they are reached (URL).
No client compares a tool's definition, so a server that changes a tool under the same name still
starts. `nulladrift check` in CI is what catches that.

## Rules that apply to every format

| Rule | Why |
|---|---|
| A server whose command or URL holds `REDACTED` is left out | The lock replaced a credential, so the value a client compares is unknown. A wildcard in its place would allow any value |
| A server whose command, arguments or URL hold a line break or other control character is left out (0.19.0) | No real command or address holds one, and no client can match it. Cursor's dashboard list is one entry per line, so a line break would become a second entry of the lock's choosing |
| A server whose command or URL holds a variable (`${VAR}`, `$VAR`) is left out | Claude Code expands variables on both sides from different environments, and Copilot refuses a server whose command still holds one. An entry with a variable means something different on each machine |
| `serverName` is never used | Every client that has it documents it as a label, not a security control |
| Two servers started the same way become one entry | The client compares the command, not the name |
| A version left to the registry is reported, not refused | `npx -y pkg` allows every future release of `pkg`. `--strict` fails on it |

## Claude Code

Source: <https://code.claude.com/docs/en/managed-mcp>, <https://code.claude.com/docs/en/managed-settings>.

- **File:** `managed-settings.json`, or a drop-in in `managed-settings.d/` beside it. Drop-ins merge
  after the main file in alphabetical order; lists are combined and single values replaced.
  Nulladrift writes `managed-settings.d/50-nulladrift.json`, so it never replaces an administrator's
  own settings.
- **Paths:** `/Library/Application Support/ClaudeCode/` (macOS), `/etc/claude-code/` (Linux, WSL),
  `C:\Program Files\ClaudeCode\` (Windows). MDM alternatives: the `com.anthropic.claudecode`
  preferences domain, and `HKLM\SOFTWARE\Policies\ClaudeCode` value `Settings`.
- **Keys:** `allowedMcpServers` and `deniedMcpServers`, arrays of objects with exactly one of
  `serverCommand` (array: command, then each argument), `serverUrl`, `serverName`.
  `allowManagedMcpServersOnly: true` ignores allowlists from user, project and local settings;
  it is read from every administrator source from v2.1.273.
- **Matching:**
  - Commands match exactly, every argument in order.
  - `env` is not compared.
  - Whether `cwd` is compared is not documented.
  - URLs allow `*` wildcards, so Nulladrift leaves out a URL that contains a literal `*`.
  - With no port, a URL matches only the scheme's default port.
  - Once the allowlist has a `serverCommand` entry, every stdio server must match one; the same
    holds for `serverUrl` and remote servers.
- **Semantics:** an unset allowlist allows everything; `[]` allows nothing; the denylist always
  wins and merges from every scope.

## GitHub Copilot (Copilot app, Copilot CLI, VS Code)

Source:
- <https://docs.github.com/en/copilot/how-tos/administer-copilot/manage-mcp-usage/configure-enterprise-allowlist>
- <https://github.blog/changelog/2026-08-06-mcp-allowlists-in-enterprise-managed-settings>
- <https://code.visualstudio.com/docs/enterprise/ai-settings>

- **File:** `copilot/managed-settings.json`, on the default branch of the organization's
  `.github-private` repository, or delivered by MDM.
- **Keys:** `allowedMcpServers` and `deniedMcpServers`, each entry with exactly one of `serverUrl`
  (wildcards allowed), `serverCommand` (exact, no wildcards), `serverName`.
- **Evaluation order:**
  1. Built-in servers, such as the GitHub MCP server, are always allowed.
  2. A denylist match is refused.
  3. With an allowlist set, a server that matches no entry is refused.
  4. A server whose command or URL holds an unresolved variable is refused.
- **Other behaviour:**
  - A malformed policy is treated as an empty allowlist.
  - With several layers, a server must pass every layer that defines one.
  - VS Code checks commands and URLs again after variable resolution.
- **Not generated:** VS Code's device policies `ChatAllowedMcpServers` and `ChatDeniedMcpServers`.
  Their value format is not documented. The Copilot file above is enforced in VS Code too, and
  where both are set, the enterprise-managed setting wins.

## Cursor (Enterprise)

Source: <https://cursor.com/docs/enterprise/model-and-integration-management>.

- **Dashboard:** MCP Configuration, MCP Allowlist, takes command strings and URLs. Nulladrift
  writes these one per line in `cursor/dashboard-allowlist.txt`.
- **File:** `~/.cursor/permissions.json`, distributed by MDM, with `mcpAllowlist` as an array of
  `server:tool` strings. Nulladrift writes `<command string>:*`. The dashboard takes precedence over
  the file, and they do not merge.
- **Matching:**
  - A stdio server matches "the `command` value and all `args` values joined with spaces".
  - `*` matches any sequence of characters, and there is no escape for it.
- **What Nulladrift does differently from Cursor's own examples:**
  - Cursor's docs suggest a leading `*`, because a shell may resolve `npx` to a full path.
    Nulladrift writes entries exactly instead. A leading `*` makes an entry a suffix match, and
    `sh -c "anything; npx -y pkg"` ends the same way. Where Cursor resolves the full path, add that
    form by hand.
  - A server with a space inside an argument is left out, because `["a b"]` and `["a", "b"]` join to
    the same string. So is any `*`.
- **Not documented:**
  - How a URL, which contains `:`, is written in `permissions.json`. Remote servers and commands
    containing `:` go in the dashboard list only.
  - A full example of `permissions.json`.

## Codex

Source: <https://learn.chatgpt.com/docs/enterprise/managed-configuration.md>.

- **File:** `requirements.toml`, edited in the Admin Console (Agent security, Edit as TOML) or at
  `/etc/codex/requirements.toml`.
- **Format:** `[mcp_servers.<name>.identity]`, with either `url = "..."` or
  `command = { executable = "...", args = [{ match = "exact", value = "..." }, ...] }`. The executable,
  the argument count and each argument in order must match. Argument rules can be `exact`,
  `prefix` or `regex`; Nulladrift writes `exact` only.
- **Matching:** Codex enables a server only when both its name and its identity match, so the
  server must be named in the user's Codex config as it is in `mcp.lock`.
  - There is no denylist: anything not listed is disabled.
  - An empty `mcp_servers` table disables every server.
  - `cwd` and `env` are not inspected.
- **Written on one line per entry:** TOML 1.0 does not allow line breaks inside an inline table.
  The documentation's own example spans lines, which needs a TOML 1.1 parser.
- **Compared by `policy check`** (from 0.21.0), both copies read as TOML: each server's name
  with its identity, so a deployed file laid out differently from the export still matches, and a
  `prefix` or `regex` rule, or a bare `command`, is reported as allowing more than the lock
  approves. An entry Codex cannot read (a regex rule with `value`, a matcher with extra keys) is
  reported too. Other requirements in the file are not compared.

## Not covered

| Client | Why |
|---|---|
| Gemini CLI | Its central allowlist is a preview that covers remote servers only |
| Devin Desktop (formerly Windsurf) | Team allowlists exist, but the format was not checked |
| Claude Desktop | Allowlists extensions, not MCP servers by command |
| Zed, Continue | No central MCP control found |
