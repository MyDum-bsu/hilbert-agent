import { z } from "zod";
export const segment = z.string().regex(/^(?!\.{1,2}$)[a-zA-Z0-9._-]{1,100}$/u);
const pair = z
  .string()
  .refine(
    (s) =>
      s.split("/").length === 2 &&
      s.split("/").every((x) => segment.safeParse(x).success),
  );
export const kind = z.enum(["github_issue", "github_repo", "tool_watch"]);
export const watchInput = z.strictObject({
  target: z.string().min(1).max(250),
  kind: kind.optional(),
  repo: pair.optional(),
  keyword: z
    .string()
    .trim()
    .regex(/^[\p{L}\p{N}_. -]{1,100}$/u)
    .optional(),
});
export type Target = z.infer<typeof watchInput>;
export function watchTarget(input: Target) {
  const { target, kind: expected, repo, keyword } = watchInput.parse(input);
  const url =
    /^https:\/\/github\.com\/([^/#?]+)\/([^/#?]+)(?:\/(?:issues|pull)\/([1-9]\d*))?\/?$/u.exec(
      target,
    );
  const raw = url
    ? url[1] + "/" + url[2] + (url[3] ? "#" + url[3] : "")
    : target;
  const tool = raw.startsWith("tool:")
    ? raw.slice(5)
    : expected === "tool_watch"
      ? raw
      : null;
  if (tool !== null) {
    const slug = segment.parse(tool);
    if (expected && expected !== "tool_watch")
      throw new Error("Invalid watch kind");
    return {
      kind: "tool_watch" as const,
      key: "tool:" + slug,
      slug,
      ...(repo ? { repo } : {}),
      ...(keyword ? { keyword } : {}),
    };
  }
  const match = /^(?:(issue|repo):)?([^/]+)\/([^/#]+)(?:#([1-9]\d*))?$/u.exec(
    raw,
  );
  if (!match || repo || keyword) throw new Error("Invalid watch target");
  const [, prefix, first, second, n] = match;
  const name = pair.parse(first + "/" + second);
  const type = n ? "github_issue" : "github_repo";
  if (
    (prefix && prefix !== (n ? "issue" : "repo")) ||
    (expected && expected !== type)
  )
    throw new Error("Inconsistent watch target");
  return {
    kind: type,
    key: n ? "issue:" + name + "#" + n : "repo:" + name,
    owner: first,
    repo: second,
    ...(n ? { issue: z.int().positive().parse(Number(n)) } : {}),
  } as const;
}

// Only literal targets in the authenticated message may be persisted. A model
// cannot turn a request to watch one issue into a subscription to another.
export function watchKeys(text: string) {
  const keys = new Set<string>();
  for (const word of text.split(/\s+/u).slice(0, 24)) {
    if (!word.includes("/") && !word.startsWith("tool:")) continue;
    try {
      keys.add(watchTarget({ target: word }).key);
    } catch {
      continue;
    }
  }
  return Array.from(keys);
}
