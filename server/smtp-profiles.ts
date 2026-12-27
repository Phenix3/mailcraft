import nodemailer from "nodemailer";
import { and, asc, count, eq, gt, lte } from "drizzle-orm";
import { smtpProfiles, smtpSends } from "../drizzle/schema";
import { ensureOrganizationForUser, getDb } from "./db";
import { decryptSmtpPassword } from "./smtp-credentials";

export type SmtpTransportConfig = {
  id: number;
  host: string;
  port: number;
  username: string;
  password: string;
  fromEmail: string;
  fromName: string | null;
  replyTo: string | null;
  hourlyLimit: number | null;
};

const HOUR_MS = 60 * 60_000;

export function smtpProfileView(profile: typeof smtpProfiles.$inferSelect) {
  return {
    id: profile.id,
    organizationId: profile.organizationId,
    name: profile.name,
    host: profile.host,
    port: profile.port,
    usernameHint: profile.username.replace(/^(.{2}).*(@.*)$/, "$1•••$2"),
    fromEmail: profile.fromEmail,
    fromName: profile.fromName,
    replyTo: profile.replyTo,
    status: profile.status,
    isActive: profile.isActive === 1,
    hourlyLimit: profile.hourlyLimit,
    lastVerifiedAt: profile.lastVerifiedAt,
    lastError: profile.lastError,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
  };
}

export async function getSmtpProfileForUser(userId: number, profileId: number) {
  const db = await getDb();
  if (!db) throw new Error("La base de données est indisponible.");
  const organization = await ensureOrganizationForUser(userId);
  return (await db.select().from(smtpProfiles).where(and(eq(smtpProfiles.id, profileId), eq(smtpProfiles.organizationId, organization.id))).limit(1))[0];
}

export async function resolveSmtpTransportForUser(userId: number, requestedProfileId?: number | null, allowUnverified = false): Promise<SmtpTransportConfig> {
  const db = await getDb();
  if (!db) throw new Error("La base de données est indisponible.");
  const organization = await ensureOrganizationForUser(userId);
  const profile = requestedProfileId
    ? (await db.select().from(smtpProfiles).where(and(eq(smtpProfiles.id, requestedProfileId), eq(smtpProfiles.organizationId, organization.id))).limit(1))[0]
    : (await db.select().from(smtpProfiles).where(and(eq(smtpProfiles.organizationId, organization.id), eq(smtpProfiles.isActive, 1))).limit(1))[0];
  if (!profile) throw new Error("Aucun profil SMTP actif n’est configuré pour votre organisation.");
  if (!allowUnverified && profile.status !== "verified") throw new Error("Le profil SMTP sélectionné doit être vérifié avant un envoi.");
  return { id: profile.id, host: profile.host, port: profile.port, username: profile.username, password: decryptSmtpPassword(profile.encryptedPassword), fromEmail: profile.fromEmail, fromName: profile.fromName, replyTo: profile.replyTo, hourlyLimit: profile.hourlyLimit };
}

/**
 * Count one email against the profile's hourly limit, before sending it.
 * Returns null when it may leave, or the time at which sending can resume.
 *
 * Every email is recorded, even without a limit, so that a limit set later
 * takes the last hour into account. Locking the profile row keeps concurrent
 * sends (campaign, automation, test) from sharing the same remaining slot.
 */
export async function reserveSmtpSend(profileId: number): Promise<number | null> {
  const db = await getDb();
  if (!db) throw new Error("La base de données est indisponible.");
  return db.transaction(async tx => {
    const [profile] = await tx.select({ hourlyLimit: smtpProfiles.hourlyLimit }).from(smtpProfiles).where(eq(smtpProfiles.id, profileId)).for("update");
    const timestamp = Date.now();
    const limit = profile?.hourlyLimit;
    if (limit) {
      const lastHour = and(eq(smtpSends.smtpProfileId, profileId), gt(smtpSends.sentAt, timestamp - HOUR_MS));
      const [{ used }] = await tx.select({ used: count() }).from(smtpSends).where(lastHour);
      if (used >= limit) {
        // Wait for a tenth of the limit to be free, rather than resuming for one email at a time.
        const [freed] = await tx.select({ sentAt: smtpSends.sentAt }).from(smtpSends).where(lastHour).orderBy(asc(smtpSends.sentAt)).limit(1).offset(used - limit + Math.ceil(limit / 10) - 1);
        return freed.sentAt + HOUR_MS;
      }
    }
    await tx.insert(smtpSends).values({ smtpProfileId: profileId, sentAt: timestamp });
    return null;
  });
}

/** Forget the sends that no longer count against any hourly limit. */
export async function pruneSmtpSends() {
  const db = await getDb();
  if (db) await db.delete(smtpSends).where(lte(smtpSends.sentAt, Date.now() - HOUR_MS));
}

export function createSmtpTransport(config: SmtpTransportConfig) {
  return nodemailer.createTransport({ host: config.host, port: config.port, secure: config.port === 465, auth: { user: config.username, pass: config.password } });
}

export async function verifySmtpTransportConfig(config: SmtpTransportConfig) {
  await createSmtpTransport(config).verify();
  return { verified: true };
}
