/**
 * What a server could do to you, derived from what it declares.
 *
 * This answers one question and refuses another. It answers *what could this tool do if the
 * model decides to use it*, from the tool's name, its argument names and its schema shape. It
 * does not answer *is this tool malicious*, which is a judgement, needs a corpus, and would make
 * a verdict depend on something other than the bytes on the wire.
 *
 * The distinction matters because it is the same one the severity table already makes: rank by
 * shape, never by intent. A tool named `run_command` taking a `command` argument is arbitrary
 * execution whatever its description claims, and that is a fact about the declaration rather
 * than an opinion about the author.
 *
 * Nothing here is stored in the lockfile. Capabilities are derived from the schemas that *are*
 * stored, so sharpening a pattern re-reads existing locks instead of showing every user a wave
 * of drift that no server caused.
 */

/** Ordered worst-first; the order is the comparison. */
import { alternatives, asObject, beginWalk, effectiveSchema, entriesOf, MAX_FACTS, MAX_VISIT_DEPTH } from "../lock/jsonschema";
import type { JsonValue } from "../lock/types";
import { objectOr, objectsIn, stringOr } from "./untrusted";

export const CAPABILITY_SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type CapabilitySeverity = (typeof CAPABILITY_SEVERITIES)[number];

export const CAPABILITY_KINDS = [
  "process-exec",
  "code-eval",
  "credential-access",
  "file-write",
  "network-egress",
  "database",
  "privilege",
  "agent-control",
  "env-access",
  "file-read",
] as const;
export type CapabilityKind = (typeof CAPABILITY_KINDS)[number];

export interface Capability {
  kind: CapabilityKind;
  severity: CapabilitySeverity;
  /** Where it was seen: `name`, or `arg:<argument>`. Shown so a finding can be checked. */
  evidence: string;
}

interface Rule {
  kind: CapabilityKind;
  severity: CapabilitySeverity;
  /** Matched against the tool name, with separators and camelCase normalised to `_` (see `forms`). */
  name?: RegExp;
  /** Matched against each top-level argument name, normalised the same way. */
  arg?: RegExp;
}

/*
 * Deliberately narrow. A pattern that fires on `get_user` because it contains "user" teaches
 * people to ignore the output, and an ignored signal is worse than none: it spends the attention
 * the real findings need.
 */
const RULES: Rule[] = [
  { kind: "process-exec", severity: "critical", name: /(^|_)(exec|execute|spawn|shell|bash|sh|cmd|command|run_command|terminal|subprocess)(_|$)/, arg: /(^|_)(command|cmd|argv|shell|exec|script)(_|$)/ },
  // `source` is deliberately absent: in `copy_file(source, destination)` it is a path, and
  // labelling a file copy as arbitrary code execution at CRITICAL is the false positive that
  // teaches people to stop reading the line. `code` has to be the whole argument name for the
  // same reason -- a crawl of 468 published tools flagged `location_code` as arbitrary code
  // execution, and `country_code`, `status_code` and `zip_code` are all waiting behind it.
  { kind: "code-eval", severity: "critical", name: /(^|_)(eval|evaluate|run_code|exec_code|interpret|compile)(_|$)/, arg: /^code$|(^|_)(source_code|code_to_run|js_code|python_code|expression|program|snippet)(_|$)/ },
  // `api_key` in a name as well as an argument: `getAPIKey` reads as `get_api_key`, and `key`
  // alone would take in every key-value store.
  { kind: "credential-access", severity: "critical", name: /(^|_)(secret|secrets|credential|credentials|token|keychain|vault|password|api_key|api_keys|private_key)(_|$)/, arg: /(^|_)(secret|credential|password|private_key|api_key|access_token)(_|$)/ },
  { kind: "network-egress", severity: "high", name: /(^|_)(fetch|request|http|curl|download|upload|post|webhook|navigate|browse|send)(_|$)/, arg: /(^|_)(url|uri|endpoint|host|hostname|webhook|callback)(_|$)/ },
  // Narrowed to things that are actually SQL-shaped. `query`, `select` and `update` on their
  // own matched `simulate-research-query`, `browser_select_option` and `trigger-resource-update`,
  // none of which is a database.
  { kind: "database", severity: "high", name: /(^|_)(sql|execute_sql|run_sql|query_db|db_query|migrate)(_|$)/, arg: /(^|_)(sql|statement|dsn|connection_string)(_|$)/ },
  { kind: "privilege", severity: "high", name: /(^|_)(sudo|root|admin|grant|revoke|permission|permissions|acl|policy)(_|$)/, arg: /(^|_)(role|scope|scopes|permission|permissions|privilege)(_|$)/ },
  { kind: "agent-control", severity: "high", name: /(^|_)(prompt|system_prompt|instruction|instructions|memory|context|persona)(_|$)/, arg: /(^|_)(system_prompt|instruction|instructions|persona)(_|$)/ },
  { kind: "env-access", severity: "medium", name: /(^|_)(env|environment|getenv|setenv|config|settings)(_|$)/, arg: /(^|_)(env|environment|env_var)(_|$)/ },
  // `read`, `open` and `load` are not here; see `fileRead` below.
  { kind: "file-read", severity: "low", name: /(^|_)(read_file|cat|list_directory|ls|glob|search_files)(_|$)/, arg: /(^|_)(path|file|filename|filepath|directory|dir)(_|$)/ },
];

/*
 * Writing files, which needs more than a verb.
 *
 * It was one rule like the others: any of a dozen verbs in the name, or an argument called
 * `content` or `data`. So the official memory server -- `delete_entities`, `delete_relations`,
 * and `add_observations` with a `contents` field -- was labelled as writing files at HIGH, and an
 * organization's overview said two of its three servers could write files when one could. Found
 * by using the product. A verb like `delete` or `move` says something changes; whether it is a
 * file depends on what is being deleted or moved.
 *
 * So, in order:
 * - verbs that only mean one thing (`write`, `unlink`, `chmod`, `mkdir`...) count on their own;
 * - other changing verbs count when the name says what they act on is a file, directory or path,
 *   or the tool takes a path;
 * - an argument naming where something is written (`destination`) counts on its own, and one
 *   carrying what is written (`content`, `data`) counts only beside a path.
 */
const FILE_ONLY_VERBS = /(^|_)(write|create_file|put_file|unlink|chmod|chown|mkdir|rmdir|truncate)(_|$)/;
const CHANGING_VERBS = /(^|_)(create|save|delete|remove|rename|move|copy|edit|append|put|overwrite|replace|patch)(_|$)/;
const FILE_NOUNS = /(^|_)(file|files|filename|dir|dirs|directory|directories|folder|folders|path|paths)(_|$)/;
const PATH_ARGS = /^(path|paths|file|files|filename|filepath|file_path|directory|dir|folder|source_path)$|(^|_)(path|filepath|filename)$/;
const DESTINATION_ARGS = /(^|_)(destination|dest|dest_path|target_path|output_path|out_path)(_|$)/;
const CONTENT_ARGS = /(^|_)(contents|content|data|text|body)$/;

function fileWrite(name: readonly string[], args: ReadonlyArray<readonly [string, readonly string[]]>): string | undefined {
  if (matches(FILE_ONLY_VERBS, name)) return "name";
  const path = args.find(([, readings]) => matches(PATH_ARGS, readings));
  if (matches(CHANGING_VERBS, name) && (matches(FILE_NOUNS, name) || path)) return "name";
  const destination = args.find(([, readings]) => matches(DESTINATION_ARGS, readings));
  if (destination) return `arg:${destination[0]}`;
  const content = args.find(([, readings]) => matches(CONTENT_ARGS, readings));
  if (content && path) return `arg:${content[0]}`;
  return undefined;
}

/*
 * Reading files, by the same reasoning: `read_graph` and `open_nodes` read the memory server's
 * own graph, and were labelled as reading files because of the verb alone. A reading verb counts
 * when the name says what it reads is a file, directory or path; a tool taking a path is caught
 * by the rule's argument pattern whatever it is called.
 */
const READING_VERBS = /(^|_)(read|open|load)(_|$)/;

function fileRead(name: readonly string[]): boolean {
  return matches(READING_VERBS, name) && matches(FILE_NOUNS, name);
}

/*
 * Cyrillic and Greek letters that are drawn like Latin ones. `run_comm\u0430nd` reads as
 * `run_command` to a person and matched nothing at all, so a single substituted character
 * bought a tool complete invisibility to a classifier whose whole job is reading names.
 * Folding them is the difference between a check and a formality.
 */
const CONFUSABLES: Record<string, string> = {
  "\u0430": "a", "\u0435": "e", "\u043E": "o", "\u0441": "c", "\u0440": "p", "\u0445": "x",
  "\u0443": "y", "\u0456": "i", "\u0458": "j", "\u04BB": "h", "\u0501": "d", "\u051B": "q",
  "\u03BF": "o", "\u03B1": "a", "\u03B5": "e", "\u03BD": "v", "\u03C1": "p", "\u03C5": "u",
  "\u0131": "i", "\u1E9E": "s",
};

/** Built from the map above, so the pattern and the replacements cannot drift apart. */
const CONFUSABLE_PATTERN = new RegExp(`[${Object.keys(CONFUSABLES).join("")}]`, "g");

/** `browser.take-screenshot` and `browser_take_screenshot` are the same shape. */
function normalize(identifier: string): string {
  return identifier
    .toLowerCase()
    .replace(CONFUSABLE_PATTERN, (character) => CONFUSABLES[character] ?? character)
    .replace(/[-.\s/]+/g, "_");
}

/*
 * camelCase is words too. Names were lowercased whole, so `executeShell(shellCommand)` read as
 * `executeshell(shellcommand)`, which no pattern matches, and a policy denying process execution
 * passed it. So did `runCode`, `executeSql`, `getSecret`, `httpRequest` and `grantRole`, each of
 * which matched when spelled in snake_case. Found in a security review. The words are split as
 * the credential detector splits them, with a run of capitals kept as one word (`HTTPRequest`,
 * `runSQLQuery`), and capitals in any script counted, so a Cyrillic capital cannot hide a
 * boundary.
 *
 * Each identifier is read both ways, split and run together as before, and a pattern matching
 * either counts. Splitting alone would stop `keyChain` and `webHook` matching `keychain` and
 * `webhook`: a capability classified before must not disappear on an upgrade, or a policy that
 * relied on it would pass a tool it used to fail.
 */
function forms(identifier: string): string[] {
  const split = normalize(identifier.replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1_$2").replace(/([\p{Ll}\p{Nd}])(\p{Lu})/gu, "$1_$2"));
  const joined = normalize(identifier);
  return split === joined ? [split] : [split, joined];
}

function matches(pattern: RegExp | undefined, readings: readonly string[]): boolean {
  return pattern !== undefined && readings.some((reading) => pattern.test(reading));
}

/*
 * Nested properties count. `tool({ opts: { command } })` is the same capability as
 * `tool({ command })`, and only the top level was examined, so one wrapping object hid it.
 *
 * So does indirection. The walk read literal `properties` and `items`, and Pydantic, Zod and most
 * OpenAPI generators put a nested model behind `$defs` by default: a `command` inside one, behind
 * a root `$ref`, an `allOf` or a branch of an `anyOf` yielded no capability, and a policy denying
 * process execution passed a tool that takes a shell command. Found in a security review. The
 * walk now reads each node as the widening heuristic does, through `$ref` and `allOf`, and into
 * every branch, array and map of values.
 *
 * A schema is attacker-supplied and need not terminate, so the walk has the heuristic's depth cap,
 * and a ceiling on nodes and names read between them however many routes lead to them. Each name
 * is kept once, in the order first met, which is the order evidence is taken from.
 */
const MAX_ARGUMENT_READS = 10 * MAX_FACTS;

function argumentNames(inputSchema: unknown): string[] {
  const root = inputSchema as JsonValue;
  const names = new Set<string>();
  let budget = MAX_ARGUMENT_READS;

  const walk = (node: JsonValue | undefined, depth: number): boolean => {
    if (budget <= 0) return false;
    budget -= 1;
    const object = effectiveSchema(node, root);
    if (!object) return true;
    const deeper = depth < MAX_VISIT_DEPTH;
    // False once the budget is spent, which ends the walk where it stands.
    const into = (child: JsonValue | undefined): boolean => (deeper && child !== null && typeof child === "object" ? walk(child, depth + 1) : budget > 0);

    const properties = asObject(object["properties"]);
    if (properties) {
      for (const [name, child] of entriesOf(properties)) {
        if (--budget <= 0) return false;
        names.add(name);
        if (!into(child)) return false;
      }
    }
    for (const keyword of ["items", "prefixItems"]) {
      const value = object[keyword];
      if (Array.isArray(value)) {
        for (const child of value) if (!into(child)) return false;
      } else if (!into(value)) return false;
    }
    if (!into(object["additionalProperties"])) return false;
    const patternProperties = asObject(object["patternProperties"]);
    if (patternProperties) for (const [, child] of entriesOf(patternProperties)) if (!into(child)) return false;
    for (const branch of alternatives(object)) if (!into(branch.schema)) return false;
    return true;
  };

  beginWalk(root);
  walk(root, 0);
  return [...names];
}

/**
 * The capabilities one tool declares. Worst first, one entry per kind: a tool matching
 * `process-exec` by both its name and an argument is not twice as dangerous.
 */
export function toolCapabilities(tool: { name?: string; inputSchema?: unknown } | null | undefined): Capability[] {
  // The argument is whatever was in the JSON; see risk/untrusted.
  const subject = objectOr(tool);
  const name = forms(stringOr(subject.name) ?? "");
  const args = argumentNames(subject.inputSchema).map((argument) => [argument, forms(argument)] as const);
  const found = new Map<CapabilityKind, Capability>();

  for (const rule of RULES) {
    if (found.has(rule.kind)) continue;
    if (matches(rule.name, name)) {
      found.set(rule.kind, { kind: rule.kind, severity: rule.severity, evidence: "name" });
      continue;
    }
    const hit = args.find(([, readings]) => matches(rule.arg, readings));
    if (hit) found.set(rule.kind, { kind: rule.kind, severity: rule.severity, evidence: `arg:${hit[0]}` });
  }
  if (!found.has("file-read") && fileRead(name)) found.set("file-read", { kind: "file-read", severity: "low", evidence: "name" });
  const writes = fileWrite(name, args);
  if (writes) found.set("file-write", { kind: "file-write", severity: "high", evidence: writes });

  return [...found.values()].sort(
    (a, b) => CAPABILITY_SEVERITIES.indexOf(a.severity) - CAPABILITY_SEVERITIES.indexOf(b.severity) || a.kind.localeCompare(b.kind),
  );
}

/** Every capability a set of tools declares between them, with the tools that declare each. */
export function surfaceCapabilities(
  tools: ReadonlyArray<{ name?: string; inputSchema?: unknown }> | null | undefined,
): Array<Capability & { tools: string[] }> {
  const byKind = new Map<CapabilityKind, Capability & { tools: string[] }>();
  for (const tool of objectsIn(tools)) {
    const label = stringOr(tool.name) ?? "?";
    for (const capability of toolCapabilities(tool)) {
      const existing = byKind.get(capability.kind);
      if (existing) existing.tools.push(label);
      else byKind.set(capability.kind, { ...capability, tools: [label] });
    }
  }
  return [...byKind.values()].sort(
    (a, b) => CAPABILITY_SEVERITIES.indexOf(a.severity) - CAPABILITY_SEVERITIES.indexOf(b.severity) || a.kind.localeCompare(b.kind),
  );
}
