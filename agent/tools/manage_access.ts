import { defineTool } from "eve/tools";
import { z } from "zod";
import { redact, secretEntriesFromEnv } from "../../packages/secret-redaction/index.ts";
import { readGuestUsageToday } from "../lib/guest-rate-limit.ts";
import {
  allowedGroupChatIds,
  allowedGuestUserIds,
  DEFAULT_GUEST_DAILY_LIMIT,
  envGroupChatIds,
  envGuestUserIds,
  GROUP_CHAT_ID_RE,
  GUEST_USER_ID_RE,
  isVerifiedOwnerDmAuth,
  MAX_GUEST_DAILY_LIMIT,
  mutateAccessRegistry,
  parseGuestDailyLimit,
  readAccessRegistry,
  resolveOwnerUserId,
  withGroupAccess,
  withGuestAccess,
} from "../lib/hilbert-scope.ts";
import { hasInboundAttackSignal, sanitizeInbound, scanOutbound } from "../lib/security-gate.ts";

const inputSchema = z.strictObject({
  action: z.enum(["list", "grant_guest", "revoke_guest", "set_guest_limit", "grant_group", "revoke_group"]),
  userId: z.string().regex(GUEST_USER_ID_RE).optional(),
  chatId: z.string().regex(GROUP_CHAT_ID_RE).optional(),
  label: z.string().optional(),
  title: z.string().optional(),
  dailyLimit: z.int().min(1).max(MAX_GUEST_DAILY_LIMIT).nullable().optional()
    .describe("Messages per day. For set_guest_limit, null clears an override."),
  applyDefault: z.boolean().optional().describe("Set the registry default instead of a specific guest's limit."),
});

type Input = z.infer<typeof inputSchema>;

function cleanName(value: string | undefined, max: number): string | undefined {
  if (!value) return;
  // Check before truncation too: a long credential must not leave its prefix in the registry.
  const secrets = secretEntriesFromEnv(process.env, Object.keys(process.env)).map((entry) => entry.value);
  if (redact(value, secrets) !== value) return;
  const gated = sanitizeInbound(value, max);
  if (gated.blocked || hasInboundAttackSignal(gated)) return;
  const text = gated.text.replace(/[\p{Cc}\p{Cf}<>`]/gu, " ").replace(/\s+/gu, " ").trim();
  return text && redact(text, secrets) === text && scanOutbound(text).clean ? text : undefined;
}

function listAccess(env: NodeJS.ProcessEnv) {
  const reg = readAccessRegistry(env);
  const ownerUserId = resolveOwnerUserId(env)!;
  const defaultGuestDailyLimit = reg.defaultGuestDailyLimit ??
    parseGuestDailyLimit(env.HILBERT_GUEST_DAILY_LIMIT) ?? DEFAULT_GUEST_DAILY_LIMIT;
  const guests = [...allowedGuestUserIds(env, reg)].sort().map((userId) => {
    const entry = reg.guests[userId];
    const usage = readGuestUsageToday(userId, env);
    return {
      userId, label: cleanName(entry?.label, 80) ?? null, addedAt: entry?.addedAt ?? null,
      dailyLimit: usage.limit, ...usage,
    };
  });
  const groups = [...allowedGroupChatIds(env, reg)].sort().map((chatId) => ({
    chatId, title: cleanName(reg.groups[chatId]?.title, 100) ?? null,
    addedAt: reg.groups[chatId]?.addedAt ?? null,
  }));
  return {
    ok: true, ownerUserId, defaultGuestDailyLimit, guests, groups,
    revokedGuests: reg.revokedGuests ?? {}, revokedGroups: reg.revokedGroups ?? {},
    limitsStoreCorrupt: guests.length ? guests.some((g) => g.corrupt) : readGuestUsageToday(ownerUserId, env).corrupt,
  };
}

const invalid = (error: string) => ({ ok: false, error });
class GuestNotRegistered extends Error {}

async function changeAccess(input: Input, env: NodeJS.ProcessEnv) {
  const { action, userId, chatId, dailyLimit, applyDefault } = input;
  if (action === "list") return listAccess(env);
  if (applyDefault && action !== "set_guest_limit") return invalid("Unexpected applyDefault.");
  if (action === "grant_group" || action === "revoke_group") {
    if (!chatId || userId !== undefined) return invalid("Provide a negative group chatId.");
    if (action === "revoke_group") {
      await mutateAccessRegistry((reg) => withGroupAccess(reg, chatId, null), env);
      return { ok: true, action, chatId, revokedImmediately: true, stillInEnv: envGroupChatIds(env).has(chatId) };
    }
    const title = cleanName(input.title, 100);
    const next = await mutateAccessRegistry((reg) => withGroupAccess(reg, chatId, title ? { title } : {}), env);
    return { ok: true, action, chatId, title: cleanName(next.groups[chatId].title, 100) ?? null, immediate: true };
  }
  if (chatId !== undefined) return invalid("Unexpected chatId.");
  if (action === "set_guest_limit" && applyDefault) {
    if (userId !== undefined || dailyLimit === undefined) return invalid("Provide only the default dailyLimit or null.");
    await mutateAccessRegistry((reg) => {
      const next = { ...reg };
      if (dailyLimit === null) delete next.defaultGuestDailyLimit;
      else next.defaultGuestDailyLimit = dailyLimit;
      return next;
    }, env);
    return { ok: true, action, applyDefault: true, dailyLimit, immediate: true };
  }
  if (!userId || userId === resolveOwnerUserId(env)) return invalid("Provide a non-owner guest userId.");
  if (action === "revoke_guest") {
    await mutateAccessRegistry((reg) => withGuestAccess(reg, userId, null), env);
    return { ok: true, action, userId, revokedImmediately: true, stillInEnv: envGuestUserIds(env).has(userId) };
  }
  if (action === "set_guest_limit") {
    if (dailyLimit === undefined) return invalid("Provide dailyLimit or null.");
    await mutateAccessRegistry((reg) => {
      const current = reg.guests[userId];
      if (!current || reg.revokedGuests?.[userId]) throw new GuestNotRegistered();
      const next = { ...current };
      if (dailyLimit === null) delete next.dailyLimit;
      else next.dailyLimit = dailyLimit;
      return { ...reg, guests: { ...reg.guests, [userId]: next } };
    }, env);
    return { ok: true, action, userId, dailyLimit, immediate: true };
  }
  if (dailyLimit === null) return invalid("Use set_guest_limit to clear a limit.");
  const label = cleanName(input.label, 80);
  const next = await mutateAccessRegistry((reg) => withGuestAccess(reg, userId, {
    ...(label ? { label } : {}), ...(dailyLimit !== undefined ? { dailyLimit } : {}),
  }), env);
  const entry = next.guests[userId];
  return {
    ok: true, action, userId, label: cleanName(entry.label, 80) ?? null,
    dailyLimit: entry.dailyLimit ?? null, immediate: true,
  };
}

export default defineTool({
  description: "List or change guest DM and group access immediately. Use set_guest_limit with a registered userId or applyDefault: true. Verified Telegram owner DM only.",
  inputSchema,
  execute: async (input, ctx) => {
    if (!isVerifiedOwnerDmAuth(ctx.session.auth))
      return invalid("Access management is strictly restricted to verified owner private DM.");
    const parsed = inputSchema.safeParse(input);
    if (!parsed.success) return invalid("Invalid access action, identifier or daily limit.");
    try {
      return await changeAccess(parsed.data, process.env);
    } catch (error) {
      if (error instanceof GuestNotRegistered) return invalid("Guest is not registered. Use grant_guest first.");
      return invalid("Access registry unavailable. Check its integrity and try again.");
    }
  },
});
