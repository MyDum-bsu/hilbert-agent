import { randomBytes } from "node:crypto";
import { constants, writeFileSync } from "node:fs";
import type { ToolDefinition } from "eve";
import { z } from "zod";
import { redactFactoryHandoffText } from "./factory-handoff.ts";
import { resolveActorProjectTopic } from "./project-topics.ts";
import type { ReminderChat } from "./reminder-store.ts";
import { chatOfTurn } from "./reminder-tool.ts";
import {
  childPath,
  withRegularFile,
  withVaultDirectory,
} from "./scoped-vault-files.ts";
import { isOwnerUserId, ownerFactoryGroupId } from "./telegram-allowlist.ts";
import { currentTelegramScope } from "./telegram-scope.ts";
import type { ToolActor } from "./tool-scope.ts";
import { sendFile, type SendFileAnswer } from "../tools/send_file.ts";

export const HTML_PLAN_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
const MAX_HTML_PLAN_BYTES = 512 * 1024;

const nonBlank = (max: number) => z.string().max(max).regex(/\S/u);
const projectSlugSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u);
const nodeIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/u);

export const htmlPlanSectionSchema = z.strictObject({
  heading: nonBlank(160),
  body: z.string().max(4000).optional(),
  bullets: z.array(nonBlank(500)).max(32).optional(),
});

export const htmlPlanGapSchema = z.strictObject({
  area: nonBlank(120),
  current: nonBlank(400),
  target: nonBlank(400),
  severity: z.enum(["P0", "P1", "P2", "info"]),
  ownerAction: z.string().max(240).optional(),
});

export const htmlPlanDagNodeSchema = z.strictObject({
  id: nodeIdSchema,
  title: nonBlank(200),
  role: z.string().max(40).optional(),
  priority: z.number().int().min(1).max(5).optional(),
  deps: z.array(nodeIdSchema).max(16).optional(),
  status: z.string().max(40).optional(),
  acceptance: z.string().max(500).optional(),
});

export const htmlPlanQuestionSchema = z.strictObject({
  id: z.string().max(32).optional(),
  question: nonBlank(400),
  options: z.array(nonBlank(160)).max(6).optional(),
  recommendation: z.string().max(200).optional(),
});

export const htmlPlanReportSchema = z.strictObject({
  project: projectSlugSchema.optional(),
  title: nonBlank(200),
  summary: nonBlank(2000),
  status: z
    .enum(["proposal", "draft", "approval_required", "roadmap", "gap_analysis"])
    .optional(),
  generatedAt: z.string().max(64).optional(),
  sections: z.array(htmlPlanSectionSchema).max(24).optional(),
  gaps: z.array(htmlPlanGapSchema).max(64).optional(),
  dag: z.array(htmlPlanDagNodeSchema).max(64).optional(),
  openQuestions: z.array(htmlPlanQuestionSchema).max(20).optional(),
  nextStep: z.string().max(600).optional(),
  caption: z.string().max(1024).optional(),
});

export type HtmlPlanReportInput = z.infer<typeof htmlPlanReportSchema>;
type DagNode = z.infer<typeof htmlPlanDagNodeSchema>;

// Strip ASCII controls (keeping newline/tab for prose) and Unicode bidi overrides.
const UNSAFE_CHAR_RE =
  // eslint-disable-next-line no-control-regex -- intentionally stripping control chars
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/gu;

export function escapeHtml(value: string): string {
  return value
    .replace(UNSAFE_CHAR_RE, "")
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

function safeText(value: string): string {
  return escapeHtml(redactFactoryHandoffText(value));
}

function statusLabel(
  status: NonNullable<HtmlPlanReportInput["status"]>,
): string {
  switch (status) {
    case "approval_required":
      return "Approval Required";
    case "gap_analysis":
      return "Gap Analysis";
    case "roadmap":
      return "Roadmap";
    case "draft":
      return "Draft";
    default:
      return "Proposal";
  }
}

function computeDagWaves(nodes: readonly DagNode[]): Map<string, number> {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const memo = new Map<string, number>();
  const visiting = new Set<string>();

  const depthOf = (id: string): number => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 1; // cycle-safe fallback
    visiting.add(id);
    const node = byId.get(id);
    let wave = 1;
    if (node?.deps?.length) {
      for (const dep of node.deps) {
        if (byId.has(dep)) wave = Math.max(wave, depthOf(dep) + 1);
      }
    }
    visiting.delete(id);
    memo.set(id, wave);
    return wave;
  };

  for (const node of nodes) depthOf(node.id);
  return memo;
}

function renderParagraphs(text: string): string {
  return text
    .split(/\n{2,}/u)
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((chunk) => `<p>${safeText(chunk).replace(/\n/gu, "<br>")}</p>`)
    .join("");
}

function renderSections(sections: HtmlPlanReportInput["sections"]): string {
  if (!sections?.length) return "";
  return sections
    .map((section) => {
      const bodyHtml = section.body?.trim()
        ? renderParagraphs(section.body)
        : "";
      const bulletsHtml = section.bullets?.length
        ? `<ul class="bullets">${section.bullets
            .map((item) => `<li>${safeText(item)}</li>`)
            .join("")}</ul>`
        : "";
      return `<section class="card"><h2>${safeText(section.heading)}</h2>${bodyHtml}${bulletsHtml}</section>`;
    })
    .join("");
}

function renderGaps(gaps: HtmlPlanReportInput["gaps"]): string {
  if (!gaps?.length) return "";
  const rows = gaps
    .map((gap) => {
      const sevClass = `sev-${gap.severity.toLowerCase()}`;
      const actionCell = gap.ownerAction?.trim()
        ? safeText(gap.ownerAction)
        : "—";
      return `<tr><td data-label="Severity"><span class="pill ${sevClass}">${safeText(gap.severity)}</span></td><td data-label="Area"><strong>${safeText(gap.area)}</strong></td><td data-label="Current">${safeText(gap.current)}</td><td data-label="Target">${safeText(gap.target)}</td><td data-label="Owner Action">${actionCell}</td></tr>`;
    })
    .join("");
  return `<section class="card full"><h2>Gap Table <span class="count">${gaps.length}</span></h2><div class="table-wrap"><table><thead><tr><th>Severity</th><th>Area</th><th>Current</th><th>Target</th><th>Owner Action</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}

function renderDag(dag: HtmlPlanReportInput["dag"]): string {
  if (!dag?.length) return "";
  const waves = computeDagWaves(dag);
  const grouped = new Map<number, DagNode[]>();
  for (const node of dag) {
    const wave = waves.get(node.id) ?? 1;
    const list = grouped.get(wave) ?? [];
    list.push(node);
    grouped.set(wave, list);
  }
  const waveNumbers = [...grouped.keys()].sort((a, b) => a - b);
  const waveBlocks = waveNumbers
    .map((wave) => {
      const items = (grouped.get(wave) ?? [])
        .map((node) => {
          const prio =
            node.priority !== undefined
              ? `<span class="meta-chip">P${node.priority}</span>`
              : "";
          const role = node.role?.trim()
            ? `<span class="meta-chip">${safeText(node.role)}</span>`
            : "";
          const st = node.status?.trim()
            ? `<span class="meta-chip">${safeText(node.status)}</span>`
            : "";
          const deps = node.deps?.length
            ? `<div class="deps">${node.deps
                .map((d) => `<span class="dep-chip">← ${safeText(d)}</span>`)
                .join("")}</div>`
            : `<div class="deps"><span class="dep-root">Wave root</span></div>`;
          const acceptance = node.acceptance?.trim()
            ? `<p class="acceptance"><strong>Done when:</strong> ${safeText(node.acceptance)}</p>`
            : "";
          return `<article class="dag-node"><div class="dag-head"><code class="node-id">${safeText(node.id)}</code><div class="dag-meta">${prio}${role}${st}</div></div><h3>${safeText(node.title)}</h3>${deps}${acceptance}</article>`;
        })
        .join("");
      return `<div class="wave"><div class="wave-label">Wave ${wave}</div><div class="wave-grid">${items}</div></div>`;
    })
    .join("");
  return `<section class="card full"><h2>DAG Proposal <span class="count">${dag.length}</span></h2>${waveBlocks}</section>`;
}

function renderQuestions(
  questions: HtmlPlanReportInput["openQuestions"],
): string {
  if (!questions?.length) return "";
  const items = questions
    .map((q, index) => {
      const label = q.id?.trim() ? safeText(q.id) : `Q${index + 1}`;
      const optionsHtml = q.options?.length
        ? `<ol class="options">${q.options
            .map((opt) => `<li>${safeText(opt)}</li>`)
            .join("")}</ol>`
        : "";
      const recHtml = q.recommendation?.trim()
        ? `<p class="rec"><strong>Recommendation:</strong> ${safeText(q.recommendation)}</p>`
        : "";
      return `<article class="q-item"><div class="q-head"><code class="node-id">${label}</code><strong>${safeText(q.question)}</strong></div>${optionsHtml}${recHtml}</article>`;
    })
    .join("");
  return `<section class="card full"><h2>Owner Decisions Required <span class="count">${questions.length}</span></h2>${items}</section>`;
}

const REPORT_CSS = `
:root {
  color-scheme: light dark;
  --bg: #f3f5f4;
  --surface: #ffffff;
  --surface-alt: #f7f9f8;
  --border: #d8dfdc;
  --text: #151c19;
  --muted: #52605a;
  --accent: #0f6b4b;
  --accent-soft: #e4f3ec;
  --p0: #b42318;
  --p0-bg: #fee4e2;
  --p1: #b54708;
  --p1-bg: #fef0c7;
  --p2: #0f6b4b;
  --p2-bg: #dcfce7;
  --info: #344054;
  --info-bg: #eaecf0;
  --shadow: 0 1px 3px rgba(16, 24, 40, 0.08);
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #111417;
    --surface: #1b2025;
    --surface-alt: #22282e;
    --border: #313a42;
    --text: #eef2f0;
    --muted: #a3b1aa;
    --accent: #68d3a8;
    --accent-soft: #163329;
    --p0: #fda29b;
    --p0-bg: #4a1714;
    --p1: #fec84b;
    --p1-bg: #452c09;
    --p2: #6ce9a6;
    --p2-bg: #143625;
    --info: #d0d5dd;
    --info-bg: #2b333b;
    --shadow: 0 1px 4px rgba(0, 0, 0, 0.35);
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 1.25rem;
  padding-bottom: max(1.25rem, env(safe-area-inset-bottom));
  background: var(--bg);
  color: var(--text);
  font: 15px/1.55 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-variant-numeric: tabular-nums;
  -webkit-text-size-adjust: 100%;
  overflow-wrap: anywhere;
}
.shell { max-width: 64rem; margin: 0 auto; display: flex; flex-direction: column; gap: 1rem; }
header.hero {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 1.25rem 1.4rem;
  box-shadow: var(--shadow);
}
.eyebrow { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; margin-bottom: 0.6rem; }
.badge {
  display: inline-flex;
  align-items: center;
  padding: 0.18rem 0.6rem;
  border-radius: 999px;
  font-size: 0.78rem;
  font-weight: 600;
  background: var(--accent-soft);
  color: var(--accent);
}
.badge-neutral { background: var(--info-bg); color: var(--info); }
h1 { margin: 0 0 0.45rem; font-size: 1.45rem; line-height: 1.25; }
.summary { margin: 0; color: var(--muted); font-size: 0.98rem; }
.stamp { margin-top: 0.7rem; font-size: 0.8rem; color: var(--muted); }
main.grid { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fit, minmax(min(100%, 22rem), 1fr)); }
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 1.1rem 1.25rem;
  box-shadow: var(--shadow);
}
.card.full { grid-column: 1 / -1; }
h2 { margin: 0 0 0.75rem; font-size: 1.08rem; display: flex; align-items: center; gap: 0.5rem; }
h3 { margin: 0.45rem 0 0.35rem; font-size: 0.98rem; }
.count {
  font-size: 0.76rem;
  padding: 0.1rem 0.5rem;
  border-radius: 999px;
  background: var(--surface-alt);
  border: 1px solid var(--border);
  color: var(--muted);
}
p { margin: 0 0 0.65rem; }
p:last-child { margin-bottom: 0; }
ul.bullets, ol.options { margin: 0.4rem 0 0; padding-left: 1.25rem; }
ul.bullets li, ol.options li { margin: 0.3rem 0; }
.table-wrap { width: 100%; overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }
th, td { text-align: left; padding: 0.6rem 0.7rem; border-top: 1px solid var(--border); vertical-align: top; }
thead th { border-top: none; font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); background: var(--surface-alt); }
.pill { display: inline-block; padding: 0.12rem 0.5rem; border-radius: 999px; font-size: 0.76rem; font-weight: 700; }
.sev-p0 { background: var(--p0-bg); color: var(--p0); }
.sev-p1 { background: var(--p1-bg); color: var(--p1); }
.sev-p2 { background: var(--p2-bg); color: var(--p2); }
.sev-info { background: var(--info-bg); color: var(--info); }
.wave { margin-top: 0.9rem; }
.wave:first-of-type { margin-top: 0.25rem; }
.wave-label { font-size: 0.78rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); margin-bottom: 0.45rem; }
.wave-grid { display: grid; gap: 0.75rem; grid-template-columns: repeat(auto-fit, minmax(min(100%, 17rem), 1fr)); }
.dag-node { background: var(--surface-alt); border: 1px solid var(--border); border-radius: 10px; padding: 0.8rem 0.9rem; }
.dag-head { display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; flex-wrap: wrap; }
.dag-meta { display: flex; gap: 0.35rem; flex-wrap: wrap; }
code.node-id { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.82rem; font-weight: 700; color: var(--accent); background: var(--accent-soft); padding: 0.1rem 0.45rem; border-radius: 6px; max-width: 100%; overflow-wrap: anywhere; }
.meta-chip { font-size: 0.74rem; padding: 0.08rem 0.42rem; border-radius: 6px; border: 1px solid var(--border); color: var(--muted); background: var(--surface); max-width: 100%; overflow-wrap: anywhere; }
.deps { display: flex; flex-wrap: wrap; gap: 0.35rem; margin-top: 0.35rem; }
.dep-chip { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.76rem; padding: 0.1rem 0.42rem; border-radius: 6px; background: var(--info-bg); color: var(--info); max-width: 100%; overflow-wrap: anywhere; }
.dep-root { font-size: 0.76rem; color: var(--muted); }
.acceptance { margin-top: 0.5rem; font-size: 0.86rem; color: var(--muted); }
.q-item { padding: 0.75rem 0; border-top: 1px solid var(--border); }
.q-item:first-of-type { border-top: none; padding-top: 0; }
.q-head { display: flex; gap: 0.5rem; align-items: baseline; flex-wrap: wrap; }
.rec { margin-top: 0.45rem; font-size: 0.88rem; color: var(--accent); }
footer.approval {
  background: var(--surface);
  border: 1px solid var(--border);
  border-left: 4px solid var(--accent);
  border-radius: 10px;
  padding: 0.95rem 1.15rem;
  font-size: 0.9rem;
}
footer.approval .policy { margin-top: 0.35rem; font-size: 0.78rem; color: var(--muted); }
@media (max-width: 640px) {
  body { padding: 0.75rem; font-size: 14px; }
  header.hero, .card { padding: 0.95rem 1rem; }
  thead { display: none; }
  table, tbody, tr, td { display: block; width: 100%; }
  tr { border: 1px solid var(--border); border-radius: 10px; padding: 0.55rem 0.75rem; margin-bottom: 0.65rem; background: var(--surface-alt); }
  td { border-top: none; padding: 0.25rem 0; }
  td::before { content: attr(data-label) ": "; font-weight: 700; color: var(--muted); }
}
`.trim();

export function renderHtmlPlanReport(rawInput: HtmlPlanReportInput): string {
  const input = htmlPlanReportSchema.parse(rawInput);
  const project = input.project ? `#${safeText(input.project)}` : "Portfolio";
  const status = statusLabel(input.status ?? "proposal");
  const stamp = safeText(input.generatedAt ?? new Date().toISOString());
  const nextStep = input.nextStep?.trim()
    ? safeText(input.nextStep)
    : "Read-only proposal. Confirm explicitly in Telegram before staging any df3 handoff or operator action.";

  const mainContent = [
    renderSections(input.sections),
    renderGaps(input.gaps),
    renderDag(input.dag),
    renderQuestions(input.openQuestions),
  ]
    .filter(Boolean)
    .join("");

  const lang = /[А-Яа-яЁё]/u.test(`${input.title} ${input.summary}`)
    ? "ru"
    : "en";

  return [
    "<!doctype html>",
    `<html lang="${lang}">`,
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="${HTML_PLAN_CSP}">`,
    `<title>${safeText(input.title)} · ${project}</title>`,
    `<style>${REPORT_CSS}</style>`,
    "</head>",
    "<body>",
    '<div class="shell">',
    '<header class="hero">',
    `<div class="eyebrow"><span class="badge">${project}</span><span class="badge badge-neutral">${escapeHtml(status)}</span><span class="badge badge-neutral">DATA_ONLY</span></div>`,
    `<h1>${safeText(input.title)}</h1>`,
    `<p class="summary">${safeText(input.summary)}</p>`,
    `<div class="stamp">Generated ${stamp} · Self-contained offline report</div>`,
    "</header>",
    mainContent ? `<main class="grid">${mainContent}</main>` : "",
    `<footer class="approval"><div><strong>Next step:</strong> ${nextStep}</div><div class="policy">Hilbert v3 ↔ Darkfactory v3 · No external scripts or network calls · No work auto-enqueued</div></footer>`,
    "</div>",
    "</body>",
    "</html>",
  ]
    .filter(Boolean)
    .join("\n");
}

function safeFileSlug(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 40);
  return slug || "plan";
}

export function writeHtmlPlanReport(
  vaultDir: string,
  rawInput: HtmlPlanReportInput,
  now = new Date(),
): {
  readonly relativePath: string;
  readonly fileName: string;
  readonly bytes: number;
  readonly html: string;
} {
  const html = renderHtmlPlanReport(rawInput);
  const data = Buffer.from(html, "utf8");
  if (data.byteLength > MAX_HTML_PLAN_BYTES) {
    throw new Error("HTML plan report exceeds maximum size");
  }
  const datePart = now.toISOString().slice(0, 10);
  const stamp = now.toISOString().slice(11, 19).replace(/:/gu, "");
  const slug = safeFileSlug(rawInput.project ?? rawInput.title);
  const suffix = randomBytes(4).toString("hex");
  const fileName = `plan-${slug}-${stamp}-${suffix}.html`;
  const parts = ["attachments", datePart];

  withVaultDirectory(vaultDir, parts, true, (dir) => {
    const target = childPath(dir, fileName);
    withRegularFile(
      target,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      (fd) => {
        writeFileSync(fd, data);
      },
    );
  });

  return {
    relativePath: `${parts.join("/")}/${fileName}`,
    fileName,
    bytes: data.byteLength,
    html,
  };
}

export async function deliverHtmlPlanReport(
  rawInput: unknown,
  chat: ReminderChat | null,
  {
    actor,
    signal,
    botId,
    sendFileImpl = sendFile,
  }: {
    readonly actor?: ToolActor | null;
    readonly signal?: AbortSignal;
    readonly botId?: string | null;
    readonly sendFileImpl?: typeof sendFile;
  } = {},
): Promise<SendFileAnswer & { readonly relativePath?: string }> {
  const scope = currentTelegramScope(actor);
  const ownerFactoryGroup =
    scope?.role === "group" &&
    actor?.attributes?.iva_owner_factory_group === "true" &&
    scope.chatId === ownerFactoryGroupId() &&
    isOwnerUserId(scope.userId);
  if (!scope || (scope.role !== "owner" && !ownerFactoryGroup)) {
    return {
      ok: false,
      error: "HTML plan reports are available only to the owner.",
    };
  }
  const parsed = htmlPlanReportSchema.parse(rawInput);
  const boundTopic = resolveActorProjectTopic(actor);
  let resolvedProject = parsed.project;
  if (boundTopic !== null) {
    if (
      resolvedProject !== undefined &&
      resolvedProject !== boundTopic.projectId
    ) {
      return {
        ok: false,
        error: "HTML plan report project must match bound project topic.",
      };
    }
    resolvedProject = boundTopic.projectId;
  }
  const written = writeHtmlPlanReport(scope.vault, {
    ...parsed,
    ...(resolvedProject ? { project: resolvedProject } : {}),
  });
  const caption =
    parsed.caption?.trim() ||
    `${resolvedProject ? `#${resolvedProject} · ` : ""}${parsed.title}`.slice(
      0,
      1024,
    );
  const sent = await sendFileImpl(
    { path: written.relativePath, caption, as: "document" },
    chat,
    { actor, signal, botId },
  );
  return sent.ok ? { ...sent, relativePath: written.relativePath } : sent;
}

export function planReportTools(): Record<string, ToolDefinition> {
  return {
    send_plan_report: {
      __eveKind: "tool",
      description:
        "Render a self-contained offline HTML plan/approval report (roadmaps, gap tables, DAG proposals, open decisions) and send it to the current owner chat or project topic via send_file. Never auto-enqueues work.",
      inputSchema: htmlPlanReportSchema,
      execute: (input, ctx) =>
        deliverHtmlPlanReport(input, chatOfTurn(ctx), {
          actor: ctx.session?.auth?.current,
          signal: ctx.abortSignal,
        }),
    },
  };
}
