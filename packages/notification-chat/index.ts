// Один дом для authored-дерева и операционных скриптов: обе половины установки обязаны
// выбрать один и тот же чат.
// Адресаты сообщений Ивы без хода пользователя.
//   notificationChat — Report и предложения обновлений: TELEGRAM_DIGEST_CHAT_ID, иначе владелец.
//   ownerChat — личный чат владельца (первый id Allowlist): Watch, Brief, Signal, провал задания с кнопкой
//   «Починить». Туда идёт почта и переписка, а тап кнопки принимается только в личном чате.
export function notificationChat(
  env: Record<string, string | undefined> = process.env,
): string {
  if (env.HILBERT_ENABLED === "1" || env.IVA_LANDLOCK_SANDBOX === "1")
    return ownerChat(env);
  const digest = String(env.TELEGRAM_DIGEST_CHAT_ID ?? "").trim();
  return digest || ownerChat(env);
}

export function ownerChat(
  env: Record<string, string | undefined> = process.env,
): string {
  if (env.HILBERT_ENABLED === "1" || env.IVA_LANDLOCK_SANDBOX === "1") {
    const ids = (env.TELEGRAM_ALLOWED_USER_IDS ?? "")
      .split(/[,\s]+/u)
      .filter(Boolean);
    const pin = env.OWNER_USER_ID?.trim();
    const id = pin || ids[0] || "";
    return /^[1-9]\d*$/u.test(id) && (!ids.length || ids.includes(id))
      ? id
      : "";
  }
  return (
    String(env.TELEGRAM_ALLOWED_USER_IDS ?? "")
      .split(/[,\s]+/)
      .map((id) => id.trim())
      .find(Boolean) ?? ""
  );
}
