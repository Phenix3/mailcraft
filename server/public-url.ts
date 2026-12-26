/**
 * Public address of MailCraft, used for every link placed in an email
 * (tracking, buttons, unsubscribe). Recipients must be able to reach it, so
 * background sends cannot rely on the local address of the server.
 */
export function configuredPublicUrl(): string | null {
  const raw = process.env.PUBLIC_URL?.trim();
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(
      `PUBLIC_URL est invalide : « ${raw} ». Exemple attendu : https://mail.exemple.com`
    );
  }
  if (!["http:", "https:"].includes(parsed.protocol))
    throw new Error("PUBLIC_URL doit commencer par http:// ou https://.");
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
}

/**
 * Base URL for sends triggered without an HTTP request. In production there is
 * no safe default: `null` means background sends must stay disabled.
 */
export function backgroundBaseUrl(port: number): string | null {
  const configured = configuredPublicUrl();
  if (configured) return configured;
  return process.env.NODE_ENV === "production"
    ? null
    : `http://localhost:${port}`;
}

/** Whether campaigns and automations can be sent in the background. */
export function canSendInBackground(): boolean {
  return Boolean(configuredPublicUrl()) || process.env.NODE_ENV !== "production";
}
