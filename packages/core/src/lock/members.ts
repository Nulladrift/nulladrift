/**
 * Turning what a server lists -- a tool, a resource, a template, a prompt -- into the entry that
 * goes in `mcp.lock`, with its digest.
 *
 * Moved here from the collector so that anything holding a server's live listing can compare it
 * with the lock and reach the answer `nulladrift check` would: the collector itself, and an agent
 * that checks the tools its MCP client was handed (see `runtime/tools`). One builder, so a digest
 * computed in an agent is the digest in the lock.
 *
 * The input types are structural, not the MCP SDK's: an agent framework hands over the same
 * fields under its own type, and a dependency on one SDK would make every other one a cast.
 */
import { digest, toJson } from "./canonical";
import { extractHeaderParams, normalizeSchema, resolveBehavior, stripIgnoredMeta } from "./normalize";
import type { JsonObject, LockedAnnotations, LockedIcon, LockedPrompt, LockedResource, LockedResourceTemplate, LockedTool } from "./types";

/** An icon as a server lists it. */
export interface IconInput {
  src: string;
  mimeType?: string;
  sizes?: string[];
  theme?: "light" | "dark";
}

/** A tool as `tools/list` returns it. Anything not named here is not locked. */
export interface ToolInput {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: unknown;
  icons?: readonly IconInput[];
  execution?: unknown;
  _meta?: unknown;
}

export interface ResourceInput {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  annotations?: unknown;
  icons?: readonly IconInput[];
  _meta?: unknown;
}

export interface ResourceTemplateInput {
  uriTemplate: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  annotations?: unknown;
  icons?: readonly IconInput[];
  _meta?: unknown;
}

export interface PromptInput {
  name: string;
  title?: string;
  description?: string;
  arguments?: ReadonlyArray<{ name: string; title?: string; description?: string; required?: boolean }>;
  icons?: readonly IconInput[];
  _meta?: unknown;
}

/**
 * Members are stored in one order, whatever order the server lists them in, so that a server
 * reordering its list is not a whole-file diff, nor a new digest: by name, then by URI or URI
 * template, then by digest for copies that share both.
 *
 * By name alone, two resources that shared a name (a server may list `README.md` from two folders)
 * kept the server's order, so the same two in the other order gave the server another digest, and
 * `lock` rewrote the file for nothing. A lock written that way still verifies, since its digests are
 * recomputed in the order it holds, and still compares clean: the comparison takes members as a set.
 */
export function byName<T extends { name: string }>(members: readonly T[]): T[] {
  const field = (member: T, key: string): string => {
    const value = (member as Record<string, unknown>)[key];
    return typeof value === "string" ? value : "";
  };
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return [...members].sort(
    (a, b) =>
      order(a.name, b.name) || order(field(a, "uri"), field(b, "uri")) || order(field(a, "uriTemplate"), field(b, "uriTemplate")) || order(field(a, "digest"), field(b, "digest")),
  );
}

export function lockIcons(icons: readonly IconInput[] | undefined): LockedIcon[] | undefined {
  if (!icons || icons.length === 0) return undefined;
  return icons.map((icon) => ({
    src: icon.src,
    mimeType: icon.mimeType,
    sizes: icon.sizes,
    theme: icon.theme,
  }));
}

/** Every member's digest covers its own locked fields; the digest itself is added afterwards. */
function sealed<T extends object>(entry: T): T & { digest: string } {
  return { ...entry, digest: digest(toJson(entry)) };
}

export function lockTool(tool: ToolInput, ignoredMeta: readonly string[] = []): LockedTool {
  const annotations = tool.annotations as LockedAnnotations | undefined;
  const inputSchema = normalizeSchema(toJson(tool.inputSchema)) as JsonObject;
  const headerParams = extractHeaderParams(inputSchema);

  return sealed({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema,
    outputSchema: tool.outputSchema ? (normalizeSchema(toJson(tool.outputSchema)) as JsonObject) : undefined,
    annotations: annotations ? ({ ...annotations } as LockedAnnotations) : undefined,
    behavior: resolveBehavior(annotations),
    headerParams: headerParams.length > 0 ? headerParams : undefined,
    icons: lockIcons(tool.icons),
    execution: tool.execution ? (toJson(tool.execution) as JsonObject) : undefined,
    meta: stripIgnoredMeta(toJson(tool._meta), ignoredMeta),
  });
}

export function lockResource(resource: ResourceInput, ignoredMeta: readonly string[] = []): LockedResource {
  return sealed({
    uri: resource.uri,
    name: resource.name,
    title: resource.title,
    description: resource.description,
    mimeType: resource.mimeType,
    annotations: resource.annotations ? (toJson(resource.annotations) as JsonObject) : undefined,
    icons: lockIcons(resource.icons),
    meta: stripIgnoredMeta(toJson(resource._meta), ignoredMeta),
  });
}

export function lockResourceTemplate(template: ResourceTemplateInput, ignoredMeta: readonly string[] = []): LockedResourceTemplate {
  return sealed({
    uriTemplate: template.uriTemplate,
    name: template.name,
    title: template.title,
    description: template.description,
    mimeType: template.mimeType,
    annotations: template.annotations ? (toJson(template.annotations) as JsonObject) : undefined,
    icons: lockIcons(template.icons),
    meta: stripIgnoredMeta(toJson(template._meta), ignoredMeta),
  });
}

export function lockPrompt(prompt: PromptInput, ignoredMeta: readonly string[] = []): LockedPrompt {
  return sealed({
    name: prompt.name,
    title: prompt.title,
    description: prompt.description,
    arguments:
      prompt.arguments && prompt.arguments.length > 0
        ? prompt.arguments.map((argument) => ({
            name: argument.name,
            // The spec gives PromptArgument a `title` (it extends BaseMetadata); the SDK's type
            // has not caught up, so it is read off the wire rather than skipped.
            title: argument.title,
            description: argument.description,
            required: argument.required,
          }))
        : undefined,
    icons: lockIcons(prompt.icons),
    meta: stripIgnoredMeta(toJson(prompt._meta), ignoredMeta),
  });
}
