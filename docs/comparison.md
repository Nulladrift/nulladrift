# What else pins MCP capabilities, and what it covers

This category was empty when the project was scoped. It is not any more, and it filled faster
than this page did. This is what the alternatives actually cover, so the positioning rests on
something checkable.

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
| `mcplock` (`xuange-hu`) | `f272cde`, 2026-11-02 | `snapshot.py`, `diff.py`, `capture.py` |
| `mcplock` (`nkwib`) | `34fb821`, 2026-10-11 | `hash.ts`, `canonicalize.ts` |
| `legion-lock` | `e594eb6`, 2026-10-12 | `legion_lock.py` |
| `MCPTrust` | `048aff0`, 2025-12-23 | `models/lockfile*.go`, `locker/hasher_v3.go` |
| heldfast (`rufat325/heldfast`, formerly `rufat325/mcp-pin`) | `bfb70eb`, 2026-10-17 (heldfast 0.2.3; the fingerprint code is identical in PyPI `mcp-pin` 0.1.8) | `probe.py`, `digest.py`, `model.py`, `lockfile.py`, `rules/drift.py` |
| MCPSense (`fayzkk889/MCPSense`) | `897b5dd`, 2026-11-15 (the v0.5.1 code) | `models/mcp.go`, `drift/drift.go`, `drift/metadata.go`, `scanner/live.go`, `scanner/modern.go` |
| RugSnare (`Paraphern/rugsnare`) | `344e5cf`, 2026-11-30 (1.7.0) | `hash.js`, `pins.js`, `rpc.js`, `rpc-http.js` |
| `mcp-warden` (`DataScience-EngineeringExperts`) | `0f3b0b9`, 2026-11-27 (capture and drift code identical to 2.3.0) | `capture.py`, `models.py`, `lockfile.py`, `drift.py`, `drift_tool_metadata.py` |
| MCP Sentinel (`Wannavf/mcp-sentinel`) | `b0ae5d6`, 2026-05-08 (npm 1.0.0) | `core/transport.ts`, `core/hasher.ts`, `diff/engine.ts`, `diff/rules.ts`, `cli/check.ts` |

The first eight were read on 6 November 2026 and the last five on 30 November 2026. Nothing was
executed. No dependency of any cloned repository was installed.

The two client-policy rows of the second table, and the three corrections they turned up, were read
on 1 December 2026, at each tool's default branch: heldfast `bfb70eb`, MCPSense `897b5dd`,
`mcpdrift` `7b9ae65`, `mcplock` (xuange-hu) `051b499`, `mcplock` (nkwib) `34fb821`, RugSnare
`fabedf5`, `mcp-warden` `d1647de`, `legion-lock` `e594eb6`, MCPTrust `048aff0`. Where that differs
from the commit in the table above, the recorded commit was read too, and the answer is the same at
both.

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
- **Cisco's `mcp-scanner`** (`cisco-ai-defense/mcp-scanner`, read at `38bffe2`, 4.8.7). YARA rules
  run locally; its default analyzers also send tool descriptions, prompts, resources and
  instructions to Cisco AI Defense, with a Cisco API key, and to an LLM provider. It speaks
  `server/discover` with an `initialize` fallback. A scan that finds unsafe tools still exits 0,
  and there is no SARIF.
- **Tencent's AI-Infra-Guard** (`Tencent/AI-Infra-Guard`, read at `bbebe03`), whose MCP module
  (`aig-mcp-scan`) is a language-model agent that audits a server's source or probes a running
  server over HTTP, with the user's own model key. Each run is independent; its "rug pull"
  finding is the model's judgement within one run.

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
| `mcplock` (xuange-hu) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ | 2 |
| `mcplock` (nkwib) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ | 2 |
| `toolgate-pin` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ | 2 |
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
| OAuth / credentialled servers | ✅ | static headers | ❌ | ❌ | ❌ | ❌ | static headers | ❌ | ❌ | ✅ |
| Reads existing client configs | 13 clients | 15 clients | project JSON | limited | ❌⁸ | `.mcp.json` | 7 clients | 6 clients | ❌ | ❌⁸ |
| **Signed readings** | **✅⁴** | ❌ | ❌ | ❌ | ❌ | ❌ | local key | opt-in | **✅** | **✅** |
| **Third-party attestation** | **❌** | own feed | ❌ | ❌ | ❌ | ❌ | ❌ | opt-in | **✅** | ❌ |
| **Artifact / provenance pinning** | **✅** | npm, PyPI | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | **✅** |
| Tool-poisoning scanner | ✅⁵ | ✅ | ✅ | ❌ | ✅ | ❌ | ✅ | ❌ | ❌ | ❌ |
| Runtime enforcement | ❌ | ✅ | ❌ | ❌ | ❌ | ❌ | ✅ | ✅ | Claude Code hook⁷ | ✅ |
| **Writes client allowlists** | **✅⁶** | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| Flags unapproved servers in user configs | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ | ❌ | ❌ |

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
intent.

⁶ `policy export`, since 0.16.0: the servers `mcp.lock` approves, written as Claude Code's managed
settings, Copilot's `managed-settings.json`, Cursor's allowlist and Codex's `requirements.toml`,
which each client enforces. From 0.24.0 it also writes the marketplaces approved plugins come from
into Claude Code's, Copilot's and Codex's. `--wrap` (0.17.0) allows a stdio server only when it is started through
`nulladrift run`, and control plane 0.5.0 offers the same allowlists, built from the
organization's approvals, on its Policy page. No other tool's source contains a key of any of those formats. The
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
signed with Sigstore and timestamped.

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
schema changes by direction. Its pins can be signed with a locally generated Ed25519 key, and its
proxy can strip changed tools from `tools/list` in enforce mode (observe is the default). Its
"218 silent contract changes" headline is a sum of version-to-version diffs across nine npm
servers, in `audits/npm-top-mcp-drift-2026-10.md`.

`mcp-warden` keeps five tool keys from the raw wire object, so annotations and output schemas are
hashed whole, and classifies input-schema changes structurally. Any drift fails the check. Its
lock can be signed with Sigstore keyless signing over the overall digest (opt-in), and it can
check a lock against Sigstore-signed attestations from other parties (also opt-in). Most of the
lock is digests: the specification says raw descriptions and schemas must not be stored.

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
`NEW`, defaults unknown changes to `BREAKING`, diffs schemas down to individual arguments
(`arg_type_widened`, `arg_enum_widened`, `arg_became_required`), emits SARIF 2.1.0, and ships a
prompt-injection scanner in `risk.py`.

Its argument-level schema diffing is finer-grained than this project's. What it does not have is
`instructions`, `serverInfo.version` and `2026-07-28`.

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
   Claude Code, Copilot, Cursor and Codex allowlists, and none of the other nine writes a format a
   client enforces. `scan`'s half is shared: heldfast and `mcp-warden` also flag servers in a
   machine's user configs that no lock approves.

0.6.0 closed two gaps rather than opening a lead. Pinning the artifact and a CI-signed origin
are both things MCPTrust already did, and heldfast now pins npm and PyPI artifacts too.

Tool-definition hashing is solved several times over, and so, now, are `instructions` and the
current protocol revision. The margin is one field, which one other tool shares, the only clean
sweep of the nine, a lock a reviewer can read, and allowlists the clients enforce. heldfast or
MCPSense could close the first two by comparing one more field.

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
  by design and will not block a call; that is a standing decision, not an unbuilt feature. The
  allowlists it writes are enforced by the clients, and refuse a server, never a call.
- **Want one tool for many local clients, with a runtime guard and npm and PyPI artifact pins:**
  heldfast, with its CI probing configured.
- **Want evidence from somebody who is not the audited party:** legion-lock, with its single
  observer understood.
- **Want a scanner that judges whether a description is malicious:** `toolgate-pin`, `mcplock`,
  heldfast or MCPSense locally; Snyk Agent Scan or Cisco's `mcp-scanner` with a remote analysis
  service. This project ranks severity by shape and flags text addressed to the model, but never
  fails a build on it and does not judge intent.
- **Want to verify who built a package, or whether it is vulnerable:** `ftaakash/MCP-Lock` for
  attestations, `npm audit` and OSV for advisories. This project pins the bytes a server runs and
  reports when they change; it checks neither.

## What follows from this

Two options worth weighing. The first was taken in 0.17.0.

- **Interoperate with the AI SDK** rather than compete. It is on the default path and has no
  baseline store. Taken, though not as an importer between `fingerprintTools` maps and `mcp.lock`:
  `observeTools` in `@nulladrift/core` compares an AI SDK client's listing with the lock directly,
  and `lockToolFilter` does the same for the OpenAI Agents SDK.
- **Compete on the control plane, not on field coverage.** heldfast already had `instructions`
  and `2026-07-28` in September, before this page said nobody else did. The coverage lead is the
  most copyable thing here and the least of what a customer pays for.
