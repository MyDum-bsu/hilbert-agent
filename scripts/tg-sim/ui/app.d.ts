export function escapeHtml(value: unknown): string;
export function sanitizeTelegramHtml(input: unknown): string;
export const renderTelegramHtml: typeof sanitizeTelegramHtml;
