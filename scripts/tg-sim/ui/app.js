const HTML_ESCAPES = new Map([
  ["&", "&amp;"],
  ["<", "&lt;"],
  [">", "&gt;"],
  ['"', "&quot;"],
  ["'", "&#39;"],
]);

const DANGEROUS_CONTAINERS = new Set(["script", "style", "iframe", "object"]);
const SIMPLE_ALLOWED_TAGS = new Set([
  "b",
  "i",
  "code",
  "pre",
  "details",
  "summary",
  "blockquote",
]);

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) =>
    HTML_ESCAPES.get(char),
  );
}

function decodeBasicEntities(value) {
  return String(value).replace(
    /&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos);/giu,
    (entity, body) => {
      const lower = body.toLowerCase();
      if (lower === "amp") return "&";
      if (lower === "lt") return "<";
      if (lower === "gt") return ">";
      if (lower === "quot") return '"';
      if (lower === "apos") return "'";
      const radix = lower.startsWith("#x") ? 16 : 10;
      const digits = lower.startsWith("#x") ? lower.slice(2) : lower.slice(1);
      const code = Number.parseInt(digits, radix);
      if (!Number.isSafeInteger(code) || code < 0 || code > 0x10ffff)
        return entity;
      try {
        return String.fromCodePoint(code);
      } catch {
        return entity;
      }
    },
  );
}

function safeHttpsUrl(raw) {
  if (typeof raw !== "string") return undefined;
  const decoded = decodeBasicEntities(raw).trim();
  if (!/^https:\/\//iu.test(decoded)) return undefined;
  try {
    const url = new URL(decoded);
    if (url.protocol !== "https:") return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

function hrefFromAttributes(attributes) {
  const match = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu.exec(
    attributes,
  );
  return safeHttpsUrl(match?.[1] ?? match?.[2] ?? match?.[3]);
}

function splitTrailingUrlPunctuation(value) {
  let url = value;
  let trailing = "";
  while (url.length > 0 && /[.,!?;:)\]]/u.test(url.at(-1))) {
    trailing = `${url.at(-1)}${trailing}`;
    url = url.slice(0, -1);
  }
  return { url, trailing };
}

function linkTag(url, label) {
  return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`;
}

function appendTextWithLinks(output, text, allowLinks) {
  if (!allowLinks) return output + escapeHtml(text);
  const pattern = /https:\/\/[^\s<>"']+/giu;
  let result = output;
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    result += escapeHtml(text.slice(cursor, index));
    const parts = splitTrailingUrlPunctuation(match[0]);
    const safe = safeHttpsUrl(parts.url);
    result +=
      safe === undefined
        ? escapeHtml(match[0])
        : linkTag(safe, parts.url) + escapeHtml(parts.trailing);
    cursor = index + match[0].length;
  }
  result += escapeHtml(text.slice(cursor));
  return result;
}

function openingMarkup(tag, attributes) {
  if (tag === "a") {
    const href = hrefFromAttributes(attributes);
    if (href === undefined) return { html: "", stackName: "a-disabled" };
    return {
      html: `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">`,
      stackName: "a",
    };
  }
  if (tag === "blockquote") {
    const expandable = /(?:^|\s)expandable(?:\s|=|$)/iu.test(attributes);
    if (expandable)
      return {
        html: '<details class="quote-expand"><summary>Expandable quote</summary><blockquote expandable>',
        stackName: "quote-expand",
      };
    return { html: "<blockquote>", stackName: "blockquote" };
  }
  return { html: `<${tag}>`, stackName: tag };
}

function closingMarkup(stackName) {
  if (stackName === "quote-expand") return "</blockquote></details>";
  if (stackName === "a-disabled") return "";
  return `</${stackName}>`;
}

export function sanitizeTelegramHtml(input) {
  const source = String(input ?? "");
  const stack = [];
  let output = "";
  let index = 0;

  const inNamedTag = (name) => stack.some((entry) => entry === name);
  const appendText = (text) => {
    const embeddedInCode = inNamedTag("code") || inNamedTag("pre");
    output = appendTextWithLinks(
      output,
      text,
      !embeddedInCode && !inNamedTag("a"),
    );
  };
  const closeThrough = (tag) => {
    const names =
      tag === "blockquote"
        ? ["blockquote", "quote-expand"]
        : tag === "a"
          ? ["a", "a-disabled"]
          : [tag];
    let matchIndex = -1;
    for (let position = stack.length - 1; position >= 0; position -= 1) {
      if (names.includes(stack[position])) {
        matchIndex = position;
        break;
      }
    }
    if (matchIndex < 0) return;
    while (stack.length > matchIndex) output += closingMarkup(stack.pop());
  };
  const finish = () => {
    while (stack.length > 0) output += closingMarkup(stack.pop());
    return output;
  };

  while (index < source.length) {
    const tagStart = source.indexOf("<", index);
    if (tagStart < 0) {
      appendText(source.slice(index));
      break;
    }
    appendText(source.slice(index, tagStart));
    const tagMatch = /^<\s*(\/)?\s*([A-Za-z][A-Za-z0-9]*)\b([^>]*)>/u.exec(
      source.slice(tagStart),
    );
    if (!tagMatch) {
      appendText("<");
      index = tagStart + 1;
      continue;
    }

    const closing = tagMatch[1] === "/";
    const tag = tagMatch[2].toLowerCase();
    const attributes = tagMatch[3] ?? "";
    const wholeTag = tagMatch[0];

    if (DANGEROUS_CONTAINERS.has(tag)) {
      if (!closing) {
        const closePattern = new RegExp(`<\\s*\\/\\s*${tag}\\s*>`, "iu");
        const rest = source.slice(tagStart + wholeTag.length);
        const closeMatch = closePattern.exec(rest);
        if (closeMatch === null) return finish();
        index =
          tagStart + wholeTag.length + closeMatch.index + closeMatch[0].length;
      } else {
        index = tagStart + wholeTag.length;
      }
      continue;
    }

    if (SIMPLE_ALLOWED_TAGS.has(tag) || tag === "a") {
      if (closing) {
        closeThrough(tag);
      } else {
        const opened = openingMarkup(tag, attributes);
        output += opened.html;
        stack.push(opened.stackName);
      }
    }
    index = tagStart + wholeTag.length;
  }
  return finish();
}

export const renderTelegramHtml = sanitizeTelegramHtml;

const ROOM_TITLES = new Map([
  ["owner_dm", "Owner DM + Darkfactory"],
  ["guest_a_dm", "Guest A DM"],
  ["guest_b_dm", "Guest B DM"],
  ["group_lab", "Group Lab"],
]);

const ui = {
  data: undefined,
  currentRoom: "owner_dm",
  actorSelections: new Map(),
  xray: new Map(),
  xrayOrder: [],
  lastHashByScope: new Map(),
  refreshTimer: 0,
  typingTimer: 0,
  sending: false,
};

function byId(id) {
  return document.getElementById(id);
}

function objectValue(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value
    : {};
}

function arrayValue(value) {
  return Array.isArray(value) ? value : [];
}

function messageId(message) {
  return message.messageId ?? message.message_id ?? 0;
}

function messageThreadId(message) {
  return message.threadId ?? message.message_thread_id;
}

function messageFrom(message) {
  return objectValue(message.from);
}

function actorName(message) {
  const from = messageFrom(message);
  return from.name ?? from.first_name ?? "Unknown";
}

function isBotMessage(message) {
  const from = messageFrom(message);
  return message.fromBot === true || from.is_bot === true;
}

function messageText(message) {
  return String(message.text ?? message.caption ?? "");
}

function replyMarkup(message) {
  return objectValue(message.replyMarkup ?? message.reply_markup);
}

function roomTitle(room) {
  return ROOM_TITLES.get(room.key) ?? room.key;
}

function currentChat() {
  return arrayValue(ui.data?.chats).find((chat) => chat.key === ui.currentRoom);
}

function showError(error) {
  const banner = byId("error-banner");
  if (!banner) return;
  if (!error) {
    banner.hidden = true;
    banner.textContent = "";
    return;
  }
  banner.hidden = false;
  banner.textContent = error instanceof Error ? error.message : String(error);
}

async function apiJson(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    signal: options.signal ?? AbortSignal.timeout(120_000),
    headers: {
      "content-type": "application/json",
      ...(options.headers ?? {}),
    },
  });
  const text = await response.text();
  let body;
  try {
    body = text === "" ? {} : JSON.parse(text);
  } catch {
    throw new Error(`HTTP ${response.status}: response was not JSON`);
  }
  if (!response.ok || body.ok === false) {
    const message =
      body.error?.message ?? body.description ?? `HTTP ${response.status}`;
    throw new Error(message);
  }
  return body;
}

async function postJson(path, payload) {
  return apiJson(path, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

function selectedActor(room) {
  const actors = arrayValue(room?.actors);
  const selected = ui.actorSelections.get(room?.key);
  if (actors.some((actor) => actor.name === selected)) return selected;
  return actors[0]?.name ?? "Owner";
}

function selectedThreadId() {
  const input = byId("topic-input");
  const raw = input?.value.trim() ?? "";
  if (raw === "") return undefined;
  const value = Number.parseInt(raw, 10);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function replaceChatState(chat) {
  if (!ui.data || !chat?.key) return;
  const chats = arrayValue(ui.data.chats);
  const index = chats.findIndex((candidate) => candidate.key === chat.key);
  if (index >= 0) chats[index] = chat;
  const rooms = arrayValue(ui.data.rooms);
  const roomIndex = rooms.findIndex((candidate) => candidate.key === chat.key);
  if (roomIndex >= 0) {
    rooms[roomIndex] = {
      ...rooms[roomIndex],
      actors: chat.actors,
      controls: chat.controls,
      messageCount: arrayValue(chat.messages).length,
    };
  }
}

function addXray(telemetry) {
  if (
    !telemetry ||
    typeof telemetry.turnId !== "string" ||
    ui.xray.has(telemetry.turnId)
  )
    return false;
  const scope = String(telemetry.scopeId ?? "unknown-scope");
  const hash = String(telemetry.systemPrefixHash ?? "");
  const cacheHit = hash !== "" && ui.lastHashByScope.get(scope) === hash;
  if (hash !== "") ui.lastHashByScope.set(scope, hash);
  ui.xray.set(telemetry.turnId, { telemetry, cacheHit });
  ui.xrayOrder.push(telemetry.turnId);
  return true;
}

function clearXrayForRoom(roomKey) {
  const remove = [];
  for (const [turnId] of ui.xray) {
    if (turnId.startsWith(`turn-${roomKey}-`)) remove.push(turnId);
  }
  for (const turnId of remove) ui.xray.delete(turnId);
  ui.xrayOrder = ui.xrayOrder.filter((turnId) => ui.xray.has(turnId));
}

async function refreshState() {
  const body = await apiJson("/api/state");
  ui.data = body;
  if (!arrayValue(body.chats).some((chat) => chat.key === ui.currentRoom))
    ui.currentRoom = arrayValue(body.chats)[0]?.key ?? "owner_dm";
  renderApp();
}

function scheduleRefresh() {
  if (ui.refreshTimer !== 0) return;
  ui.refreshTimer = window.setTimeout(() => {
    ui.refreshTimer = 0;
    refreshState().catch(showError);
  }, 80);
}

function renderMode() {
  const badge = byId("mode-badge");
  const target = byId("target-status");
  const headerPill = byId("header-mode-pill");
  const headerLabel = byId("header-mode-label");
  if (!badge || !target || !ui.data) return;
  const mode = String(ui.data.mode ?? "mock").toUpperCase();
  const isLive = mode === "LIVE";
  badge.textContent = mode;
  badge.classList.toggle("live", isLive);
  const targetInfo = objectValue(ui.data.target);
  const inProcess = targetInfo.inProcess === true;
  target.textContent =
    targetInfo.validated === true
      ? inProcess
        ? "in-process Hilbert ACP"
        : "live Hilbert ACP loopback"
      : isLive
        ? "target unavailable"
        : "deterministic mock";
  if (headerPill && headerLabel) {
    headerPill.classList.toggle("live", isLive);
    headerPill.classList.toggle("mock", !isLive);
    headerLabel.textContent = isLive
      ? inProcess
        ? "LIVE · Hilbert ACP (in-process)"
        : "LIVE · Hilbert ACP"
      : "MOCK · Synthetic";
    if (typeof targetInfo.url === "string") {
      headerPill.title = `Target: ${targetInfo.url}`;
    } else {
      headerPill.title = "Deterministic in-memory mock runtime";
    }
  }
}

function renderRooms() {
  const list = byId("room-list");
  if (!list || !ui.data) return;
  list.textContent = "";
  for (const room of arrayValue(ui.data.rooms)) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `room-button${room.key === ui.currentRoom ? " active" : ""}`;
    const title = document.createElement("strong");
    title.textContent = roomTitle(room);
    const meta = document.createElement("span");
    const count = room.messageCount ?? 0;
    meta.textContent = `${room.role} room - ${count} messages`;
    button.append(title, meta);
    button.addEventListener("click", () => {
      ui.currentRoom = room.key;
      renderApp();
    });
    list.append(button);
  }
}

function renderActorSelector() {
  const select = byId("actor-select");
  const room = currentChat();
  if (!select || !room) return;
  const wanted = selectedActor(room);
  select.textContent = "";
  for (const actor of arrayValue(room.actors)) {
    const option = document.createElement("option");
    option.value = actor.name;
    option.textContent = actor.username
      ? `${actor.name} (@${actor.username})`
      : actor.name;
    select.append(option);
  }
  select.value = wanted;
}

function renderPresets() {
  const list = byId("preset-list");
  if (!list || !ui.data) return;
  list.textContent = "";
  const presets = arrayValue(ui.data.presets).filter(
    (preset) => preset.room === ui.currentRoom,
  );
  if (presets.length === 0) {
    const empty = document.createElement("p");
    empty.className = "target-status";
    empty.textContent = "No preset for this room.";
    list.append(empty);
    return;
  }
  for (const preset of presets) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "preset-button";
    button.textContent = preset.title;
    button.title = preset.purpose ?? preset.id;
    button.addEventListener("click", () => runPreset(preset.id));
    list.append(button);
  }
}

function formatTime(message) {
  const seconds = message.date;
  if (typeof seconds !== "number") return "";
  return new Date(seconds * 1000).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function appendReactions(bubble, message) {
  const reactions = arrayValue(message.reactions);
  if (reactions.length === 0) return;
  const row = document.createElement("div");
  row.className = "reaction-row";
  for (const reaction of reactions) {
    const pill = document.createElement("span");
    pill.className = "reaction-pill";
    const count = reaction.count ?? 1;
    pill.textContent = `${reaction.emoji ?? "reaction"} ${count}`;
    row.append(pill);
  }
  bubble.append(row);
}

function appendAttachments(bubble, message) {
  const attachments = arrayValue(message.attachments);
  if (attachments.length === 0) return;
  const row = document.createElement("div");
  row.className = "attachment-row";
  for (const attachment of attachments) {
    const link = document.createElement("a");
    link.className = "attachment-link";
    link.href =
      attachment.url ??
      `/api/attachments/${encodeURIComponent(attachment.fileId ?? "")}`;
    link.textContent = `${attachment.kind ?? "file"}: ${attachment.filename ?? "attachment"}`;
    row.append(link);
  }
  bubble.append(row);
}

function appendInlineKeyboard(bubble, message, room) {
  const markup = replyMarkup(message);
  const rows = arrayValue(markup.inline_keyboard);
  if (rows.length === 0) return;
  const keyboard = document.createElement("div");
  keyboard.className = "inline-keyboard";
  for (const rowValue of rows) {
    const row = document.createElement("div");
    row.className = "inline-row";
    for (const buttonValue of arrayValue(rowValue)) {
      const data = buttonValue?.callback_data;
      if (typeof data !== "string") continue;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "inline-button";
      button.textContent = String(buttonValue.text ?? data);
      button.addEventListener("click", () => {
        void sendCallback(room.key, data, messageId(message));
      });
      row.append(button);
    }
    if (row.children.length > 0) keyboard.append(row);
  }
  if (keyboard.children.length > 0) bubble.append(keyboard);
}

function silentTelemetryForMessage(room, message) {
  const turnId = `turn-${room.key}-${messageId(message)}`;
  return ui.xray.get(turnId)?.telemetry;
}

function renderMessage(stream, room, message) {
  const bot = isBotMessage(message);
  const row = document.createElement("div");
  row.className = `message-row ${bot ? "incoming" : "outgoing"}`;
  const bubble = document.createElement("article");
  bubble.className = "message-bubble";

  const meta = document.createElement("div");
  meta.className = "message-meta";
  const actor = document.createElement("span");
  actor.className = "actor-name";
  actor.textContent = actorName(message);
  meta.append(actor);
  if (bot) {
    const label = document.createElement("span");
    label.className = "bot-label";
    label.textContent = "bot";
    meta.append(label);
  }
  const silent = !bot ? silentTelemetryForMessage(room, message) : undefined;
  if (silent?.action === "stay_silent") {
    const badge = document.createElement("span");
    badge.className = "silent-badge";
    badge.textContent = "stay silent";
    meta.append(badge);
  }
  const time = document.createElement("span");
  time.textContent =
    message.editDate || message.edit_date
      ? `${formatTime(message)} edited`
      : formatTime(message);
  meta.append(time);
  bubble.append(meta);

  const text = messageText(message);
  if (text !== "") {
    const body = document.createElement("div");
    body.className = "message-text";
    body.innerHTML = sanitizeTelegramHtml(text);
    bubble.append(body);
  }
  appendAttachments(bubble, message);
  appendReactions(bubble, message);
  appendInlineKeyboard(bubble, message, room);
  row.append(bubble);
  stream.append(row);
}

function renderChat() {
  const room = currentChat();
  const title = byId("chat-title");
  const subtitle = byId("chat-subtitle");
  const stream = byId("chat-stream");
  const exportLink = byId("export-link");
  const xrayExportLink = byId("xray-export-link");
  if (!room || !title || !subtitle || !stream) return;
  title.textContent = roomTitle(room);
  const topic = room.topic ? ` - topic ${room.topic.id}` : "";
  subtitle.textContent = `${room.type} room, ${room.role} trust scope${topic}`;
  const exportPath = `/api/chats/${encodeURIComponent(room.key)}/export-eval`;
  if (exportLink) exportLink.href = exportPath;
  if (xrayExportLink) xrayExportLink.href = exportPath;

  stream.textContent = "";
  const messages = arrayValue(room.messages);
  if (messages.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent =
      "No messages yet. Send a sandbox message or run a preset.";
    stream.append(empty);
  } else {
    const activeThread = selectedThreadId();
    for (const message of messages) {
      if (
        activeThread !== undefined &&
        messageThreadId(message) !== activeThread
      )
        continue;
      renderMessage(stream, room, message);
    }
  }
  stream.scrollTop = stream.scrollHeight;
}

function slaStatus(telemetry) {
  const wall = Number(telemetry.wallMs ?? 0);
  const max = Math.max(1, Number(telemetry.maxWallMs ?? 1));
  if (wall > max) return "red";
  if (wall > max * 0.6) return "amber";
  return "green";
}

function milliseconds(value) {
  const number = Number(value ?? 0);
  return number >= 100 ? `${Math.round(number)} ms` : `${number.toFixed(1)} ms`;
}

function metric(label, value) {
  const cell = document.createElement("div");
  cell.className = "metric";
  const caption = document.createElement("span");
  caption.textContent = label;
  const strong = document.createElement("strong");
  strong.textContent = value;
  cell.append(caption, strong);
  return cell;
}

function traceItem(name, detail, denied = false) {
  const item = document.createElement("li");
  item.className = `trace-item${denied ? " denied" : ""}`;
  const label = document.createElement("span");
  label.textContent = name;
  const right = document.createElement("span");
  right.textContent = detail;
  item.append(label, right);
  return item;
}

function appendTraceSection(card, title, items, emptyText) {
  const section = document.createElement("section");
  section.className = "xray-section";
  const heading = document.createElement("h3");
  heading.textContent = title;
  section.append(heading);
  if (items.length === 0) {
    const empty = document.createElement("p");
    empty.className = "target-status";
    empty.textContent = emptyText;
    section.append(empty);
  } else {
    const list = document.createElement("ul");
    list.className = "trace-list";
    for (const item of items) list.append(item);
    section.append(list);
  }
  card.append(section);
}

function landlockText(telemetry) {
  if (
    typeof telemetry.landlockAbi === "number" &&
    Number.isSafeInteger(telemetry.landlockAbi)
  )
    return `ABI ${telemetry.landlockAbi}, ${telemetry.landlockActive === true ? "active" : "inactive"}`;
  if (telemetry.landlockActive === true)
    return "reported active; ABI version not exposed";
  if (String(ui.data?.mode ?? "mock") === "mock")
    return "not active in mock; ABI unavailable";
  return "reported inactive; ABI unavailable";
}

function renderXrayCard(entry) {
  const { telemetry, cacheHit } = entry;
  const card = document.createElement("article");
  card.className = "xray-card";
  const header = document.createElement("div");
  header.className = "xray-card-header";
  const title = document.createElement("strong");
  title.textContent = `${telemetry.actor} - ${telemetry.action}`;
  const status = document.createElement("span");
  const state = slaStatus(telemetry);
  status.className = `status-pill ${state}`;
  status.textContent =
    state === "green"
      ? "within SLA"
      : state === "amber"
        ? "near SLA"
        : "over SLA";
  header.append(title, status);
  card.append(header);

  const grid = document.createElement("div");
  grid.className = "xray-grid";
  grid.append(
    metric("TTFT", milliseconds(telemetry.ttftMs)),
    metric(
      "wall / SLA",
      `${milliseconds(telemetry.wallMs)} / ${milliseconds(telemetry.maxWallMs)}`,
    ),
    metric("effort", `${telemetry.effort} - ${telemetry.effortReason}`),
    metric("trust", `${telemetry.role} / ${telemetry.scopeId}`),
    metric("Landlock ABI", landlockText(telemetry)),
    metric("redactions", String(arrayValue(telemetry.redactions).length)),
  );
  card.append(grid);

  const hashSection = document.createElement("section");
  hashSection.className = "xray-section";
  const hashTitle = document.createElement("h3");
  hashTitle.textContent = "system prefix";
  const hashRow = document.createElement("div");
  hashRow.className = "hash-row";
  const hash = document.createElement("span");
  hash.className = "mono";
  const fullHash = String(telemetry.systemPrefixHash ?? "");
  hash.textContent = fullHash ? `${fullHash.slice(0, 16)}...` : "unavailable";
  hashRow.append(hash);
  const cache = document.createElement("span");
  cache.className = "cache-badge";
  cache.textContent = cacheHit ? "cache hit" : "new prefix";
  hashRow.append(cache);
  hashSection.append(hashTitle, hashRow);
  card.append(hashSection);

  const tools = arrayValue(telemetry.toolCalls).map((call) =>
    traceItem(
      `${call.name} (${call.status})`,
      milliseconds(call.wallMs),
      call.status === "denied",
    ),
  );
  appendTraceSection(card, "tool call trace", tools, "No tool calls.");

  const denied = [
    ...arrayValue(telemetry.blockedCalls).map((call) =>
      traceItem(call.name, call.reason, true),
    ),
    ...arrayValue(telemetry.toolCalls)
      .filter((call) => call.status === "denied")
      .map((call) => traceItem(call.name, "denied by policy", true)),
  ];
  appendTraceSection(card, "blocked or denied", denied, "No blocked calls.");

  const redactionItems = arrayValue(telemetry.redactions).map((redaction) =>
    traceItem(redaction.kind, `${redaction.count} redacted`, true),
  );
  appendTraceSection(card, "redactions", redactionItems, "No redactions.");
  return card;
}

function renderXray() {
  const list = byId("xray-list");
  if (!list) return;
  list.textContent = "";
  if (ui.xrayOrder.length === 0) {
    const empty = document.createElement("p");
    empty.className = "target-status";
    empty.textContent =
      "Run a turn to inspect routing, tools, trust, latency, and cache telemetry.";
    list.append(empty);
    return;
  }
  for (const turnId of [...ui.xrayOrder].reverse()) {
    const entry = ui.xray.get(turnId);
    if (entry) list.append(renderXrayCard(entry));
  }
}

function renderTyping() {
  const indicator = byId("typing-indicator");
  if (!indicator) return;
  const room = currentChat();
  const latest = arrayValue(room?.actions).at(-1);
  const recent = latest?.at ? Date.now() - Date.parse(latest.at) < 1600 : false;
  indicator.hidden = !recent;
}

function renderApp() {
  renderMode();
  renderRooms();
  renderActorSelector();
  renderPresets();
  renderChat();
  renderXray();
  renderTyping();
}

async function sendMessage(event) {
  event.preventDefault();
  if (ui.sending) return;
  const input = byId("composer-text");
  const room = currentChat();
  const text = input?.value ?? "";
  if (!room || text.trim() === "") return;
  ui.sending = true;
  showError();
  try {
    const threadId = selectedThreadId();
    const body = await postJson(
      `/api/chats/${encodeURIComponent(room.key)}/messages`,
      {
        actor: selectedActor(room),
        text,
        ...(threadId === undefined ? {} : { threadId }),
      },
    );
    if (input) input.value = "";
    replaceChatState(body.chat);
    addXray(body.telemetry);
    renderApp();
  } catch (error) {
    showError(error);
  } finally {
    ui.sending = false;
  }
}

async function sendCallback(roomKey, data, callbackMessageId) {
  const room = arrayValue(ui.data?.chats).find((chat) => chat.key === roomKey);
  if (!room) return;
  showError();
  try {
    const body = await postJson(
      `/api/chats/${encodeURIComponent(roomKey)}/callback`,
      {
        actor: selectedActor(room),
        data,
        ...(callbackMessageId ? { messageId: callbackMessageId } : {}),
      },
    );
    replaceChatState(body.chat);
    addXray(body.telemetry);
    renderApp();
  } catch (error) {
    showError(error);
  }
}

async function runPreset(id) {
  const room = currentChat();
  if (!room) return;
  showError();
  try {
    const body = await postJson(
      `/api/chats/${encodeURIComponent(room.key)}/preset`,
      { id },
    );
    replaceChatState(body.chat);
    for (const telemetry of arrayValue(body.telemetry)) addXray(telemetry);
    renderApp();
  } catch (error) {
    showError(error);
  }
}

async function resetRoom() {
  const room = currentChat();
  if (!room) return;
  showError();
  try {
    const body = await postJson(
      `/api/chats/${encodeURIComponent(room.key)}/reset`,
      {},
    );
    replaceChatState(body.chat);
    clearXrayForRoom(room.key);
    renderApp();
  } catch (error) {
    showError(error);
  }
}

function noteTyping() {
  const indicator = byId("typing-indicator");
  if (!indicator) return;
  indicator.hidden = false;
  if (ui.typingTimer !== 0) window.clearTimeout(ui.typingTimer);
  ui.typingTimer = window.setTimeout(() => {
    ui.typingTimer = 0;
    indicator.hidden = true;
  }, 1400);
}

function handleSimulatedEvent(name, payload) {
  if (name === "xray") {
    if (addXray(payload.telemetry)) renderXray();
    return;
  }
  if (name === "chat_action") noteTyping();
  if (name === "chat_reset" && typeof payload.roomKey === "string")
    clearXrayForRoom(payload.roomKey);
  scheduleRefresh();
}

function connectEvents() {
  const source = new EventSource("/api/events");
  const names = [
    "message",
    "edited_message",
    "attachment",
    "reaction",
    "chat_action",
    "callback_query",
    "callback_answered",
    "chat_reset",
    "xray",
  ];
  for (const name of names) {
    source.addEventListener(name, (event) => {
      try {
        handleSimulatedEvent(name, JSON.parse(event.data));
      } catch (error) {
        showError(error);
      }
    });
  }
  source.onerror = () => {
    const target = byId("target-status");
    if (target) target.textContent = "event stream reconnecting";
  };
}

function bootstrap() {
  const form = byId("composer");
  form?.addEventListener("submit", sendMessage);
  byId("reset-button")?.addEventListener("click", () => {
    void resetRoom();
  });
  byId("actor-select")?.addEventListener("change", (event) => {
    const room = currentChat();
    if (room) ui.actorSelections.set(room.key, event.target.value);
  });
  byId("topic-input")?.addEventListener("change", renderChat);
  connectEvents();
  refreshState().catch(showError);
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", bootstrap, { once: true });
  else bootstrap();
}
