import { Cron } from "croner";
import { getTableName } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ getDb: vi.fn(), sendMail: vi.fn(), reserveSmtpSend: vi.fn() }));

vi.mock("./db", () => ({ getDb: mocks.getDb }));
vi.mock("./smtp-profiles", () => ({
  resolveSmtpTransportForUser: vi.fn(async () => ({ id: 7, fromEmail: "hello@example.test", fromName: "MailCraft", replyTo: null })),
  createSmtpTransport: vi.fn(() => ({ sendMail: mocks.sendMail })),
  reserveSmtpSend: mocks.reserveSmtpSend,
}));

import { renderEmailHtml, renderTestEmailHtml, sendAutomationEmails, sendCampaignEmails, sendTestEmail } from "./email";
import { backgroundBaseUrl, canSendInBackground, configuredPublicUrl } from "./public-url";
import { CAMPAIGN_CRON } from "./scheduler";

const BASE_URL = "https://mail.example.test";

type Rows = Record<string, Record<string, unknown>[]>;

/** Minimal database double: rows by table, plus a journal of the writes. */
function fakeDb(rows: Rows, options: { claimed?: boolean; insertError?: Error } = {}) {
  const updates: { table: string; set: Record<string, unknown> }[] = [];
  const inserts: { table: string; values: Record<string, unknown> }[] = [];
  const db = {
    select: () => ({
      from: (table: any) => {
        const result = rows[getTableName(table)] ?? [];
        return { where: () => Object.assign(Promise.resolve(result), { limit: async () => result.slice(0, 1) }) };
      },
    }),
    update: (table: any) => ({
      set: (set: Record<string, unknown>) => ({
        where: async () => {
          updates.push({ table: getTableName(table), set });
          return [{ affectedRows: options.claimed === false ? 0 : 1 }];
        },
      }),
    }),
    insert: (table: any) => ({
      values: (values: Record<string, unknown>) => ({
        onDuplicateKeyUpdate: async () => {
          if (options.insertError) throw options.insertError;
          inserts.push({ table: getTableName(table), values });
        },
      }),
    }),
  };
  mocks.getDb.mockResolvedValue(db);
  return { updates, inserts };
}

const campaign = { id: 5, userId: 8, subject: "Bonjour", previewText: "Un aperçu utile", contentBlocks: JSON.stringify([{ id: "b", type: "button", content: "Lire", url: "https://example.com" }]), targetSegmentId: null, smtpProfileId: null, status: "scheduled", sentCount: 0, updatedAt: 0 };
const subscriber = (id: number, tags: string[] = []) => ({ id, userId: 8, email: `s${id}@example.test`, status: "active", tags: JSON.stringify(tags), createdAt: 1_000 });
const recipients = () => mocks.sendMail.mock.calls.map(call => call[0].to);

beforeEach(() => {
  mocks.sendMail.mockReset();
  mocks.sendMail.mockResolvedValue({ messageId: "ok" });
  mocks.reserveSmtpSend.mockReset();
  mocks.reserveSmtpSend.mockResolvedValue(null);
});
afterEach(() => vi.unstubAllEnvs());

describe("adresse publique des liens", () => {
  it("utilise PUBLIC_URL sans barre finale", () => {
    vi.stubEnv("PUBLIC_URL", "https://mail.example.test/");
    expect(configuredPublicUrl()).toBe(BASE_URL);
    expect(backgroundBaseUrl(3000)).toBe(BASE_URL);
  });

  it("refuse les envois automatiques en production sans adresse publique", () => {
    vi.stubEnv("PUBLIC_URL", "");
    vi.stubEnv("NODE_ENV", "production");
    expect(backgroundBaseUrl(3000)).toBeNull();
    expect(canSendInBackground()).toBe(false);
  });

  it("garde localhost en développement", () => {
    vi.stubEnv("PUBLIC_URL", "");
    vi.stubEnv("NODE_ENV", "development");
    expect(backgroundBaseUrl(3001)).toBe("http://localhost:3001");
  });

  it("rejette une adresse invalide", () => {
    vi.stubEnv("PUBLIC_URL", "mail.example.test");
    expect(() => configuredPublicUrl()).toThrow("PUBLIC_URL");
    vi.stubEnv("PUBLIC_URL", "ftp://mail.example.test");
    expect(() => configuredPublicUrl()).toThrow("http");
  });
});

describe("rythme du planificateur", () => {
  it("vérifie les campagnes toutes les 30 secondes", () => {
    const [first, second] = new Cron(CAMPAIGN_CRON, { paused: true }).nextRuns(2);
    expect(second.getTime() - first.getTime()).toBe(30_000);
  });
});

describe("audience ciblée", () => {
  const targeted = { ...campaign, targetSegmentId: 3 };

  it("n’envoie rien et ne réserve pas la campagne si le segment a disparu", async () => {
    const { updates } = fakeDb({ campaigns: [targeted], subscribers: [subscriber(1)], segments: [] });
    await expect(sendCampaignEmails(5, BASE_URL)).rejects.toThrow("n’existe plus");
    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
  });

  it("n’envoie rien si les critères du segment sont illisibles", async () => {
    fakeDb({ campaigns: [targeted], subscribers: [subscriber(1)], segments: [{ id: 3, criteria: "{cassé" }] });
    await expect(sendCampaignEmails(5, BASE_URL)).rejects.toThrow("illisibles");
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it("n’envoie qu’aux abonnés du segment", async () => {
    fakeDb({ campaigns: [targeted], subscribers: [subscriber(1, ["client"]), subscriber(2)], segments: [{ id: 3, criteria: JSON.stringify({ tags: ["client"] }) }] });
    await expect(sendCampaignEmails(5, BASE_URL)).resolves.toEqual({ sent: 1, failed: 0 });
    expect(recipients()).toEqual(["s1@example.test"]);
  });

  it("bloque aussi un auto-répondeur dont le segment a disparu", async () => {
    fakeDb({ automationRules: [{ id: 2, userId: 8, status: "active", targetSegmentId: 3, activatedAt: 0, delayMinutes: 0, contentBlocks: "[]", subject: "Bienvenue" }], subscribers: [subscriber(1)], segments: [] });
    await expect(sendAutomationEmails(2, BASE_URL)).rejects.toThrow("n’existe plus");
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });
});

describe("reprise d’un envoi interrompu", () => {
  it("ne réécrit pas aux abonnés déjà servis et compte le total", async () => {
    const { updates } = fakeDb({ campaigns: [{ ...campaign, status: "sending" }], subscribers: [subscriber(1), subscriber(2), subscriber(3)], campaignDeliveries: [{ subscriberId: 1, status: "sent" }] });
    await expect(sendCampaignEmails(5, BASE_URL)).resolves.toEqual({ sent: 2, failed: 0 });
    expect(recipients()).toEqual(["s2@example.test", "s3@example.test"]);
    expect(updates.at(-1)?.set).toMatchObject({ status: "sent", sentCount: 3 });
  });

  it("n’envoie rien si un autre envoi tient déjà la campagne", async () => {
    fakeDb({ campaigns: [{ ...campaign, status: "sending" }], subscribers: [subscriber(1)] }, { claimed: false });
    await expect(sendCampaignEmails(5, BASE_URL)).resolves.toMatchObject({ skipped: "already_sending" });
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it("journalise un refus SMTP et poursuit l’envoi", async () => {
    mocks.sendMail.mockRejectedValueOnce(new Error("refus"));
    const { inserts } = fakeDb({ campaigns: [campaign], subscribers: [subscriber(1), subscriber(2)] });
    await expect(sendCampaignEmails(5, BASE_URL)).resolves.toEqual({ sent: 1, failed: 1 });
    expect(inserts.map(item => item.values.status)).toEqual(["failed", "sent"]);
  });

  it("ne déclare pas la campagne envoyée si le journal est indisponible", async () => {
    const { updates } = fakeDb({ campaigns: [campaign], subscribers: [subscriber(1), subscriber(2)] }, { insertError: new Error("base coupée") });
    await expect(sendCampaignEmails(5, BASE_URL)).rejects.toThrow("base coupée");
    expect(mocks.sendMail).toHaveBeenCalledTimes(1);
    expect(updates.map(item => item.set.status)).toEqual(["sending"]);
  });
});

describe("pré-en-tête", () => {
  const tracking = { campaignId: 5, subscriberId: 1, baseUrl: BASE_URL };

  it("est masqué, encodé et placé avant le contenu", () => {
    const html = renderEmailHtml([{ id: "t", type: "heading", content: "Titre" }], tracking, "Offre <spéciale>");
    expect(html).toContain("display:none");
    expect(html).toContain("Offre &lt;spéciale&gt;");
    expect(html.indexOf("Offre")).toBeLessThan(html.indexOf("<main"));
    expect(renderTestEmailHtml([], "Aperçu de test")).toContain("Aperçu de test");
  });

  it("n’ajoute rien lorsqu’il est vide", () => {
    expect(renderEmailHtml([], tracking, "  ")).not.toContain("display:none");
  });

  it("part avec la campagne et des liens publics", async () => {
    fakeDb({ campaigns: [campaign], subscribers: [subscriber(1)] });
    await sendCampaignEmails(5, BASE_URL);
    const message = mocks.sendMail.mock.calls[0][0];
    expect(message.html).toContain("Un aperçu utile");
    expect(message.html).toContain(`${BASE_URL}/t/click/5/1`);
    expect(message.headers["List-Unsubscribe"]).toContain(`${BASE_URL}/unsubscribe?c=5&s=1`);
  });
});

describe("images de la médiathèque", () => {
  const stored = "/uploads/organizations/1/images/logo_abc.png";
  const image = (url: string) => [{ id: "i", type: "image" as const, url, alt: "Logo" }];
  const tracking = { campaignId: 5, subscriberId: 1, baseUrl: BASE_URL };

  it("partent avec leur adresse publique complète dans une campagne", async () => {
    fakeDb({ campaigns: [{ ...campaign, contentBlocks: JSON.stringify(image(stored)) }], subscribers: [subscriber(1)] });
    await sendCampaignEmails(5, BASE_URL);
    expect(mocks.sendMail.mock.calls[0][0].html).toContain(`src="${BASE_URL}${stored}"`);
  });

  it("partent aussi dans un email de test", async () => {
    await sendTestEmail({ userId: 8, recipientEmail: "a@example.test", subject: "Test", blocks: image(stored), baseUrl: BASE_URL });
    expect(mocks.sendMail.mock.calls[0][0].html).toContain(`src="${BASE_URL}${stored}"`);
  });

  it("laisse intactes les images externes et ignore les adresses non sûres", () => {
    expect(renderEmailHtml(image("https://cdn.example.com/a.png"), tracking)).toContain('src="https://cdn.example.com/a.png"');
    for (const url of ["javascript:alert(1)", "/autre/image.png", ""]) expect(renderEmailHtml(image(url), tracking)).not.toContain('alt="Logo"');
  });
});

describe("campagne déprogrammée au dernier moment", () => {
  it("n’est pas envoyée par le planificateur", async () => {
    const { updates } = fakeDb({ campaigns: [{ ...campaign, status: "draft" }], subscribers: [subscriber(1)] });
    await expect(sendCampaignEmails(5, BASE_URL, { onlyIfDue: true })).resolves.toMatchObject({ skipped: "unscheduled" });
    expect(updates).toEqual([]);
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it("n’est pas envoyée si l’annulation arrive juste avant la réservation", async () => {
    fakeDb({ campaigns: [campaign], subscribers: [subscriber(1)] }, { claimed: false });
    await expect(sendCampaignEmails(5, BASE_URL, { onlyIfDue: true })).resolves.toMatchObject({ sent: 0 });
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it("reste envoyable à la main depuis un brouillon", async () => {
    fakeDb({ campaigns: [{ ...campaign, status: "draft" }], subscribers: [subscriber(1)] });
    await expect(sendCampaignEmails(5, BASE_URL)).resolves.toEqual({ sent: 1, failed: 0 });
  });
});

describe("plafond d’envoi horaire", () => {
  const RESUME_AT = 9_000_000_000_000;
  const allow = (count: number) => {
    mocks.reserveSmtpSend.mockResolvedValue(RESUME_AT);
    for (let i = 0; i < count; i += 1) mocks.reserveSmtpSend.mockResolvedValueOnce(null);
  };

  it("met la campagne en pause sans marquer d’échec ni la déclarer envoyée", async () => {
    allow(2);
    const { updates, inserts } = fakeDb({ campaigns: [campaign], subscribers: [subscriber(1), subscriber(2), subscriber(3)] });
    await expect(sendCampaignEmails(5, BASE_URL)).resolves.toEqual({ sent: 2, failed: 0, resumeAt: RESUME_AT });
    expect(recipients()).toEqual(["s1@example.test", "s2@example.test"]);
    expect(inserts.map(item => item.values.status)).toEqual(["sent", "sent"]);
    expect(updates.at(-1)?.set).toMatchObject({ resumeAt: RESUME_AT, sentCount: 2 });
    expect(updates.map(item => item.set.status)).not.toContain("sent");
  });

  it("reprend avec les seuls abonnés jamais traités, sans réessayer les refus", async () => {
    const { updates } = fakeDb({ campaigns: [{ ...campaign, status: "sending", resumeAt: 1 }], subscribers: [subscriber(1), subscriber(2), subscriber(3)], campaignDeliveries: [{ subscriberId: 1, status: "failed" }, { subscriberId: 2, status: "sent" }] });
    await expect(sendCampaignEmails(5, BASE_URL)).resolves.toEqual({ sent: 1, failed: 0 });
    expect(recipients()).toEqual(["s3@example.test"]);
    expect(updates[0].set).toMatchObject({ status: "sending", resumeAt: null });
    expect(updates.at(-1)?.set).toMatchObject({ status: "sent", sentCount: 2 });
  });

  it("sert d’abord les nouveaux inscrits d’un auto-répondeur, puis s’arrête", async () => {
    allow(1);
    const { inserts } = fakeDb({ automationRules: [{ id: 2, userId: 8, status: "active", targetSegmentId: null, activatedAt: 0, delayMinutes: 0, contentBlocks: "[]", subject: "Bienvenue" }], subscribers: [subscriber(1), subscriber(2)], automationDeliveries: [{ subscriberId: 1, status: "failed" }] });
    await expect(sendAutomationEmails(2, BASE_URL)).resolves.toEqual({ sent: 1, failed: 0, resumeAt: RESUME_AT });
    expect(recipients()).toEqual(["s2@example.test"]);
    expect(inserts).toHaveLength(1);
  });

  it("refuse un email de test avec le délai d’attente", async () => {
    mocks.reserveSmtpSend.mockResolvedValue(Date.now() + 9.5 * 60_000);
    await expect(sendTestEmail({ userId: 8, recipientEmail: "a@example.test", subject: "Test", blocks: [], baseUrl: BASE_URL })).rejects.toThrow("Réessayez dans 10 min");
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });
});

describe("relances d’un auto-répondeur", () => {
  const MINUTE = 60_000;
  const rule = { id: 2, userId: 8, status: "active", targetSegmentId: null, activatedAt: 0, delayMinutes: 0, contentBlocks: "[]", subject: "Bienvenue" };
  const refusal = (extra = {}) => Object.assign(new Error("550 inconnu"), { code: "EENVELOPE", command: "RCPT TO", responseCode: 550, ...extra });
  const run = async (prior?: Record<string, unknown>) => {
    const { inserts } = fakeDb({ automationRules: [rule], subscribers: [subscriber(1)], automationDeliveries: prior ? [{ subscriberId: 1, status: "failed", refusalCount: 0, nextAttemptAt: null, ...prior }] : [] });
    const result = await sendAutomationEmails(2, BASE_URL);
    return { result, saved: inserts[0]?.values as { status: string; refusalCount: number; nextAttemptAt: number | null } | undefined };
  };

  it.each([[0, 30], [1, 240], [2, 1440]])("après %i refus, le suivant repousse l’essai de %i min", async (refusalCount, minutes) => {
    mocks.sendMail.mockRejectedValue(refusal());
    const { saved } = await run({ refusalCount });
    expect(saved).toMatchObject({ status: "failed", refusalCount: refusalCount + 1 });
    expect(Math.round((saved!.nextAttemptAt! - Date.now()) / MINUTE)).toBe(minutes);
  });

  it("abandonne l’adresse au quatrième refus", async () => {
    mocks.sendMail.mockRejectedValue(refusal());
    expect((await run({ refusalCount: 3 })).saved).toMatchObject({ refusalCount: 4, nextAttemptAt: null });
    mocks.sendMail.mockClear();
    expect((await run({ refusalCount: 4 })).result).toEqual({ sent: 0, failed: 0 });
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it("attend l’heure prévue avant de réessayer", async () => {
    expect((await run({ refusalCount: 1, nextAttemptAt: Date.now() + MINUTE })).result).toEqual({ sent: 0, failed: 0 });
    expect((await run({ refusalCount: 1, nextAttemptAt: Date.now() - MINUTE })).saved).toMatchObject({ status: "sent", nextAttemptAt: null });
  });

  it.each([
    ["serveur injoignable", { code: "ECONNECTION", command: "CONN", responseCode: undefined }],
    ["mot de passe refusé", { code: "EAUTH", command: "AUTH PLAIN", responseCode: 535 }],
    ["expéditeur refusé", { command: "MAIL FROM" }],
    ["service indisponible", { responseCode: 421 }],
  ])("ne compte pas une panne d’envoi : %s", async (_label, extra) => {
    mocks.sendMail.mockRejectedValue(refusal(extra));
    expect((await run({ refusalCount: 3 })).saved).toMatchObject({ status: "failed", refusalCount: 3, nextAttemptAt: null });
  });

  it("n’enregistre pas un échec si seule la base est en panne", async () => {
    fakeDb({ automationRules: [rule], subscribers: [subscriber(1)] }, { insertError: new Error("base coupée") });
    await expect(sendAutomationEmails(2, BASE_URL)).rejects.toThrow("base coupée");
    expect(mocks.sendMail).toHaveBeenCalledTimes(1);
  });
});
