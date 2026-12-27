import crypto from "crypto";
import nodemailer from "nodemailer";
import { and, eq, inArray, isNull, lte, or } from "drizzle-orm";
import { automationDeliveries, automationRules, campaignDeliveries, campaigns, segments, subscribers } from "../drizzle/schema";
import { getDb } from "./db";
import { createSmtpTransport, reserveSmtpSend, resolveSmtpTransportForUser } from "./smtp-profiles";

export type EmailBlock = {
  id: string;
  type: "heading" | "text" | "image" | "button" | "divider";
  content?: string;
  url?: string;
  alt?: string;
  align?: "left" | "center" | "right";
};

type SegmentCriteria = {
  tags?: string[];
  status?: "active" | "unsubscribed";
  registeredAfter?: number;
};

type Database = NonNullable<Awaited<ReturnType<typeof getDb>>>;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const escapeHtml = (value: string) => value.replace(/[&<>'"]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char] ?? char);

/** A send without any sign of life for this long is considered interrupted. */
export const INTERRUPTED_SEND_AFTER_MS = 15 * 60_000;
const SEND_HEARTBEAT_MS = 30_000;

/** Wait after each refusal of an automation email; the address is given up after the last one. */
const REFUSAL_RETRY_DELAYS_MS = [30 * 60_000, 4 * 60 * 60_000, 24 * 60 * 60_000];
export const MAX_AUTOMATION_REFUSALS = REFUSAL_RETRY_DELAYS_MS.length + 1;

/**
 * True when the server answered and turned down this recipient or message.
 * An unreachable server, a bad password or a refused sender say nothing about
 * the address: giving up on it would lose every new subscriber of an outage.
 */
function isRecipientRefusal(error: unknown) {
  const { code, command, responseCode } = (error ?? {}) as { code?: string; command?: string; responseCode?: number };
  return Boolean(responseCode) && responseCode !== 421 && command !== "MAIL FROM" && (code === "EENVELOPE" || code === "EMESSAGE");
}

/** `resumeAt` is set when the hourly limit stopped the send before its end. */
export type SendResult = { sent: number; failed: number; skipped?: string; resumeAt?: number };

export function defaultEmailBlocks(): EmailBlock[] {
  return [
    { id: "intro", type: "heading", content: "Votre prochaine actualité commence ici", align: "left" },
    { id: "body", type: "text", content: "Écrivez un message utile, clair et centré sur votre audience.", align: "left" },
    { id: "cta", type: "button", content: "Découvrir", url: "https://example.com", align: "left" },
  ];
}

export function safeBlocks(raw: string): EmailBlock[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return defaultEmailBlocks();
    return parsed.filter((item): item is EmailBlock => item && typeof item.id === "string" && ["heading", "text", "image", "button", "divider"].includes(item.type));
  } catch {
    return defaultEmailBlocks();
  }
}

/** Hidden text shown by inboxes next to the subject; padded so the body does not leak into it. */
function renderPreheader(previewText?: string | null) {
  const text = previewText?.trim();
  if (!text) return "";
  return `<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;opacity:0">${escapeHtml(text)}${"&#847;&zwnj;&nbsp;".repeat(60)}</div>`;
}

export function renderEmailHtml(blocks: EmailBlock[], tracking: { campaignId: number; subscriberId: number; baseUrl: string }, previewText?: string | null) {
  const content = blocks.map(block => {
    const align = block.align ?? "left";
    if (block.type === "heading") return `<h1 style="margin:0 0 18px;color:#232121;font:700 28px/1.2 Arial,sans-serif;text-align:${align}">${escapeHtml(block.content ?? "")}</h1>`;
    if (block.type === "text") return `<p style="margin:0 0 20px;color:#4c4846;font:400 16px/1.6 Arial,sans-serif;text-align:${align}">${escapeHtml(block.content ?? "").replace(/\n/g, "<br />")}</p>`;
    if (block.type === "divider") return `<hr style="border:0;border-top:1px solid #eee8e6;margin:28px 0" />`;
    if (block.type === "image") {
      const url = emailImageUrl(block.url, tracking.baseUrl) ?? "";
      return url ? `<div style="margin:0 0 22px;text-align:${align}"><img src="${escapeHtml(url)}" alt="${escapeHtml(block.alt ?? "Image de campagne")}" style="max-width:100%;border-radius:12px;display:inline-block" /></div>` : "";
    }
    if (block.type === "button") {
      const destination = safeHttpUrl(block.url) ?? "https://example.com";
      const tracked = `${tracking.baseUrl}/t/click/${tracking.campaignId}/${tracking.subscriberId}?url=${encodeURIComponent(destination)}`;
      return `<div style="margin:4px 0 24px;text-align:${align}"><a href="${escapeHtml(tracked)}" style="display:inline-block;background:#ed7664;color:#fff;text-decoration:none;padding:13px 20px;border-radius:8px;font:600 15px Arial,sans-serif">${escapeHtml(block.content ?? "En savoir plus")}</a></div>`;
    }
    return "";
  }).join("");
  const unsubscribe = createUnsubscribeUrl(tracking.campaignId, tracking.subscriberId, tracking.baseUrl);
  const pixel = `${tracking.baseUrl}/t/open/${tracking.campaignId}/${tracking.subscriberId}.gif`;
  return `<!doctype html><html><body style="margin:0;background:#f7f5f4;padding:32px 12px">${renderPreheader(previewText)}<main style="max-width:620px;margin:0 auto;background:#fff;padding:42px;border-radius:18px">${content}<p style="margin:32px 0 0;color:#88817e;font:12px/1.5 Arial,sans-serif">Vous recevez cet email car vous êtes inscrit(e) à notre liste. <a href="${escapeHtml(unsubscribe)}" style="color:#b95a4c">Se désabonner</a></p></main><img src="${escapeHtml(pixel)}" width="1" height="1" alt="" /></body></html>`;
}

export function renderTestEmailHtml(blocks: EmailBlock[], previewText?: string | null, baseUrl = "") {
  const content = blocks.map(block => {
    const align = block.align ?? "left";
    if (block.type === "heading") return `<h1 style="margin:0 0 18px;color:#232121;font:700 28px/1.2 Arial,sans-serif;text-align:${align}">${escapeHtml(block.content ?? "")}</h1>`;
    if (block.type === "text") return `<p style="margin:0 0 20px;color:#4c4846;font:400 16px/1.6 Arial,sans-serif;text-align:${align}">${escapeHtml(block.content ?? "").replace(/\n/g, "<br />")}</p>`;
    if (block.type === "divider") return `<hr style="border:0;border-top:1px solid #eee8e6;margin:28px 0" />`;
    if (block.type === "image") { const url = emailImageUrl(block.url, baseUrl) ?? ""; return url ? `<div style="margin:0 0 22px;text-align:${align}"><img src="${escapeHtml(url)}" alt="${escapeHtml(block.alt ?? "Image de campagne")}" style="max-width:100%;border-radius:12px;display:inline-block" /></div>` : ""; }
    if (block.type === "button") { const destination = safeHttpUrl(block.url) ?? "https://example.com"; return `<div style="margin:4px 0 24px;text-align:${align}"><a href="${escapeHtml(destination)}" style="display:inline-block;background:#ed7664;color:#fff;text-decoration:none;padding:13px 20px;border-radius:8px;font:600 15px Arial,sans-serif">${escapeHtml(block.content ?? "En savoir plus")}</a></div>`; }
    return "";
  }).join("");
  return `<!doctype html><html><body style="margin:0;background:#f7f5f4;padding:32px 12px">${renderPreheader(previewText)}<main style="max-width:620px;margin:0 auto;background:#fff;padding:42px;border-radius:18px">${content}<p style="margin:32px 0 0;color:#88817e;font:12px/1.5 Arial,sans-serif">Ceci est un email de test MailCraft. Aucun suivi, aucune métrique et aucun désabonnement ne sont associés à cet envoi.</p></main></body></html>`;
}

/** Media library images are stored as `/uploads/…`: an inbox needs the full address. */
function emailImageUrl(url: string | undefined, baseUrl: string) {
  const value = url?.trim();
  return safeHttpUrl(value?.startsWith("/uploads/") ? `${baseUrl}${value}` : value);
}

function safeHttpUrl(url?: string) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return ["http:", "https:"].includes(parsed.protocol) ? parsed.toString() : null;
  } catch { return null; }
}

export function createUnsubscribeToken(campaignId: number, subscriberId: number) {
  return crypto.createHmac("sha256", process.env.JWT_SECRET ?? "mailcraft-local-secret").update(`${campaignId}:${subscriberId}`).digest("hex");
}

export function createUnsubscribeUrl(campaignId: number, subscriberId: number, baseUrl: string) {
  return `${baseUrl}/unsubscribe?c=${campaignId}&s=${subscriberId}&t=${createUnsubscribeToken(campaignId, subscriberId)}`;
}

export function isValidUnsubscribeToken(campaignId: number, subscriberId: number, token: string) {
  const expected = createUnsubscribeToken(campaignId, subscriberId);
  return token.length === expected.length && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected));
}

export function buildCronExpression(scheduledFor: number) {
  const date = new Date(scheduledFor);
  return `0 ${date.getUTCMinutes()} ${date.getUTCHours()} ${date.getUTCDate()} ${date.getUTCMonth() + 1} *`;
}

function smtpConfig() {
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT ?? 587);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from = process.env.SMTP_FROM;
  if (!host || !user || !pass || !from || !Number.isInteger(port)) throw new Error("La configuration SMTP est incomplète. Renseignez SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS et SMTP_FROM.");
  return { host, port, user, pass, from };
}

export function getSmtpConfigurationStatus() {
  const required = ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS", "SMTP_FROM"] as const;
  const missing = required.filter(key => !process.env[key]);
  return { configured: missing.length === 0, missing };
}

export async function verifySmtpTransport() {
  const config = smtpConfig();
  const transporter = nodemailer.createTransport({ host: config.host, port: config.port, secure: config.port === 465, auth: { user: config.user, pass: config.pass } });
  await transporter.verify();
  return { verified: true };
}

export async function sendTestEmail(input: { userId: number; smtpProfileId?: number | null; recipientEmail: string; subject: string; previewText?: string; blocks: EmailBlock[]; baseUrl: string }) {
  if (!EMAIL_RE.test(input.recipientEmail)) throw new Error("L’adresse de test est invalide.");
  const config = await resolveSmtpTransportForUser(input.userId, input.smtpProfileId);
  const transporter = createSmtpTransport(config);
  const html = renderTestEmailHtml(input.blocks, input.previewText, input.baseUrl);
  const availableAt = await reserveSmtpSend(config.id);
  if (availableAt !== null) throw new Error(`Le plafond d’envoi de ce profil est atteint. Réessayez dans ${Math.max(1, Math.ceil((availableAt - Date.now()) / 60_000))} min.`);
  await transporter.sendMail({ from: fromAddress(config.fromEmail, config.fromName), replyTo: config.replyTo || undefined, to: input.recipientEmail.trim().toLowerCase(), subject: `[Test] ${input.subject || "Votre email MailCraft"}`, html, text: `Email de test MailCraft — ${input.previewText || "Pré-en-tête non renseigné"}`, headers: { "X-MailCraft-Email-Type": "test" } });
  return { sent: true, smtpProfileId: config.id };
}

function fromAddress(from: string, fromName?: string | null) {
  if (!fromName?.trim()) return from;
  const email = /<([^>]+)>/.exec(from)?.[1] ?? from;
  return `"${fromName.replace(/["\\]/g, "")}" <${email}>`;
}

export function parseSubscribersCsv(csv: string) {
  const lines = csv.replace(/^\uFEFF/, "").split(/\r?\n/).filter(line => line.trim());
  if (lines.length < 2) return [];
  const headers = splitCsvLine(lines[0]).map(value => value.toLowerCase().trim());
  const emailIndex = headers.indexOf("email");
  if (emailIndex === -1) throw new Error("Le fichier CSV doit contenir une colonne email.");
  return lines.slice(1).map(splitCsvLine).map(values => ({
    email: (values[emailIndex] ?? "").trim().toLowerCase(),
    firstName: (values[headers.indexOf("first_name")] ?? values[headers.indexOf("firstname")] ?? "").trim(),
    lastName: (values[headers.indexOf("last_name")] ?? values[headers.indexOf("lastname")] ?? "").trim(),
    tags: (values[headers.indexOf("tags")] ?? "").split(/[|,;]/).map(tag => tag.trim()).filter(Boolean),
  })).filter(row => EMAIL_RE.test(row.email));
}

function splitCsvLine(line: string) {
  const result: string[] = [];
  let value = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (char === '"' && line[i + 1] === '"') { value += '"'; i += 1; }
    else if (char === '"') quoted = !quoted;
    else if (char === "," && !quoted) { result.push(value); value = ""; }
    else value += char;
  }
  result.push(value);
  return result;
}

/**
 * Atomically take ownership of a campaign. Only one caller can win, and a
 * campaign already in "sending" can be taken over only once it is interrupted,
 * or once the hourly limit that paused it leaves room again.
 * With `onlyIfDue`, a campaign unscheduled or postponed meanwhile is left alone.
 */
async function claimCampaign(db: Database, campaignId: number, onlyIfDue: boolean) {
  const timestamp = Date.now();
  const [result] = await db.update(campaigns).set({ status: "sending", resumeAt: null, updatedAt: timestamp }).where(and(
    eq(campaigns.id, campaignId),
    or(
      onlyIfDue
        ? and(eq(campaigns.status, "scheduled"), lte(campaigns.scheduledFor, timestamp))
        : inArray(campaigns.status, ["draft", "scheduled"]),
      and(eq(campaigns.status, "sending"), isNull(campaigns.resumeAt), lte(campaigns.updatedAt, timestamp - INTERRUPTED_SEND_AFTER_MS)),
      and(eq(campaigns.status, "sending"), lte(campaigns.resumeAt, timestamp)),
    ),
  ));
  return result.affectedRows === 1;
}

export async function sendCampaignEmails(campaignId: number, baseUrl: string, options: { onlyIfDue?: boolean } = {}): Promise<SendResult> {
  const db = await getDb();
  if (!db) throw new Error("La base de données est indisponible.");
  const campaign = (await db.select().from(campaigns).where(eq(campaigns.id, campaignId)).limit(1))[0];
  if (!campaign) throw new Error("Campagne introuvable.");
  if (campaign.status === "sent") return { skipped: "already_sent", sent: campaign.sentCount, failed: 0 };
  if (options.onlyIfDue && campaign.status === "draft") return { skipped: "unscheduled", sent: 0, failed: 0 };
  // Everything that can refuse the send runs before the campaign is claimed.
  const config = await resolveSmtpTransportForUser(campaign.userId, campaign.smtpProfileId);
  const criteria = await loadSegmentCriteria(db, campaign.userId, campaign.targetSegmentId);
  if (!(await claimCampaign(db, campaignId, options.onlyIfDue ?? false))) return { skipped: options.onlyIfDue ? "not_due_or_already_sending" : "already_sending", sent: campaign.sentCount, failed: 0 };
  const candidates = await db.select().from(subscribers).where(and(eq(subscribers.userId, campaign.userId), eq(subscribers.status, "active")));
  // Non-empty only when resuming an interrupted or paused send.
  const priorDeliveries = await db.select().from(campaignDeliveries).where(eq(campaignDeliveries.campaignId, campaignId));
  const deliveredSubscriberIds = new Set(priorDeliveries.filter(delivery => delivery.status === "sent").map(delivery => delivery.subscriberId));
  // After a pause, refused addresses are not retried: they would use up the limit at every resume.
  const handledSubscriberIds = campaign.resumeAt ? new Set(priorDeliveries.map(delivery => delivery.subscriberId)) : deliveredSubscriberIds;
  const recipients = candidates.filter(subscriber => !handledSubscriberIds.has(subscriber.id) && matchesSegment(subscriber, criteria));
  const transporter = createSmtpTransport(config);
  let sent = 0;
  let failed = 0;
  let lastHeartbeat = Date.now();
  const blocks = safeBlocks(campaign.contentBlocks);
  for (const recipient of recipients) {
    const now = Date.now();
    if (now - lastHeartbeat >= SEND_HEARTBEAT_MS) {
      await db.update(campaigns).set({ updatedAt: now }).where(eq(campaigns.id, campaignId));
      lastHeartbeat = now;
    }
    const resumeAt = await reserveSmtpSend(config.id);
    if (resumeAt !== null) {
      await db.update(campaigns).set({ resumeAt, sentCount: deliveredSubscriberIds.size + sent, updatedAt: now }).where(eq(campaigns.id, campaignId));
      return { sent, failed, resumeAt };
    }
    let errorMessage: string | null = null;
    try {
      const html = renderEmailHtml(blocks, { campaignId, subscriberId: recipient.id, baseUrl }, campaign.previewText);
      await transporter.sendMail({ from: fromAddress(config.fromEmail, config.fromName), replyTo: config.replyTo || undefined, to: recipient.email, subject: campaign.subject, html, text: "Consultez cet email dans un client compatible HTML.", headers: { "List-Unsubscribe": `<${createUnsubscribeUrl(campaignId, recipient.id, baseUrl)}>` } });
    } catch (error) {
      errorMessage = String(error).slice(0, 1000);
    }
    // Outside the try: a database error must not record a delivered email as failed.
    const outcome = errorMessage === null ? { status: "sent" as const, sentAt: now, errorMessage } : { status: "failed" as const, errorMessage };
    await db.insert(campaignDeliveries).values({ campaignId, subscriberId: recipient.id, recipientEmail: recipient.email, ...outcome }).onDuplicateKeyUpdate({ set: outcome });
    if (errorMessage === null) sent += 1; else failed += 1;
  }
  const now = Date.now();
  await db.update(campaigns).set({ status: "sent", sentAt: now, sentCount: deliveredSubscriberIds.size + sent, updatedAt: now }).where(eq(campaigns.id, campaignId));
  return { sent, failed };
}

/**
 * No segment means the whole audience. A segment that is missing or unreadable
 * must stop the send: falling back to "everyone" would email the wrong people.
 */
async function loadSegmentCriteria(db: Database, userId: number, segmentId: number | null): Promise<SegmentCriteria> {
  if (!segmentId) return {};
  const segment = (await db.select().from(segments).where(and(eq(segments.id, segmentId), eq(segments.userId, userId))).limit(1))[0];
  if (!segment) throw new Error("Le segment ciblé n’existe plus. Choisissez une autre audience avant l’envoi.");
  let criteria: unknown;
  try { criteria = JSON.parse(segment.criteria); } catch { criteria = null; }
  if (!criteria || typeof criteria !== "object" || Array.isArray(criteria)) throw new Error("Les critères du segment ciblé sont illisibles. Recréez ce segment avant l’envoi.");
  return criteria as SegmentCriteria;
}

function matchesSegment(subscriber: typeof subscribers.$inferSelect, criteria: SegmentCriteria) {
  let tags: string[] = [];
  try { tags = JSON.parse(subscriber.tags) as string[]; } catch { tags = []; }
  const tagMatch = !criteria.tags?.length || criteria.tags.every(tag => tags.includes(tag));
  return subscriber.status === "active" && tagMatch && (!criteria.status || criteria.status === subscriber.status) && (!criteria.registeredAfter || subscriber.createdAt >= criteria.registeredAfter);
}

export function isAutomationRecipientEligible(input: {
  subscriberCreatedAt: number;
  subscriberStatus: "active" | "unsubscribed" | "bounced";
  activatedAt: number | null;
  delayMinutes: number;
  alreadyDelivered: boolean;
  now: number;
}) {
  const activationCutoff = input.activatedAt ?? input.now;
  const availableBefore = input.now - input.delayMinutes * 60_000;
  return input.subscriberStatus === "active" && !input.alreadyDelivered && input.subscriberCreatedAt >= activationCutoff && input.subscriberCreatedAt <= availableBefore;
}

export async function sendAutomationEmails(automationRuleId: number, baseUrl: string): Promise<SendResult> {
  const db = await getDb();
  if (!db) throw new Error("La base de données est indisponible.");
  const rule = (await db.select().from(automationRules).where(eq(automationRules.id, automationRuleId)).limit(1))[0];
  if (!rule) throw new Error("Auto-répondeur introuvable.");
  if (rule.status !== "active") return { skipped: "paused", sent: 0, failed: 0 };
  const config = await resolveSmtpTransportForUser(rule.userId, rule.smtpProfileId);
  const audience = await db.select().from(subscribers).where(and(eq(subscribers.userId, rule.userId), eq(subscribers.status, "active")));
  const priorDeliveries = await db.select().from(automationDeliveries).where(eq(automationDeliveries.automationRuleId, rule.id));
  const priorBySubscriberId = new Map(priorDeliveries.map(delivery => [delivery.subscriberId, delivery]));
  const criteria = await loadSegmentCriteria(db, rule.userId, rule.targetSegmentId);
  const currentTime = Date.now();
  const isWaitingOrGivenUp = (subscriberId: number) => {
    const prior = priorBySubscriberId.get(subscriberId);
    return prior?.status === "failed" && (prior.refusalCount >= MAX_AUTOMATION_REFUSALS || (prior.nextAttemptAt ?? 0) > currentTime);
  };
  const recipients = audience.filter(subscriber => isAutomationRecipientEligible({ subscriberCreatedAt: subscriber.createdAt, subscriberStatus: subscriber.status, activatedAt: rule.activatedAt, delayMinutes: rule.delayMinutes, alreadyDelivered: priorBySubscriberId.get(subscriber.id)?.status === "sent", now: currentTime }) && !isWaitingOrGivenUp(subscriber.id) && matchesSegment(subscriber, criteria));
  // Failed addresses are retried last, so that they cannot use up the hourly limit.
  recipients.sort((a, b) => Number(priorBySubscriberId.has(a.id)) - Number(priorBySubscriberId.has(b.id)));
  const transporter = createSmtpTransport(config);
  const blocks = safeBlocks(rule.contentBlocks);
  let sent = 0;
  let failed = 0;
  for (const recipient of recipients) {
    const timestamp = Date.now();
    // Nothing is recorded for the remaining recipients: the next run picks them up.
    const resumeAt = await reserveSmtpSend(config.id);
    if (resumeAt !== null) return { sent, failed, resumeAt };
    let failure: { errorMessage: string; refused: boolean } | null = null;
    try {
      const html = renderEmailHtml(blocks, { campaignId: 0, subscriberId: recipient.id, baseUrl }, rule.previewText);
      await transporter.sendMail({ from: fromAddress(config.fromEmail, config.fromName), replyTo: config.replyTo || undefined, to: recipient.email, subject: rule.subject, html, text: "Consultez cet email dans un client compatible HTML.", headers: { "List-Unsubscribe": `<${createUnsubscribeUrl(0, recipient.id, baseUrl)}>` } });
    } catch (error) {
      failure = { errorMessage: String(error).slice(0, 1000), refused: isRecipientRefusal(error) };
    }
    // Outside the try: a database error must not record a delivered email as failed.
    const refusalCount = (priorBySubscriberId.get(recipient.id)?.refusalCount ?? 0) + (failure?.refused ? 1 : 0);
    const retryDelay = failure?.refused ? REFUSAL_RETRY_DELAYS_MS[refusalCount - 1] : undefined;
    const outcome = failure
      ? { status: "failed" as const, errorMessage: failure.errorMessage, refusalCount, nextAttemptAt: retryDelay ? timestamp + retryDelay : null }
      : { status: "sent" as const, sentAt: timestamp, errorMessage: null, refusalCount, nextAttemptAt: null };
    await db.insert(automationDeliveries).values({ automationRuleId: rule.id, subscriberId: recipient.id, recipientEmail: recipient.email, ...outcome }).onDuplicateKeyUpdate({ set: outcome });
    if (failure) failed += 1; else sent += 1;
  }
  return { sent, failed };
}
