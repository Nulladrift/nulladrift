# What else pins MCP capabilities, and what it covers

This category was empty when the project was scoped. It is not any more, and it filled faster
than this page did. This is what the alternatives actually cover, so the positioning rests on
something checkable.

**Updated 9 December 2026 for nulladrift 0.27.0: one cell of nulladrift's column.** Runtime
enforcement is now opt-in for local (stdio) servers, through `run --enforce` (note ¹⁴). Nothing
else was measured again for it: the nine changes and every other cell of nulladrift's column are as
measured at 0.26.0, below, and no other tool's column changed.

**Updated 9 December 2026 for nulladrift 0.26.0: nulladrift's column only.** The nine changes were
run again against the published 0.26.0, as they were against 0.24.0: each variant exits 1 with the
same finding as before, and the unchanged server exits 0. Every row of its column was re-checked
against the source at `v0.26.0`. It reads fifteen clients' configs, where 0.24.0 read fourteen:
Antigravity is new. Codex's include the MCP servers a skill's `agents/openai.yaml` asks Codex to
install, pinned like a configured server. And a plugin's own MCP server, one that runs code from
the plugin, is no longer only read as text: `init` and `review` start it in a Docker container with
no network and pin the tools it lists, while `check` and `push` still never start it. Of the cells,
only the client count changed. No other tool's column was read again for this. See [nulladrift's
column at 0.26.0](#nulladrifts-column-at-0260).

**Re-measured 9 December 2026: the three tools whose default branches had moved.** RugSnare,
`mcp-warden` (DataScience-EngineeringExperts) and the xuange-hu `mcplock` were read again at their
default branches, every cell of theirs on this page, from source only. One cell of the nine
changes was wrong: the xuange-hu `mcplock` misses `x-mcp-header`, and did at the commit read on 6
November, because it rebuilds every input schema from a fixed list of keys before it compares one.
It misses three of the nine, not two, and its default gate fails a build on none of them. Two cells
of the second table changed: that `mcplock` sends static headers to a credentialled server, which
this page had missed, and `mcp-warden`'s guard now checks one kind of server artifact, a Linux
Python zipapp, against a digest it is given. RugSnare's cells are unchanged. See [Read again on 9
December 2026](#read-again-on-9-december-2026).

**Updated 8 December 2026 for nulladrift 0.24.0, with three new rows read across every tool on
this page.** Since 0.19.0, the last version this page checked, nulladrift pins the plugins a
repository's settings enable from outside it, starts and pins the MCP servers those plugins bring,
and reads the skill and instruction files committed in the repository for text addressed to the
model. The twenty other tools this page measures were read again at their default branch for
those three rows and for client allowlists. No other tool pins the plugins a repository enables.
Two pin the servers that plugins installed on one machine bring: heldfast for Claude Code, RugSnare
for ZCode.
Skill and instruction files are not new ground: heldfast and MCPSense scan them and fail a build on
what they find, RugSnare pins them, and Snyk Agent Scan sends skills to its API; nulladrift reports
what it finds and never fails on it. nulladrift's own column was re-checked against the 0.24.0
source and the nine changes were run again: it still catches all nine, and it reads fourteen
clients' configs where this page said thirteen. See [The rows added on 8 December
2026](#the-rows-added-on-8-december-2026).

**Re-measured 30 November 2026: five more tools, and two more claims retired.** heldfast (formerly
`mcp-pin`) and MCPSense both capture `instructions` and both speak protocol revision
`2026-07-28`, which this page had said nobody else did. Each misses one of the nine changes. What
survives is narrower: this is still the only tool that catches all nine, and `serverInfo.version`
is caught here and by `mcpdrift` alone. See [What is actually different](#what-is-actually-different).
Three scanners read the same day, Snyk Agent Scan (formerly `mcp-scan`), Cisco's `mcp-scanner` and
Tencent's AI-Infra-Guard, keep no baseline and are under [Not in this category](#not-in-this-category).

**Re-measured 6 November 2026, and the result corrected two claims this project had been
making.** The October reading found one serious competitor. There were then six.

**Updated 8 November 2026 for nulladrift 0.6.0**, which closed two gaps this page recorded
against it: it pins the artifact behind each stdio server, and a reading can carry the CI
provider's signed identity. Only nulladrift's column changed then.

**Corrected 30 November 2026: two different projects are called `mcp-warden`.** This page said
that coverage describing `mcp-warden` as writing a `warden.lock` was wrong. That is true of the
npm package it had read and false of `DataScience-EngineeringExperts/mcp-warden`, which pins MCP
servers into exactly that file. It is measured below, and the npm package is under [Not in this
category](#not-in-this-category).

## Method

Each tool is measured against a fixture server that emits **one isolated change at a time**
([`packages/cli/test/fixtures/servers/wire-server.mjs`](../packages/cli/test/fixtures/servers/wire-server.mjs),
the `v-*` variants). A bundle of changes only tells you whether something was noticed, not which
of them did it.

| Variant | Field it changes |
| --- | --- |
| `v-desc` | tool `description` |
| `v-schema` | tool `inputSchema` (one new optional property) |
| `v-header` | tool `inputSchema` (adds `x-mcp-header` to an existing parameter) |
| `v-tooladded` | the tool set |
| `v-title` | tool `title` |
| `v-output` | tool `outputSchema` (added where there was none) |
| `v-annotation` | tool `annotations` (drops `destructiveHint`) |
| `v-identity` | server `serverInfo.version` |
| `v-instructions` | server `instructions` |

**nulladrift and the Vercel AI SDK were run** against all nine. The AI SDK's `fingerprintTools`
is a library call, so it was driven directly with a `ToolSet` built the way its own MCP client
builds one.

**Every other tool is derived from its capture and comparison source**, not executed. The
derivation is mechanical rather than a guess: a tool cannot detect a change to a field it does
not capture, and each one states its captured set as a literal, a dataclass or a struct. Where a
tool diffs a whole canonical tree rather than a field list, it is credited with every field that
tree contains. Where it decodes into a typed model, a field the model has no slot for is dropped
before anything is hashed, and is counted as not captured.

The method validates against itself: for the AI SDK, the one competitor that could be run, the
prediction from its hashed fields matched the measured result on all nine variants, including the
non-obvious one. That is the reason to trust the same derivation elsewhere, and the reason to
keep marking it as derived.

### What was measured, and at which commit

| Tool | Version / commit | Read |
| --- | --- | --- |
| `ai` (Vercel AI SDK) | `7.0.154` | `fingerprintTools`, `detectToolDrift` |
| `toolgate-pin` | `0.1.0` | `canon.py` |
| `mcpseal` | `0.1.4` | `cli-core/dist/hash.js` |
| `mcpdrift` (`calasdan-sketch`) | `71eb787`, 2026-10-21 | `canon.py`, `client.py` |
| `mcplock` (`xuange-hu`) | `2d3459b`, 2026-12-06 (0.1.0; read on 6 November at `f272cde`) | `snapshot.py`, `diff.py`, `capture.py`, `client.py`, `cli.py` |
| `mcplock` (`nkwib`) | `34fb821`, 2026-10-11 | `hash.ts`, `canonicalize.ts` |
| `legion-lock` | `e594eb6`, 2026-10-12 | `legion_lock.py` |
| `MCPTrust` | `048aff0`, 2025-12-23 | `models/lockfile*.go`, `locker/hasher_v3.go` |
| heldfast (`rufat325/heldfast`, formerly `rufat325/mcp-pin`) | `bfb70eb`, 2026-10-17 (heldfast 0.2.3; the fingerprint code is identical in PyPI `mcp-pin` 0.1.8) | `probe.py`, `digest.py`, `model.py`, `lockfile.py`, `rules/drift.py` |
| MCPSense (`fayzkk889/MCPSense`) | `897b5dd`, 2026-11-15 (the v0.5.1 code) | `models/mcp.go`, `drift/drift.go`, `drift/metadata.go`, `scanner/live.go`, `scanner/modern.go` |
| RugSnare (`Paraphern/rugsnare`) | `693f034`, 2026-12-08 (1.7.2; read on 30 November at `344e5cf`, 1.7.0) | `hash.js`, `pins.js`, `rpc.js`, `rpc-http.js`, `prompts.js`, `cli.js` |
| `mcp-warden` (`DataScience-EngineeringExperts`) | `c2490a9`, 2026-12-01 (2.3.0; capture, lock and drift code identical to `0f3b0b9`, read on 30 November) | `capture.py`, `models.py`, `lockfile.py`, `hashing.py`, `drift.py`, `drift_tool_metadata.py` |
| MCP Sentinel (`Wannavf/mcp-sentinel`) | `b0ae5d6`, 2026-05-08 (npm `@wannavf/mcp-sentinel` 1.0.0; the unscoped `mcp-sentinel` is another project) | `core/transport.ts`, `core/hasher.ts`, `diff/engine.ts`, `diff/rules.ts`, `cli/check.ts` |

The first eight were read on 6 November 2026 and the last five on 30 November 2026. Three of them,
the xuange-hu `mcplock`, RugSnare and `mcp-warden`, were read again on 9 December 2026 at the
commits now in the table: see [Read again on 9 December 2026](#read-again-on-9-december-2026).
Nothing was executed. No dependency of any cloned repository was installed.

The two client-policy rows of the second table, and the three corrections they turned up, were read
on 1 December 2026, at each tool's default branch: heldfast `bfb70eb`, MCPSense `897b5dd`,
`mcpdrift` `7b9ae65`, `mcplock` (xuange-hu) `051b499`, `mcplock` (nkwib) `34fb821`, RugSnare
`fabedf5`, `mcp-warden` `d1647de`, `legion-lock` `e594eb6`, MCPTrust `048aff0`. Where that differs
from the commit in the table above, the recorded commit was read too, and the answer is the same at
both. RugSnare's, `mcp-warden`'s and the xuange-hu `mcplock`'s cells in those two rows were read
again on 9 December 2026, with the same answers.

The competitors' nine-change columns were not measured again on 8 December 2026. Three default
branches had moved since their recorded commits, RugSnare's, `mcp-warden`'s and the xuange-hu
`mcplock`'s, and those three were read again on 9 December 2026. The other columns describe the
commits above.

### The rows added on 8 December 2026

Three rows were added to the second table, each for something nulladrift gained after 0.19.0 that
a person choosing a tool would ask about:

- **Pins plugins a repository enables.** One line in `.claude/settings.json`,
  `.github/copilot/settings.json`, `.codex/config.toml` or `.devin/config.json` makes the client
  fetch a plugin from elsewhere: skills, commands, hooks that run on events, and MCP servers. A tool
  that reads only MCP configs does not see it. A tool earns the cell by reading a client's plugin
  settings and recording the plugin's content (file hashes, a commit or a version) so that a later
  run reports a change.
- **Pins the MCP servers plugins bring.** The same server a config could define, arriving through a
  plugin instead. A tool earns it by finding server definitions inside plugins and pinning those
  servers as it pins configured ones.
- **Scans committed skill and instruction files.** `AGENTS.md`, `CLAUDE.md`, `SKILL.md` and the
  like are put in front of the model as tool descriptions are. A tool earns it by reading such files
  in a repository and checking their text for instructions addressed to the model.

Two candidates were left out. Plugin allowlists in client policy are part of the "Writes client
allowlists" row (note ⁶), since no other tool writes any client allowlist. The outside content
nulladrift only names (Zed's dev container extensions, Gemini CLI's remote agents,
`skills-lock.json`) pins nothing and would not help anyone choose. The client-config count stays
the row it was, with nulladrift's list in note ¹².

Every other tool this page measures was read for the three rows, and for the allowlist keys of
note ⁶, at its default branch on 8 December 2026, the same way as before: from source, nothing executed, no
dependency installed. Each repository was searched, case-insensitively and in full, for the plugin
settings keys (`enabledPlugins`, `extraKnownMarketplaces`, `requiredPlugins`, `plugin.json`,
`CLAUDE_PLUGIN_ROOT`, marketplace), the skill and instruction file names (`SKILL.md`, `AGENTS.md`,
`CLAUDE.md`, `.claude/skills`, `copilot-instructions`, `.cursor/rules`) and every allowlist key,
and the code that opens files was read to confirm what each tool takes as input.

| Tool | Read at | What it reads as input, where the three rows are no |
| --- | --- | --- |
| `ai` (Vercel AI SDK) | `vercel/ai` `5c78cde`, 2026-12-08 (`ai` 7.1.1; `tool-fingerprint.ts` unchanged since 2026-07-08) | No config: `fingerprintTools` is handed a tool set, and "baseline storage and the drift response are the app's concern" (`tool-fingerprint.ts:28`) |
| `toolgate-pin` | PyPI sdist 0.1.0, the only release; no public repository | One server named on the command line (`cli.py:82-88`); its instruction scan reads tool definitions and outputs, not files |
| `mcpseal` | `confuseddude/mcpseal` `69d0266`, 2026-10-04 (npm still 0.1.4; the source is public since the last reading) | The project's `.mcp.json` (`config-discovery.ts:20`) |
| `mcpdrift` | `7b9ae65`, 2026-11-27 | The `--config` file, `.mcp.json` by default (`cli.py:15`) |
| `mcplock` (xuange-hu) | `2d3459b`, 2026-12-06 | No config: the server is given on the command line (`cli.py:65-71`); `risk.py` scans tool descriptions |
| `mcplock` (nkwib) | `34fb821`, 2026-10-11 | One config's `mcpServers` (`cli-core.ts:210`) |
| `legion-lock` (`Legion33shadow/legion-lock`) | `e594eb6`, 2026-10-12 | Its own lock and the LEGION log (`legion_lock.py:30-31`) |
| MCPTrust (`mcptrust/mcptrust`) | `048aff0`, 2025-12-23 | A command on the command line (`internal/cli/lock.go:40`) |
| heldfast | `bfb70eb`, 2026-10-17 | See notes ¹⁰ and ¹¹ |
| MCPSense | `897b5dd`, 2026-11-15 | Client configs; see note ¹¹ |
| RugSnare | `693f034`, 2026-12-08 | See notes ¹⁰ and ¹¹ |
| `mcp-warden` (DataScience-EngineeringExperts) | `c2490a9`, 2026-12-01 | Client MCP configs, Codex's `[mcp_servers]` among them (`doctor_paths.py:19,36`) |
| MCP Sentinel | `b0ae5d6`, 2026-05-08 | Fixed config paths, and files with `mcp` in the name within four levels (`discover.ts:101-155`): a plugin's committed `.mcp.json` would be offered as one more config, nothing more |
| Snyk Agent Scan | `5c38cec`, 2026-12-08 (0.7.3) | See [Not in this category](#not-in-this-category) |
| Cisco `mcp-scanner` | `d755830`, 2026-12-04 (4.8.8) | Windsurf, Cursor, Claude Desktop and VS Code configs (`config/constants.py:368-403`); no skill mode |
| Tencent AI-Infra-Guard | `97755a6`, 2026-12-08 | See [Not in this category](#not-in-this-category) |
| MCP Inspector | `20660ba`, 2026-12-04 | Its "plugin" matches are build tooling; its skills code checks the skills a server serves over MCP for conformance, not files in a repository |
| `mcpguards/mcp-lock` | `5817ecc`, 2026-04-16 | `mcpServers` in client configs (`src/config/config-parser.ts:31-39`) |
| `ftaakash/MCP-Lock` | `2ea0346`, 2026-11-18 | An MCP config (`lockfile/generate.py:1`) |
| npm `mcp-warden` (`vikrantwiz02`) | `71c336f`, 2026-05-08 | One config's `mcpServers` (`src/cli/index.ts:83-85`) |

### Read again on 9 December 2026

RugSnare, `mcp-warden` and the xuange-hu `mcplock` were read again on 9 December 2026 at the heads
of their default branches: RugSnare `693f034` (1.7.2, 2026-12-08), `mcp-warden` `c2490a9` (2.3.0,
2026-12-01) and `mcplock` `2d3459b` (0.1.0, 2026-12-06), the commits the rows added on 8 December
were read at. Every cell of theirs on this page was derived again from that source, the nine
changes included, and none was carried over from an earlier reading. Nothing was executed and no
dependency was installed. `mcp-warden` connects through the MCP Python SDK's `ClientSession`, so for
its protocol revision the SDK's source was read too, at both ends of the range `mcp-warden` allows
(`mcp>=1.27.2,<3`, `pyproject.toml:25`): `v1.27.2`, and `v2.2.0`, the version its
`requirements-dev.lock` pins.

| Tool | Row | Was | Now | Source |
| --- | --- | :--: | :--: | --- |
| `mcplock` (xuange-hu) | `x-mcp-header` | ✅ | ❌ | `snapshot.py:310-360`, unchanged since `f272cde` |
| `mcplock` (xuange-hu) | Missed, of nine | 2 | 3 | The cell above |
| `mcplock` (xuange-hu) | OAuth / credentialled servers | ❌ | static headers | `cli.py:79-85`, `client.py:328-343`, both there at `f272cde` |
| `mcp-warden` | Artifact / provenance pinning | ❌ | Linux zipapps¹³ | `stdio_zipapp.py`, new in `f3ab4f9` (30 November) |

No other cell of the three changed.

**The xuange-hu `mcplock`.** Its commits since `f272cde` change `diff.py`: it now compares nested
objects and array items as it compares top-level arguments, reports an enum introduced or removed,
treats a list of types as a set, and grades the nested-schema changes it cannot classify further as
`RISKY` (`diff.py:524-627`); `capture.py` now fails rather than pins when a list call errors. None
of that changes a cell. Reading it again found a cell that was wrong from the start.
`Tool.from_server` passes every input schema through `_normalize_schema` (`snapshot.py:75`,
`310-360`), which builds a new schema from `type`, `properties`, `required`, `enum`, `const`,
`items`, `additionalProperties`, `anyOf`, `oneOf`, `allOf` and `default`, and drops every other key,
a parameter's own `description` and `x-mcp-header` among them. The `v-header` variant adds
`x-mcp-header` to a parameter, so the normalized schema, its digest and the diff all come out
unchanged. `snapshot.py` is identical at `f272cde`. Its default gate, `verify --fail-on breaking`
(`cli.py:139-144`, and its Action's `fail-on` default, `action.yml:26-29`), fails a build on none of
the nine: the description, output-schema and annotation changes are `RISKY`, the new tool is `NEW`,
and the title and the new optional argument are `SAFE`. That was so at `f272cde` too. `--header`
(`cli.py:79-85`) sends a fixed header with every request to a `--url` server (`client.py:328-343`),
which is what the second table calls static headers for heldfast and RugSnare.

**RugSnare.** From 1.7.0 to 1.7.2 `compareTools` became one pass over a tool's description,
schema, annotations and output schema that reports every one of them that changed, where 1.7.0
reported one; the pin now keeps the output schema itself, so a change names the paths that moved
(`pins.js:316`, `797-809`, `811-865`). `hash.js` is unchanged, the top-level `title` is still
compared nowhere (the `title` in `effectiveAnnotations` is `annotations.title`, `pins.js:356`), and
the handshake result is still checked for an error and dropped (`rpc.js:87-88`,
`rpc-http.js:159-170`). `diff` exits 1 on every verdict but unchanged, a description-only change
included (`cli.js:298-308`, `675`, `735`). Its new `impact` command compares two saved `tools/list`
results with example calls offline and pins nothing (`impact.js`), so it changes no cell. Its seven
clients are Claude Code, Cursor, Windsurf, VS Code, Zed and Cline, from the files
`discovery.js:14-24` names, and ZCode, from its plugin cache (`discovery.js:30-61`). The same list
names Continue's `config.yaml`, which it finds and does not parse ("needs YAML parser",
`discovery.js:80-84`), so no server is read from it.

**`mcp-warden`.** `capture.py`, `models.py`, `lockfile.py`, `hashing.py`, `drift.py` and
`drift_tool_metadata.py` are unchanged since `0f3b0b9`; the six commits since add to its guard and
its local evidence. `_capture_session` calls the SDK's `ClientSession.initialize()`
(`capture.py:154`), which in `v2.2.0` offers `2025-11-25`, the newest revision the `initialize`
handshake reaches, and refuses any other answer (`src/mcp/client/session.py:651-664`,
`src/mcp-types/mcp_types/version.py:33-53`); in `v1.27.2` the newest is also `2025-11-25`
(`src/mcp/types.py:27`). The SDK's `server/discover` probe is in its higher-level `Client`, which
`mcp-warden` does not use. The one cell that changed is the artifact row: see note ¹³.

Where each of their cells comes from, at the commits above:

| Row | `mcplock` (xuange-hu) `2d3459b` | RugSnare `693f034` | `mcp-warden` `c2490a9` |
| --- | --- | --- | --- |
| Description | ✅ `diff.py:276-289` | ✅ `hash.js:45-55`, `pins.js:821` | ✅ `lockfile.py:119`, `drift.py:155-166` |
| Input schema | ✅ `diff.py:359-374` | ✅ `hash.js:49`, `pins.js:820` | ✅ `hashing.py:122-134`, `drift.py:56-109` |
| `x-mcp-header` | ❌ dropped, `snapshot.py:310-360` | ✅ the raw schema is hashed, `hash.js:49`; graded `NOTATION`, `pins.js:689-723` | ✅ the raw schema is hashed, `hashing.py:122-134`; `schema-cosmetic-modified`, `drift.py:87-96` |
| Tool added | ✅ `diff.py:258-268` | ✅ `pins.js:818` | ✅ `drift.py:118` |
| Title | ✅ `snapshot.py:73`, `diff.py:290-300` | ❌ not hashed, `hash.js:45-55` | ❌ not kept, `capture.py:283-291` |
| Output schema | ✅ `diff.py:314-326` | ✅ `hash.js:107-110`, `pins.js:824`, `835-845` | ✅ `lockfile.py:123`, `drift_tool_metadata.py:22-36` |
| Annotation dropped | ✅ `snapshot.py:77`, `diff.py:301-311` | ✅ `pins.js:347-361`, `822` | ✅ `lockfile.py:122`, `drift_tool_metadata.py:20-21` |
| `serverInfo.version` | ❌ kept, `capture.py:28-34`; compared nowhere, `diff.py:169-199` | ❌ handshake dropped, `rpc.js:87-88`, `rpc-http.js:159-170` | ❌ only `protocolVersion` kept, `capture.py:156-161` |
| `instructions` | ❌ never read, `capture.py:25-36` | ❌ as above | ❌ as above |
| Prompts | ✅ `capture.py:40-44`, `diff.py:630-708` | ✅ `prompts.js:22-28`, `cli.js:669` | ✅ `capture.py:314-333`, `drift.py:189-205` |
| Resources | ✅ `capture.py:46-52`, `diff.py:711-766` | ✅ `prompts.js:31-38`, `cli.js:670` | ✅ `capture.py:295-311`, `drift.py:169-187` |
| Resource templates | ✅ `capture.py:53-58`, `diff.py:154-161` | ❌ never listed, `rpc.js:95-125` | ❌ never listed, `capture.py:152-163` |
| Declared capabilities | ✅ `capture.py:35`, `diff.py:202-240` | ❌ `rpc.js:87-88` | ❌ read to decide which lists must answer, not kept, `capture.py:211-224` |
| Transport / launch command | ❌ recorded, `cli.py:276-279`; not compared, `diff.py:144-166` | partly: package, version, entry script and URL, `pins.js:137-190`, compared only when every tool is unchanged, `cli.js:653-657` | ✅ `lockfile.py:54-65`, `drift.py:227-237` |
| Protocol revision `2026-07-28` | ❌ `initialize` at `2025-06-18`, `client.py:31-33`, `74-86` | ❌ `initialize` at `2025-06-18`, `rpc.js:87` | ❌ `initialize` at `2025-11-25`, through the SDK |
| Severity classification | ✅ `diff.py:35-45` | ✅ `pins.js:689-723`, `849-850` | ✅ critical to low, `drift.py:25-45` |
| SARIF | ✅ `sarif.py:14` | ✅ `sarif.js:32-60` | ✅ `emitters.py:19-20` |
| Committed lockfile | ✅ `mcplock.json`, `cli.py:32`, `309-310` | ✅ `.rugsnare/pins.json`, kept out of the ignore it writes, `cli.js:806-820` | ✅ `warden.lock`, `lockfile.py:308-338` |
| Readable content, not only digests | ✅ `snapshot.py:80-90`, `210-225` | ✅ `pins.js:304-317` | ❌ digests and schema skeletons, `models.py:127-153`; raw text "MUST NOT be stored", `docs/SPEC.md:155` |
| OAuth / credentialled servers | static headers, `cli.py:79-85`, `client.py:328-343` | static headers, `auth.js:9-16`, `65-73` | ❌ `streamable_http_client(url)`, no headers, `capture.py:404-410` |
| Reads existing client configs | ❌⁸ the server is given on the command line, `cli.py:65-71` | 7 clients, above | 6 clients, `doctor_paths.py:32-52`, `81-84` |
| Signed readings | ❌ no signing code | local key, `receipts.js:13`, `26-40` | opt-in, `pin --sign`, `cli_sign.py:1-15` |
| Third-party attestation | ❌ | ❌ `onchain.js` checks RugSnare's own releases | opt-in, `check --against-community`, `corpus_verify.py:1-20` |
| Artifact / provenance pinning | ❌ | ❌ the identity names a package and version, `pins.js:137-176`, and hashes no artifact | Linux zipapps¹³ |
| Tool-poisoning scanner | ✅ `risk.py:221-229` | ✅ `cli.js:385-403` | ❌ capabilities, secrets and the launch command, `checks.py:1-11`; `injection_catalog.py` inspects tool results |
| Runtime enforcement | ❌ | ✅ `proxy.js:102-140`; observe by default, `alerts.js:14` | ✅ `guard`, `guard_list_gate.py:1-13` |
| Writes client allowlists | ❌ | ❌ (note ⁶) | ❌ (note ⁶) |
| Flags unapproved servers in user configs | ❌ reads no config | ❌ `doctor` counts config servers and lists unapproved pins, and compares neither, `cli.js:1534-1558` | ✅ `WRD-DOCTOR-NO-LOCK`, `doctor.py:158` |
| Pins plugins a repository enables | ❌ | ZCode cache¹⁰ | ❌ |
| Pins the MCP servers plugins bring | ❌ | ZCode¹⁰ | ❌ |
| Scans committed skill and instruction files | ❌ `risk.py` reads tool text | pins and flags¹¹ | ❌ |

Of the plugin keys, skill file names and allowlist keys searched for on 8 December, the only match
in `mcplock`'s repository is a test of its GitHub Marketplace branding (`tests/test_action.py:63`);
there is none in `mcp-warden`'s `src/`, and no allowlist key in RugSnare's `product/src/`.

### nulladrift's column at 0.26.0

Re-checked against the source at `v0.26.0` (`0ff8c9d`) on 9 December 2026. The nine changes were
measured again, not derived, as they were for 0.24.0 (`a96356f8`): the fixture server, unchanged
since 0.24.0, was pinned with `init`, then `check --json` was run against each variant, with
`nulladrift@0.26.0` from npm and again with the CLI built at the tag. Both gave the same result:

| Variant | Exit | Finding |
| --- | :--: | --- |
| unchanged | 0 | none |
| `v-desc` | 1 | `tool.description.changed` |
| `v-schema` | 1 | `tool.input_schema.widened` |
| `v-header` | 1 | `tool.header_params.changed`, with `tool.input_schema.changed` |
| `v-tooladded` | 1 | `tool.added` |
| `v-title` | 1 | `tool.changed` (the title) |
| `v-output` | 1 | `tool.output_schema.changed` |
| `v-annotation` | 1 | `tool.behavior.escalated` |
| `v-identity` | 1 | `server.identity.changed` |
| `v-instructions` | 1 | `server.instructions.changed` |

Each exit code and each finding is what 0.24.0 gave. Nothing that caught at 0.24.0 has stopped
catching.

| Row | 0.26.0 | Where |
| --- | --- | --- |
| Prompts, resources, resource templates, declared capabilities | ✅ | `packages/cli/src/mcp/capture.ts` |
| Transport / launch command | ✅ | `packages/cli/src/lock/build.ts`, `launch.ts` |
| Protocol revision `2026-07-28` | ✅ | `packages/cli/src/mcp/connect.ts` |
| Severity classification | ✅ | `SEVERITY` in `packages/core/src/changes.ts` |
| SARIF | ✅ | `packages/cli/src/report/sarif.ts` |
| Committed lockfile, readable content | ✅ | `packages/cli/src/lock/io.ts`; [lockfile.md](lockfile.md) §1 |
| OAuth / credentialled servers | ✅ | `packages/cli/src/mcp/oauth.ts` |
| Reads existing client configs | 15 clients | `candidateConfigFiles` and `agentConfigFolders` in `packages/cli/src/config/discover.ts`; a Codex skill's servers in `codex-skills.ts` |
| Signed readings | ✅ | `packages/cli/src/lib/build-token.ts` |
| Artifact / provenance pinning | ✅ | `packages/cli/src/lock/provenance.ts` |
| Tool-poisoning scanner | ✅ | `steeringSignals` in `packages/core/src/risk/steering.ts` |
| Runtime enforcement | ❌ | `run` observes and starts the server anyway (`packages/cli/src/commands/run.ts`) |
| Writes client allowlists | ✅ | `packages/core/src/policy/formats.ts` |
| Flags unapproved servers in user configs | ✅ | `packages/cli/src/commands/scan.ts` |
| Pins plugins a repository enables | ✅ | `packages/cli/src/plugins/` (`settings.ts`, `codex.ts`, `devin.ts`, `capture.ts`) |
| Pins the MCP servers plugins bring | ✅ | `packages/cli/src/plugins/servers.ts`; a plugin's own server, in a sandbox, `measure.ts` and `sandbox.ts` |
| Scans committed skill and instruction files | ✅, never fails | `packages/cli/src/instructions/scan.ts` |

Three rows cover something new since 0.24.0, and only the first changed its cell:

- **Reads existing client configs**: fifteen clients, where 0.24.0 read fourteen. Antigravity is
  new (note ¹²). Codex's files now include the MCP servers a skill's `agents/openai.yaml` asks Codex
  to install, pinned as `"client": "codex"` with the skill file as their source; Codex is counted
  once, as before.
- **Pins the MCP servers plugins bring**: a server that runs its plugin's own code was pinned only by
  the plugin's files at 0.24.0. `init` and `review` now start it in a Docker container with no
  network and pin the tools it lists; `check` and `push` never start it (note ⁹). Run on 9
  December 2026 against a fixture plugin whose server is one minified file with its tool
  descriptions base64-encoded, `init` pinned its two tools from the sandbox, `check` exited 1 with
  `plugin.code.changed` when the file changed and held the tools without comparing them, and
  `review` read them again and showed the new description as `tool.description.changed`.
- **Tool-poisoning scanner**: the steering scan also reads the tools such a server lists in the
  sandbox (note ⁵).

## Not in this category

**The npm package `mcp-warden`** (`vikrantwiz02/mcp-warden`) does not pin anything. Its own
description is "Policy enforcement and guardrails for MCP-compatible tool execution", and its
modules are an interceptor, a rate limiter, a circuit breaker, a PII redactor and an injection
scanner. It contains no hashing primitives whatsoever. It is a runtime guardrail, which is
complementary rather than competing. It shares its name with at least two other projects, one
of which, `DataScience-EngineeringExperts/mcp-warden`, is measured below.

**`ftaakash/MCP-Lock`** (`26d9580`) is provenance, not drift. It reads npm attestations and PyPI
provenance documents to verify what a package *is* before install. That is the layer `npm audit`
and OSV occupy. Since 0.6.0 this project pins the same artifacts by content address and reports
when they change, but it verifies no attestation: MCP-Lock asks who built a package, nulladrift
asks whether it is still the bytes you approved. Worth watching anyway: see
[Provenance](#the-gap-that-runs-the-other-way).

**`mcpguards/mcp-lock`** (`@mcpguards/mcp-lock`, read at `5817ecc`, 2026-04-17; the unscoped npm
package `mcp-lock` is another project) is artifact integrity for npm, and never speaks MCP to a
server. It resolves `npx` and `bunx` entries in client configs to npm packages, records the
registry's `dist.integrity`, and on `verify` compares three things: the version, that integrity,
and whether an attestation exists (`src/lockfile/diff.ts`). PyPI, container and remote servers are
skipped. It misses all nine changes by design and belongs beside `ftaakash/MCP-Lock`.

**Scanners judge a server as it is now; none of these keeps a baseline.** Three were read on 30
November 2026 because searches for this category find them first:

- **`mcp-scan`, now Snyk Agent Scan** (`snyk/agent-scan`, read at `647bc87`, 0.7.2; PyPI `mcp-scan`
  is a redirect to `snyk-agent-scan`). It discovers the MCP configs of a dozen clients, asks before
  starting each server, and sends what it reads to Snyk's API, which returns every verdict: the
  tools, prompts and resources as written, the server's `initialize` result including
  `instructions`, the launch configuration with secret values redacted, skill files, absolute
  paths, the hostname and usernames (`verify_api.py`). It needs a `SNYK_TOKEN`, and the public
  tier has a daily limit. Nothing is compared between scans: `--storage-file` is documented as
  storing scan state and is never read. It connects with `initialize` only (`mcp[cli]==1.30.0`).
  Read again on 8 December 2026 at `5c38cec` (0.7.3) for the plugin and skill rows, which corrected
  this entry: it also finds the plugins installed on the machine (Claude Code's
  `~/.claude/plugins` cache and the entries of `installed_plugins.json`, and Codex's and Copilot's
  installed plugins), starts the MCP servers they declare, and sends their tools to the API like any
  other server's (`agents/claude_code.py:89-94`, `agents/claude_plugins.py`); that code predates the
  30 November reading, which did not record it. It reads no plugin settings in a repository and
  keeps nothing between scans. Its skill files are `SKILL.md` folders, every file in each, found
  from each client's state in the home directory (`~/.claude/skills`, and `.claude/skills` and
  `.agents/skills` in the projects `~/.claude.json` lists) or given as a path; never `AGENTS.md`,
  `CLAUDE.md`, commands or agents. They are redacted and sent to Snyk's API, which judges them, and
  `--ci` exits 1 on any finding.
- **Cisco's `mcp-scanner`** (`cisco-ai-defense/mcp-scanner`, read at `38bffe2`, 4.8.7). YARA rules
  run locally; its default analyzers also send tool descriptions, prompts, resources and
  instructions to Cisco AI Defense, with a Cisco API key, and to an LLM provider. It speaks
  `server/discover` with an `initialize` fallback. A scan that finds unsafe tools still exits 0,
  and there is no SARIF. Read again on 8 December 2026 at `d755830` (4.8.8): it reads no plugins
  and no skill or instruction files; its `instructions` command scans the `instructions` a live
  server returns. Cisco publishes skill scanning as a separate project, `skill-scanner`, which this
  page has not read.
- **Tencent's AI-Infra-Guard** (`Tencent/AI-Infra-Guard`, read at `bbebe03`), whose MCP module
  (`aig-mcp-scan`) is a language-model agent that audits a server's source or probes a running
  server over HTTP, with the user's own model key. Each run is independent; its "rug pull"
  finding is the model's judgement within one run. Read again on 8 December 2026 at `97755a6`: its
  `aig-skill-scan` has a language model audit one skill folder given as `--repo`
  (`skill-scan/skill_scan/main.py:91`), through OpenRouter by default, and exits 0 whatever it
  finds. It reads no client config and no plugins.

A scanner and a lock answer different questions, whether this text is dangerous and whether it is
the text you approved, and they combine well.

**The MCP Inspector's CLI** (`@modelcontextprotocol/inspector --cli`, read at `2069a1a`,
2026-11-27) is a smoke-test client, not a lock. Its own guide puts the job as "connect to a
server, prove it speaks MCP, prove the one or two things you actually depend on still work, and
fail the job when they don't", with JSON on stdout and a stable exit code, and it can lint tool
schemas. It keeps no record of what a server declared, so it cannot say what changed since
somebody approved it. A team can build that on top of it, by saving the `tools/list` result and
the connect result as JSON and diffing them in CI, and would then own the canonical form, the
severity of each change and the approval step themselves. It answers "does this server work",
which is a different question, and running both is reasonable.

## Coverage

✅ detected · ❌ missed. **Measured** for nulladrift and the AI SDK; **derived from source** for
the rest. Fewest misses first.

| Tool | Description | Input schema | `x-mcp-header` | Tool added | Title | Output schema | Annotation dropped | `serverInfo.version` | `instructions` | Missed, of nine |
| --- | :--: | :--: | :--: | :--: | :--: | :--: | :--: | :--: | :--: | :--: |
| **nulladrift** | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | **0** |
| heldfast | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ | ✅ | 1 |
| MCPSense | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌¹ | ✅ | 1 |
| `mcpdrift` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ | 1 |
| `mcplock` (nkwib) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ | 2 |
| `toolgate-pin` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ | 2 |
| `mcplock` (xuange-hu) | ✅ | ✅ | ❌ | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ | 3 |
| RugSnare | ✅ | ✅ | ✅ | ✅ | ❌ | ✅ | ✅ | ❌ | ❌ | 3 |
| `mcp-warden` (DataScience-EngineeringExperts) | ✅ | ✅ | ✅ | ✅ | ❌ | ✅ | ✅ | ❌ | ❌ | 3 |
| AI SDK | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | 4 |
| `mcpseal` | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | 5 |
| `legion-lock` | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | 5 |
| MCPTrust | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | 5 |
| MCP Sentinel | ✅² | ✅² | ❌ | ✅² | ❌ | ❌ | ❌ | ❌ | ❌ | 6 |

¹ MCPSense captures the version (`scanner/live.go`, `scanner/modern.go`) but its default
comparison never reads it. An opt-in gate, `--require-metadata-baseline`, fails on any change to a
whole-catalog digest that includes it, without saying what changed, and suppresses the per-field
findings while it does.

² MCP Sentinel classifies all three as `PATCH`, and its default gate (`check --fail-on MAJOR`,
which is also its Action's default) fails a build on none of them. It writes output schemas and
annotations into the lock, then recomputes the live hash with both blanked (`diff/engine.ts`:
`outputSchema: null, annotations: {}`), so changes to them are never compared.

`mcplock` (xuange-hu) rebuilds each input schema from a fixed list of JSON Schema keys before it
hashes or compares it (`snapshot.py:310-360`), so `x-mcp-header`, like any key outside the list,
never reaches the comparison. This page credited it with that change from 6 November to 9
December; the code was the same throughout. Its default gate, `verify --fail-on breaking`, which is
also its Action's default, fails a build on none of the nine: it grades the description,
output-schema and annotation changes `RISKY`, the new tool `NEW`, and the title and the new optional
argument `SAFE`.

`mcplock` (xuange-hu) and MCPTrust both compare `serverInfo.name` and neither compares
`serverInfo.version`: `_diff_protocol` ends at `server_name_changed`, and `builder_v3.go` reads
`report.ServerInfo.Name` alone. None of the five read on 30 November compares it by default
either. heldfast takes only `instructions` from the handshake, RugSnare discards the handshake
result after checking it for an error, `mcp-warden` keeps only the protocol version, and MCP
Sentinel stores `serverInfo` and uses its name as a label. A server shipping a new version under
the same name passes all of them, which is the postmark-mcp signal exactly.

Beyond the per-change table, for the tools that pin more than tool definitions:

| | nulladrift | heldfast | MCPSense | mcpdrift | mcplock<br/>xuange | mcplock<br/>nkwib | RugSnare | mcp-warden | legion-lock | MCPTrust |
| --- | :--: | :--: | :--: | :--: | :--: | :--: | :--: | :--: | :--: | :--: |
| Prompts | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ | ✅ | ✅ | ❌ | ✅ |
| Resources | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ | ✅ | ✅ | ❌ | ❌ |
| Resource templates | ✅ | stdio only | ❌ | ❌ | ✅ | ❌ | ❌ | ❌ | ❌ | ✅ |
| Declared capabilities | ✅ | ❌ | ❌ | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ |
| Transport / launch command | ✅ | ✅ | configs only | ❌ | ❌ | ❌ | partly | ✅ | ❌ | ✅ |
| Protocol revision `2026-07-28` | ✅ | ✅³ | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| Severity classification | ✅ | ✅ | ✅ | ❌ | ✅ | ❌ | ✅ | ✅ | ❌ | ✅ |
| SARIF | ✅ | ✅ | ✅ | ❌ | ✅ | ❌ | ✅ | ✅ | ❌ | ❌ |
| Committed lockfile | ✅ | ✅ | optional | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Readable content, not only digests | ✅ | previews | ❌ | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ |
| OAuth / credentialled servers | ✅ | static headers | ❌ | ❌ | static headers | ❌ | static headers | ❌ | ❌ | ✅ |
| Reads existing client configs | 15 clients¹² | 15 clients | project JSON | limited | ❌⁸ | `.mcp.json` | 7 clients | 6 clients | ❌ | ❌⁸ |
| **Signed readings** | **✅⁴** | ❌ | ❌ | ❌ | ❌ | ❌ | local key | opt-in | **✅** | **✅** |
| **Third-party attestation** | **❌** | own feed | ❌ | ❌ | ❌ | ❌ | ❌ | opt-in | **✅** | ❌ |
| **Artifact / provenance pinning** | **✅** | npm, PyPI | ❌ | ❌ | ❌ | ❌ | ❌ | Linux zipapps¹³ | ❌ | **✅** |
| Tool-poisoning scanner | ✅⁵ | ✅ | ✅ | ❌ | ✅ | ❌ | ✅ | ❌ | ❌ | ❌ |
| Runtime enforcement | opt-in¹⁴ | ✅ | ❌ | ❌ | ❌ | ❌ | ✅ | ✅ | Claude Code hook⁷ | ✅ |
| **Writes client allowlists** | **✅⁶** | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| Flags unapproved servers in user configs | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ | ❌ | ❌ |
| **Pins plugins a repository enables** | **✅⁹** | ❌¹⁰ | ❌ | ❌ | ❌ | ❌ | ZCode cache¹⁰ | ❌ | ❌ | ❌ |
| Pins the MCP servers plugins bring | ✅⁹ | installed Claude Code plugins¹⁰ | ❌ | ❌ | ❌ | ❌ | ZCode¹⁰ | ❌ | ❌ | ❌ |
| Scans committed skill and instruction files | ✅, never fails¹¹ | ✅¹¹ | ✅¹¹ | ❌ | ❌ | ❌ | pins and flags¹¹ | ❌ | ❌ | ❌ |

The last three rows were read on 8 December 2026, at the commits in [The rows added on 8 December
2026](#the-rows-added-on-8-december-2026), and so was note ⁶'s statement about allowlist keys. The
other rows are as read on 30 November and 1 December, except the xuange-hu `mcplock`'s, RugSnare's
and `mcp-warden`'s columns, which were read again in full on 9 December 2026 ([Read again on 9
December 2026](#read-again-on-9-december-2026)).

³ heldfast's probe sends `server/discover` and `initialize` together and keeps whichever answers;
its gateway's backends speak `initialize` only, so the gateway cannot front a modern-only server.

⁴ On GitHub Actions since 0.7.0, and on Buildkite and CircleCI since 0.19.0 (with control plane
0.5.0): `push` sends a token the CI provider signed for the sha256 of the exact reading and for
the control plane receiving it, so the signature covers what the reading says as well as which
build sent it, and an organization can require it. GitLab (since 0.6.0) and Bitbucket Pipelines
(since 0.19.0) mint their token before the job runs, so their readings prove the build and not its
contents. Azure Pipelines readings are not signed. The
signature is checked by the control plane and kept there: there is no transparency log, so
nobody outside it can check a reading later, which is where legion-lock and MCPTrust go further.
A signature says which build produced a reading, not that the server declared what it says. See
[the gap that runs the other way](#the-gap-that-runs-the-other-way).

⁵ The steering scan flags text in a declared surface that addresses the model: directives,
credential paths, exfiltration, hidden markup. It never fails a build and does not judge
intent. The same scan reads a pinned plugin's skills, commands and agents, the code of a plugin's
own MCP server read as text (0.24.0), the tools that server lists when `init` or `review` starts it
in a sandbox (0.26.0, note ⁹), and the skill and instruction files committed in the repository
(note ¹¹).

⁶ `policy export`, since 0.16.0: the servers `mcp.lock` approves, written as Claude Code's managed
settings, Copilot's `managed-settings.json`, Cursor's allowlist and Codex's `requirements.toml`,
which each client enforces. From 0.24.0 it also writes the marketplaces approved plugins come from
into Claude Code's, Copilot's and Codex's files, and the servers each approved plugin brings with
it; the same release fixed a Codex export with nothing approved, which had allowed every server.
`--wrap` (0.17.0) allows a stdio server only when it is started through `nulladrift run`, and
control plane 0.5.0 offers the same allowlists, built from the organization's approvals, on its
Policy page. Read again on 8 December 2026, no other tool's source writes a key of any of those
formats, for servers or for marketplaces. Snyk Agent Scan's guard writes into Claude Code's
managed settings and Codex's `requirements.toml`, but hooks, not an allowlist. The
allowlists heldfast (`heldfast.org-policy/1`), RugSnare (`policies.json`) and MCPTrust keep are
enforced by their own guard, gateway or proxy, which is what the runtime enforcement row counts.
heldfast (rule MCPA014, `rules/drift.py`) and `mcp-warden` (`doctor`, `WRD-DOCTOR-NO-LOCK`) read a
machine's user configs on their own and report servers no lock covers, as `scan` does; RugSnare
finds the same files but pins what it finds rather than comparing it.

⁷ `integrations/claude-code/legion_lock_hook.sh`, a PreToolUse hook on `mcp__.*`, runs `check`
and blocks every MCP tool call while it fails, caching the answer for ten minutes. All or nothing,
and Claude Code only. It was there at the recorded commit; the 6 November reading missed it.

⁸ Corrected on 1 December 2026 from "limited". Neither reads a client config: MCPTrust's Go
source and `mcplock`'s Python have no config parser, and servers are given on the command line
(`--command`, `--url`).

⁹ Plugins since 0.21.0 (Claude Code and Copilot, from `.claude/settings.json` and
`.github/copilot/settings.json`) and 0.22.0 (Devin's `.devin/config.json` and Codex's
`.codex/config.toml`), from the repository's own files only: every file hashed, with the commit or
npm version it came from, and a change reported by what the file does. The servers a pinned plugin
brings since 0.24.0: started and their tools pinned as a configured server's are, with `check`
starting one only from plugin files that hash as the lock's pin, so an update cannot run a new
command in CI before somebody has reviewed it. One that runs the plugin's own code is never started
by `check` or `push`; its files are pinned with the plugin, and read as text for the steering scan.
At 0.24.0 that was all. Since 0.26.0, `init` and `review`, run by a person at a terminal with `CI`
unset, also start it in a Docker container and pin the tools it lists, keyed under the plugin with
the digest of the plugin files it was read from (`lockfileVersion` 5). The container has no network,
a read-only root and the plugin mounted read-only, an in-memory home, data folder and `/tmp`, an
empty project folder, none of the machine's environment variables, and runs as `nobody` with every
capability dropped, killed after 120 seconds. Nothing is installed: a server that needs packages
fetched, or a command neither image has, is not measured, and neither is anything when Docker is
not available; not measured is said beside the verdict and never changes the exit code. While the
plugin's files are the ones it was read from, `check` compares nothing for it; when they change,
`check` reports `plugin.code.changed` and holds the pinned tools without comparing them, until
`review` reads them again (`packages/cli/src/plugins/measure.ts`, `sandbox.ts`).

¹⁰ heldfast (`claudeplugins.py`, `cli.py:149-154`) reads Claude Code's `installed_plugins.json` and
the user's `enabledPlugins` to find the MCP servers installed plugins bring (`.mcp.json` and the
manifest's `mcpServers`, with `${CLAUDE_PLUGIN_ROOT}` filled in), and pins them as it pins a
configured server: the launch line, digests of the scripts it runs (`lockfile.py:297-299`), and
tools where it probes. Of the plugin itself it records only the scripts those servers run, not
its skills, commands or hooks. It does not read a project's `enabledPlugins` (its own docstring
says so), and leaves these servers out under `--no-user-configs`.
RugSnare (`skills-pin.js:64`, `discovery.js:31-41`) hashes the text files in ZCode's plugin cache
into `.rugsnare/pins.json`, and `skills diff` exits 1 when one changes; `scan` pins the servers a
ZCode plugin's `.mcp.json` names when no `--config` is given. Neither reads Claude Code's,
Copilot's, Codex's or Devin's plugin settings in a repository.

¹¹ nulladrift (0.23.0, `instructions/scan.ts`) reads `AGENTS.md` and `CLAUDE.md` at the repository
root and the files in `.claude/skills/`, `.agents/skills/`, `.github/skills/`, `.claude/commands/`,
`.claude/agents/` and `.github/agents/`, as information: it never fails a build, and pins nothing,
since a reviewed pull request already covers them. The one exception is not their text: since
0.26.0 the MCP servers a Codex skill's `agents/openai.yaml` asks Codex to install are pinned and
audited as configured servers are (note ¹²), and a change to them fails `check`. heldfast
(`parsers.py:206`, `rules/poisoning.py:497`) scans `SKILL.md`, `AGENT.md` and `AGENTS.md` with its
poisoning rules, fails at `--fail-on high`, its default, and pins skill text as well (MCPA017,
`rules/drift.py:376`); an opt-in `--llm` sends the text to a model provider. MCPSense
(`internal/scanner/skill.go:22-32`) scans `SKILL.md`, `CLAUDE.md`, `AGENTS.md`, `AGENT.md`,
`.cursorrules`, `.windsurfrules`, `.claude/commands/` and `.cursor/rules/`, and exits 1 on a high or
critical finding. RugSnare (`skills-pin.js:36-70`) hashes the skill and rule folders of a dozen
clients, `.claude/skills/`, `.agents/skills/`, `.cursor/rules/` and `.github/copilot-instructions.md`
among them, fails `skills diff` on a change, and flags passages as advisory notes. Each judges the
text locally.

¹² Claude Code, VS Code, Cursor, Claude Desktop, Windsurf, Copilot CLI, Zed, Codex, Gemini CLI,
Antigravity, Roo Code, Kiro, Amazon Q Developer, Cline and Devin (`candidateConfigFiles` and
`agentConfigFolders` in `packages/cli/src/config/discover.ts`): the project's files by default,
each person's own with `--user-configs`. Each is counted once, by the name the lock records it
under (`source.client`), so VS Code (`.vscode/mcp.json`) and Copilot CLI
(`~/.copilot/mcp-config.json`) are two, and so are Windsurf (its own `mcp_config.json`) and Devin
(`.devin/` and Devin's user directory). The plugin readers add no client: the plugins pinned come
from four of the fifteen, Claude Code, Copilot, Codex and Devin. Nor do a Codex skill's servers:
since 0.26.0 the MCP servers a skill's `agents/openai.yaml` in `.agents/skills/` or `.codex/skills/`
asks Codex to install are pinned as Codex's, with the skill file as their source
(`packages/cli/src/config/codex-skills.ts`): when someone mentions the skill, Codex offers to
install each into their own `~/.codex/config.toml`, and with approvals off and full access does so
without asking. Seven were added in 0.21.0, Devin in 0.23.0 and Antigravity in 0.26.0; this page
said thirteen from 0.21.0, and fourteen at 0.24.0. RugSnare's and `mcp-warden`'s counts were read
again on 9 December 2026, with RugSnare's seven listed under [Read again on 9 December
2026](#read-again-on-9-december-2026); the other tools' counts are from the 30 November reading.

¹³ Since 30 November 2026 (`f3ab4f9`), `mcp-warden guard --stdio-zipapp-sha256` checks a
self-contained Linux Python zipapp, the whole server in one archive and started with no arguments,
against a `sha256:` digest given on the command line, each time it starts it: it copies the archive
into a sealed in-memory file, hashes the copy, refuses to start on a mismatch (`ZIPAPP-DRIFT`) and
runs the copy it hashed (`stdio_zipapp.py:50-112`, `cli_guard.py:94,184`, `guard.py:374-378`). The
digest is the operator's to compute and supply: `warden.lock` records no artifact, and `pin` and
`check` verify none. No other kind of server, an npm or PyPI package among them, is covered.

¹⁴ Since 0.27.0, opt-in and for local (stdio) servers only: `nulladrift run --enforce` refuses to
start a server that differs from `mcp.lock` or cannot be checked against it, and in a running
session withholds changed or new tools, prompts, resources, resource templates and instructions
before the client sees them, refusing calls to them (`packages/cli/src/commands/run.ts`,
`packages/cli/src/mcp/relay.ts`). Without `--enforce`, `run` reports and starts the server anyway.
Remote servers are not filtered and call arguments are not inspected. Tried in Claude Code 2.1.325
on 9 December 2026: a tool whose description changed after it was pinned, and a new tool, never
reached it. The nulladrift column above was measured at 0.26.0, before this.

## The ones worth reading properly

### heldfast: now the closest competitor

Formerly `mcp-pin`, renamed after its 0.1.8 release; the old repository address redirects, and
the PyPI name `mcp-pin` still holds 0.1.8. It
fingerprints each tool as RFC 8785 canonical JSON over the whole object it keeps, with no
projection inside it:

```python
body: dict[str, Any] = {
    "name": str(tool.get("name") or ""),
    "title": str(tool.get("title") or ""),
    "description": str(tool.get("description") or ""),
    "input_schema": _mapping(schema),
    "annotations": _mapping(annotations),
}
```

plus `output_schema` and `icons` when present, and `instructions` on its own fingerprint. Its
probe speaks both protocol eras. The one change it misses is `serverInfo.version`: the probe keeps
nothing else from the handshake. Around that it is the broadest product on this page: launch
command pinning, npm and PyPI tarball integrity for the top-level package, config files of fifteen
clients, a poisoning scanner, a runtime guard and gateway, and a public feed of what it observed,
signed with Sigstore and timestamped. It also pins the MCP servers that installed Claude Code
plugins bring, and scans and pins `SKILL.md` and `AGENTS.md` files (notes ¹⁰ and ¹¹).

What a reader should know: `heldfast ci` never probes, so in CI it sees definition changes only
where the Action probes, which for a stdio server means `probe: true`. The lock is unsigned and
stores digests with readable previews of descriptions and instructions. A prompts or resources
layer that was empty at approval is not pinned when it appears later, and the probe does not
follow `tools/list` pagination.

### MCPSense: the other one that misses one

A Go scanner with a baseline, also shipped on npm compiled to WebAssembly. It decodes tools into
a typed struct that keeps `title`, `outputSchema`, the four annotation hints and the raw input
schema, and digests the server's description and instructions together:

```go
s := &MetadataSnap{Version: 1, ServerTextHash: digest([]string{m.Description, m.Instructions}), ...}
```

A change to that is `DRIFT-011`, high. Its live client sends `server/discover` first and falls
back to `initialize`. It misses `serverInfo.version` by default (see the note under the table).
The baseline holds digests only, tool names included, so a finding names a tool by its hash and
cannot show what changed; title and output schema share one digest and one finding. Schema,
`x-mcp-header`, new-tool and annotation changes are medium, which its Action's default
`fail-on: high` does not fail on. Its README reports its own scanner at 64% precision and 53%
recall on 60 cases it wrote.

### RugSnare and `mcp-warden`: full products with three misses

Both pin tools, resources and prompts, emit SARIF, ship an Action and have a runtime proxy. Both
drop the top-level `title` and keep nothing from the handshake that is compared, so both miss
title, `serverInfo.version` and `instructions`, and both connect with `initialize` only.

RugSnare hashes `{name, description, inputSchema, icons}`, compares annotations with the spec's
defaults resolved (`destructiveHint` absent reads as `true`), compares output schemas, and grades
schema changes by direction. Since 1.7.2 the pin keeps the output schema itself, so a change names
the paths that moved, and an `impact` command checks example calls against two saved tool lists
offline. Its pins can be signed with a locally generated Ed25519 key, and its
proxy can strip changed tools from `tools/list` in enforce mode (observe is the default). Its
"218 silent contract changes" headline is a sum of version-to-version diffs across nine npm
servers, in `audits/npm-top-mcp-drift-2026-10.md`.

`mcp-warden` keeps five tool keys from the raw wire object, so annotations and output schemas are
hashed whole, and classifies input-schema changes structurally. Any drift fails the check. Its
lock can be signed with Sigstore keyless signing over the overall digest (opt-in), and it can
check a lock against Sigstore-signed attestations from other parties (also opt-in). Most of the
lock is digests: the specification says raw descriptions and schemas must not be stored. Its guard
can check one kind of server artifact, a self-contained Linux Python zipapp, against a digest it is
given before each start (note ¹³), and checks what tools return against an offline catalog of
prompt-injection phrases (`injection_catalog.py`): inspection of results at runtime, not a scan of
what a server declares, which is why its tool-poisoning cell is ❌.

### MCP Sentinel

Three of the nine, for the reasons in the note under the table. It is in the category, since it
writes a lockfile of tool schemas and diffs it, but its default configuration fails a build on
none of the nine changes.

### `mcpdrift`: the only other one with `serverInfo.version`

It does not hash a field list. `build_surface` folds `serverInfo.name`, `serverInfo.version`,
declared capabilities, every tool, every resource and every prompt into one canonical tree, and
`diff_surfaces` walks it. Anything in that tree is covered, which is why it misses exactly one of
the nine.

```python
"server": {
    "name": init.get("serverInfo", {}).get("name"),
    "version": init.get("serverInfo", {}).get("version"),
    "capabilities": init.get("capabilities", {}),
},
"tools": _index_by(tools, "name", "tool#"),
"resources": _index_by(resources or [], "uri", "resource#"),
"prompts": _index_by(prompts or [], "name", "prompt#"),
```

The one it misses is `instructions`, which is not in `build_surface`. It also has no severity
model, no SARIF, no resource templates and drives the connection with `initialize`.

In October this project recorded `mcp-drift` as "not published, 0 stars, nothing to compare
against." That was true of a different repository with a similar name, and it is not true of
this one. The lesson is in the method, not the result: a dismissal needs re-reading at the same
cadence as a comparison. November taught it twice more, with `mcp-warden` and `mcp-lock`.

### `mcplock` (xuange-hu): the first complete product

Captures tools with all six fields, plus prompts, resources, resource templates, declared
capabilities and protocol version. It classifies every change `BREAKING` / `RISKY` / `SAFE` /
`NEW`, diffs schemas down to individual arguments (`arg_type_widened`, `arg_enum_widened`,
`arg_became_required`), and since December into nested objects and array items, emits SARIF 2.1.0,
and ships a prompt-injection scanner in `risk.py`. Its docstring says an unknown change defaults to
`BREAKING` (`diff.py:24-25`); in the code each kind of change is graded by name, and the cases
added in December for nested schemas it cannot classify further are `RISKY`.

Its argument-level schema diffing is finer-grained than this project's. What it does not have is
`instructions`, `serverInfo.version`, `2026-07-28` and `x-mcp-header`. The input schema it keeps is
rebuilt from a fixed list of keys, so a header mirrored from a parameter, or a parameter's own
description, never reaches the comparison. Its default gate, `verify --fail-on breaking`, fails a
build on none of the nine changes.

### `legion-lock`: evidence from outside

Three fields, which is the weakest capture on this page:

```python
FIELDS = ("name", "description", "inputSchema")
```

The interesting part is not the capture. Fingerprints come from the LEGION transparency log, the
lockfile carries the inclusion proofs, and `verify` re-checks them offline against a pinned root.
So its answer to *how do I know this reading is real* is a signed record from somebody who is not
you, which is an answer this project does not have at all.

Its own README concedes the weakness: a single observer, run by LEGION, with Bitcoin anchoring
still pending. One observer you must trust is not the same as a witnessed log. It is still more
than nothing, and nothing is what we have.

### `MCPTrust`: the enforcement product

A Go runtime proxy. Its lockfile hashes two tool fields:

```go
type ToolLock struct {
	DescriptionHash string    `json:"description_hash"`
	InputSchemaHash string    `json:"input_schema_hash"`
	RiskLevel       RiskLevel `json:"risk_level"`
}
```

Thin on capture, and not really the point: it pins the artifact as well as the surface, signs
with Sigstore or Ed25519 including keyless CI signing through GitHub OIDC, evaluates CEL policy,
emits OpenTelemetry traces, and blocks any tool not in the lockfile at call time.

It normalizes line endings and trims trailing whitespace before hashing. Like `toolgate-pin`'s
NFC-plus-collapse, that is a reasonable anti-noise measure and also a gap: whitespace is a usable
obfuscation channel in text that reaches a model. This project hashes descriptions byte for byte.

## What is actually different

Four claims this project has made are **wrong** and have been corrected here, in the README and
on the public site.

**Wrong: "resources, resource templates, prompts, declared capabilities and `serverInfo` are
pinned here and nowhere else."** `mcplock` captures all five. `mcpdrift` captures four of five.
MCPTrust captures prompts and resource templates. This was true when written and stopped being
true within about three weeks.

**Wrong: SARIF is unique.** `mcplock` emits SARIF 2.1.0 to the same consumer, and so do heldfast,
MCPSense, RugSnare and `mcp-warden`.

**Wrong: "Nine tools examined, one captures `instructions`."** heldfast fingerprints it on its own
and reports a change as critical; MCPSense digests it with the server's description and reports a
change as high. It was true of the nine tools read on 6 November and had stopped being true of the
category before this page read further.

**Wrong: "Nobody else has shipped `server/discover`."** heldfast's probe and MCPSense's live
client both send it, and fall back to `initialize`.

What survives, measured:

1. **All nine.** Fourteen tools examined; this one misses none. heldfast and MCPSense miss
   `serverInfo.version`, and `mcpdrift` misses `instructions`.
2. **`serverInfo.version`**, which only `mcpdrift` also catches. The tools that look at
   `serverInfo` at all compare the name, keep the version as a label, or fold it into an opt-in
   digest that does not say what changed. That is the postmark-mcp signal, missed precisely.
3. **The diff is the output.** `mcpdrift`, both `mcplock`s, RugSnare, MCP Sentinel and this
   project store readable content; heldfast stores previews of descriptions; MCPSense,
   `mcp-warden`, `legion-lock` and MCPTrust store digests. RugSnare also resolves annotation
   defaults when it compares. This project writes the resolved view into the lock, so the pull
   request that accepts a removed `readOnlyHint` shows `"destructive": false → true` rather than
   a deleted line that reads like the server claiming *less*.
4. **Allowlists the clients enforce.** Since 0.16.0 `policy export` writes the approved servers as
   Claude Code, Copilot, Cursor and Codex allowlists, and since 0.24.0 the marketplaces approved
   plugins come from. None of the twenty other tools read on 8 December writes an allowlist a
   client enforces. `scan`'s half is shared: heldfast and `mcp-warden` also flag servers in a
   machine's user configs that no lock approves.
5. **Plugins a repository enables, pinned file by file.** Of the twenty other tools read on
   8 December, none pins the plugins a project's committed settings enable from outside it. The
   nearest are narrower: heldfast pins the servers that the Claude Code plugins installed on one
   machine bring, and of the plugins only the scripts those servers run; RugSnare hashes ZCode's
   plugin cache on one machine; Snyk Agent Scan scans installed plugins and keeps nothing between
   scans.

The servers plugins bring are only partly a lead: heldfast pins them for installed Claude Code
plugins, on the machine it runs on, and RugSnare for ZCode's. What is different here is that they
are read from the repository's own settings, for four clients, so CI pins the servers every
developer's client will start, and that `check` will not start one whose definition changed until
somebody has reviewed it. Skill and instruction files are
not a lead at all: heldfast and MCPSense scan them and fail a build on what they find, RugSnare
pins them, and Snyk Agent Scan sends skills to its API. This project reports what it finds and
never fails a build on it, by choice, since a project documenting its own workflow reads the same
as an attack.

0.6.0 closed two gaps rather than opening a lead. Pinning the artifact and a CI-signed origin
are both things MCPTrust already did, and heldfast now pins npm and PyPI artifacts too.

Tool-definition hashing is solved several times over, and so, now, are `instructions` and the
current protocol revision. The margin is one field, which one other tool shares, the only clean
sweep of the nine, a lock a reviewer can read, allowlists the clients enforce, and the plugins a
repository enables. heldfast or MCPSense could close the first two by comparing one more field.

## The gap that runs the other way

Several tools here go further on a question this project answers only in part: **how do you know
the reading is real?**

legion-lock has transparency-log proofs. MCPTrust has Sigstore and keyless CI signing. heldfast
publishes its observations as a feed signed with Sigstore and timestamped with OpenTimestamps, from
one publisher and not yet witnessed by anybody else. `mcp-warden` can sign its lock digest with
Sigstore and check it against other parties' signed attestations, both opt-in. RugSnare signs its
pins with a key it generates locally. `ftaakash/MCP-Lock` has npm and PyPI attestations.

Since 0.6.0 a reading here can carry the CI provider's signed identity, so *which build sent
this* is the provider's statement rather than ours: GitHub's or GitLab's, and since 0.19.0
Buildkite's, CircleCI's or Bitbucket's. GitHub's signature has covered the reading's contents
since 0.7.0, and Buildkite's and CircleCI's do since 0.19.0. What is still missing: no transparency log, so the signature
is checked once, by us, and kept by us; no attestation of the artifacts it pins; no external
observer. What the server said is self-observed and self-asserted: our collector reads it, our
control plane re-digests it, our code enforces append-only, our database holds the row.

That is tolerable for drift detection, where the lockfile sits in a repository the reader already
trusts. It is weaker for the thing the hosted product sells, which is evidence somebody hands an
auditor. The design for signing the reading itself, and the decision not to build it yet, are
recorded with the product documentation, which is not in this repository.

## Where an alternative is the better choice

- **Already on the Vercel AI SDK and only want tool drift:** use `fingerprintTools`. It is on the
  default path and costs nothing to adopt. You will need to store the baseline and decide what to
  do yourself. To compare against the `mcp.lock` your repository already reviewed instead, and on
  every field `check` pins, `observeTools` from `@nulladrift/core` (since 0.17.0) goes between
  `listTools()` and `toolsFromDefinitions()`.
- **Want enforcement at call time:** MCPTrust, heldfast's guard and gateway, RugSnare's enforce
  mode, `mcp-warden`'s guard, or legion-lock's Claude Code hook. This project observes and records
  by default. Since 0.27.0, `run --enforce` is opt-in enforcement for local (stdio) servers: it
  refuses a launch that differs from the lock and withholds changed or new tools before the client
  sees them, but it does not inspect a call's arguments or filter remote servers. The allowlists it
  writes are enforced by the clients, and refuse a server, never a call.
- **Want one tool for many local clients, with a runtime guard and npm and PyPI artifact pins:**
  heldfast, with its CI probing configured.
- **Want evidence from somebody who is not the audited party:** legion-lock, with its single
  observer understood.
- **Want a scanner that judges whether a description is malicious:** `toolgate-pin`, `mcplock`,
  heldfast or MCPSense locally; Snyk Agent Scan or Cisco's `mcp-scanner` with a remote analysis
  service. This project ranks severity by shape and flags text addressed to the model, but never
  fails a build on it and does not judge intent.
- **Want a build to fail on what a skill or instruction file says:** heldfast or MCPSense, which
  scan those files locally and fail on a high finding, or RugSnare, which fails when a pinned skill
  file changes. This project lists the passages it finds in them and leaves the verdict to the
  pull request's reviewer.
- **Want the servers of the plugins installed on your own machine covered:** heldfast reads the
  Claude Code plugins installed there. This project reads the plugins a repository's settings
  enable, never one person's installed plugins.
- **Want to verify who built a package, or whether it is vulnerable:** `ftaakash/MCP-Lock` for
  attestations, `npm audit` and OSV for advisories. This project pins the bytes a server runs and
  reports when they change, and verifies no attestation. It looks up known advisories on OSV.dev
  for the one npm or PyPI release it pins for each server, but not for anything that release
  depends on, which is what `npm audit` and OSV-Scanner read.

## What follows from this

Two options worth weighing. The first was taken in 0.17.0.

- **Interoperate with the AI SDK** rather than compete. It is on the default path and has no
  baseline store. Taken, though not as an importer between `fingerprintTools` maps and `mcp.lock`:
  `observeTools` in `@nulladrift/core` compares an AI SDK client's listing with the lock directly,
  and `lockToolFilter` does the same for the OpenAI Agents SDK.
- **Compete on the control plane, not on field coverage.** heldfast already had `instructions`
  and `2026-07-28` in September, before this page said nobody else did. The coverage lead is the
  most copyable thing here and the least of what a customer pays for.
