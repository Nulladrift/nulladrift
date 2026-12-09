# Client policy formats

`nulladrift policy export` writes MCP allowlists, and plugin marketplace allowlists, in each
client's own format. This page records what each format is, where it was read, and what was not
documented, so a change on a vendor's side can be checked against it. The MCP keys were read on
**30 November 2026**, the plugin keys on **8 December 2026**. Recheck a client's page before
relying on a detail marked "not documented".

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
| A plugin is allowed by the marketplace it comes from, written as the repository declares it | No client keeps an allowlist of plugins. An entry that differs from the developer's declared source in `ref` or `path` would refuse the marketplace |
| A marketplace whose `ref` is not a full commit, and a plugin source that is not a commit or an exact version, is reported, not refused | It can change with nothing in the repository changing. `--strict` fails on it |
| A marketplace in the repository, or declared inline in the settings, is left out | An allowlist names a local marketplace by its absolute path, which differs per checkout |
| A plugin is never force-enabled | Approving a plugin allows it; `enabledPlugins: true` would install it on every machine |
| A server a plugin brings is allowed only with its plugin, and by the same rules as any server | Claude Code and Copilot check every server a plugin adds against the managed allowlist. One that runs a file in the plugin names `${CLAUDE_PLUGIN_ROOT}`, a different folder on every machine, so it is left out |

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
- **Plugin servers:** checked too: "Claude Code also checks every server a user, a plugin, or
  claude.ai adds". Whether `${CLAUDE_PLUGIN_ROOT}` is substituted before the check is not
  documented.

**Plugins** (source: <https://code.claude.com/docs/en/plugins/org.md>, read 8 December 2026):

- **`strictKnownMarketplaces`** (alias `allowedMarketplaces` from v2.1.232): an allowlist of
  marketplace sources. `github` and `git` entries match `repo` or `url`, `ref` and `path`
  exactly, "or be absent on both sides"; `url` entries by `url`; `file` and `directory` by an
  absolute `path`. `[]` refuses every source, the official marketplace included. It "doesn't ...
  restrict entries inside an allowed marketplace". Drop-ins combine the lists.
- **`enabledPlugins`:** `true` force-enables, `false` "blocks at every scope and hides the
  plugin". Nulladrift writes `false` for a refused plugin and never `true`.
- **`disableCommandPluginSources`:** "Blocks plugins with a `command` source from installing,
  updating, or loading".
- **Not written:** `extraKnownMarketplaces`, `blockedMarketplaces`, `disableSideloadFlags`
  (`--plugin-dir` gets round the allowlist without it), and `{ "source": "skills-dir" }`, without
  which plugins kept in a skills folder stop loading under any allowlist.
- **Server-managed settings win:** "If server-managed settings deliver even one unrelated policy
  key, Claude Code ignores the plugin keys in an MDM policy or managed settings file". An
  organization on server-managed settings pastes the keys there.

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

**Plugins** (sources:
<https://docs.github.com/en/copilot/reference/enterprise-administrators/enterprise-managed-settings>,
<https://docs.github.com/en/copilot/how-tos/administer-copilot/manage-for-enterprise/use-managed-settings/manage-plugin-marketplaces-and-plugins>,
read 8 December 2026):

- The same `strictKnownMarketplaces` and `enabledPlugins` as Claude Code, in the same file. They
  apply in Copilot CLI, VS Code, the Copilot app and the cloud agent on GitHub Actions, not in the
  cloud agent's sandbox.
- "Plugin-provided servers must satisfy those rules too": a plugin's server is checked against
  `allowedMcpServers`.
- **Not documented:** whether `strictKnownMarketplaces` compares `ref`, and the value format of VS
  Code's `ChatStrictMarketplaces` device policy, which is not generated.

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
- **Nothing approved:** written as `mcp_servers = {}` (from 0.24.0). Before, the export wrote no
  table at all, which Codex reads as allowing every server.

**Plugins** (sources: <https://learn.chatgpt.com/docs/enterprise/managed-configuration.md>, and
Codex's source at commit `04710249`, read 8 December 2026):

- **Marketplaces:** `[marketplaces] restrict_to_allowed_sources = true`, and one
  `[marketplaces.allowed_sources.<rule>]` per approved marketplace: `source = "git"` with `url` and,
  when the configuration names one, a `ref` that must be equal; or `source = "local"` with an
  absolute `path`. Codex has no rule for a marketplace file fetched from a URL, and drops a
  repository's own `.agents/plugins/marketplace.json` while sources are restricted. Rule names are
  `nd-` and a hash of the rule.
- **Plugin servers:** the top-level `mcp_servers` does not apply to them, but an empty top-level
  table disables them too (`apply_plugin_mcp_server_requirements` in `core/src/config/mod.rs`).
  Each approved plugin's servers are listed under
  `[plugins."<name>@<marketplace>".mcp_servers.<server>.identity]`, by the server's own name. Once
  any plugin's table has `mcp_servers`, Codex disables every server of a plugin not listed, so an
  approved plugin with no server to name gets `mcp_servers = {}`. When only plugin servers are
  approved, the top level lists one server that matches nothing, at an `.invalid` address, instead
  of an empty table.
- **No setting refuses one plugin**, so a refused plugin is named in a note.

## Not covered

| Client | Why |
|---|---|
| Gemini CLI | Its central allowlist is a preview that covers remote servers only |
| Devin Desktop (formerly Windsurf) | Team allowlists exist, but the format was not checked. Plugin policy (`forbiddenPlugins`, `requiredPlugins`, `optionalPlugins`) is a manifest edited in Devin's web app, with no file to deploy, and it fails open when the manifest can't be fetched; `policy export` names Devin plugins as left out |
| Claude Desktop | Allowlists extensions, not MCP servers by command |
| Zed, Continue | No central MCP control found |
| Roo Code, Kiro, Amazon Q Developer, Cline | Their MCP configs are read (from 0.21.0), but no policy is written for them, and this page has not recorded whether each has a central MCP allowlist |
| Antigravity | Its MCP configs are read (after 0.25.0), but no policy is written for it. Its enterprise admin controls have an MCP allowlist (`mcp_allowlist`, named in Antigravity CLI's changelog), whose format was not checked |
