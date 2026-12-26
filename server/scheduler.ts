import { and, eq, isNull, lte, or } from "drizzle-orm";
import { Cron } from "croner";
import { automationRules, campaigns } from "../drizzle/schema";
import { getDb } from "./db";
import {
  INTERRUPTED_SEND_AFTER_MS,
  type SendResult,
  sendAutomationEmails,
  sendCampaignEmails,
} from "./email";
import { pruneSmtpSends } from "./smtp-profiles";

type Database = NonNullable<Awaited<ReturnType<typeof getDb>>>;
type DbLoader<T> = (db: Database) => Promise<T[]>;

// Six fields: the first one is seconds.
export const CAMPAIGN_CRON = "*/30 * * * * *";
export const AUTOMATION_CRON = "0 */5 * * * *";
const PRUNE_CRON = "15 7 * * * *";

/**
 * Self-contained scheduler: replaces the external "heartbeat" cron service.
 * Every tick re-reads the database, so any schedule created, updated or
 * cancelled through the app takes effect on the next tick — no jobs registry.
 */
export class MailcraftScheduler {
  private campaignJob?: Cron;
  private automationJob?: Cron;
  private pruneJob?: Cron;
  private campaignRun: Promise<void> = Promise.resolve();
  private automationRun: Promise<void> = Promise.resolve();

  /**
   * Send campaigns whose `scheduledFor` has passed while still "scheduled", and
   * resume those left in "sending" by a crash, a restart or the hourly limit.
   */
  tickCampaigns(baseUrl: string): Promise<void> {
    this.campaignRun = this.campaignRun.then(() =>
      this.runTick(
        async db => {
          const now = Date.now();
          return db
            .select()
            .from(campaigns)
            .where(
              or(
                and(
                  eq(campaigns.status, "scheduled"),
                  lte(campaigns.scheduledFor, now)
                ),
                and(
                  eq(campaigns.status, "sending"),
                  isNull(campaigns.resumeAt),
                  lte(campaigns.updatedAt, now - INTERRUPTED_SEND_AFTER_MS)
                ),
                and(
                  eq(campaigns.status, "sending"),
                  lte(campaigns.resumeAt, now)
                )
              )
            );
        },
        // The list may be minutes old when earlier campaigns were long to send.
        campaign =>
          sendCampaignEmails(campaign.id, baseUrl, { onlyIfDue: true }),
        "campaign"
      )
    );
    return this.campaignRun;
  }

  /** Run every active automation rule (eligibility is computed by email.ts). */
  tickAutomations(baseUrl: string): Promise<void> {
    this.automationRun = this.automationRun.then(() =>
      this.runTick(
        async db =>
          db
            .select()
            .from(automationRules)
            .where(eq(automationRules.status, "active")),
        rule => sendAutomationEmails(rule.id, baseUrl),
        "automation rule"
      )
    );
    return this.automationRun;
  }

  start(baseUrl: string) {
    // Campaigns fire at a precise `scheduledFor` timestamp; a 30s tick is enough.
    // `protect` skips a tick while the previous one is still sending.
    this.campaignJob = new Cron(CAMPAIGN_CRON, { protect: true }, () =>
      this.tickCampaigns(baseUrl)
    );
    // Automations keep the original 5-minute cadence.
    this.automationJob = new Cron(AUTOMATION_CRON, { protect: true }, () =>
      this.tickAutomations(baseUrl)
    );
    this.pruneJob = new Cron(PRUNE_CRON, { protect: true }, () =>
      pruneSmtpSends().catch(error =>
        console.error("[Scheduler] Failed to prune sends:", error)
      )
    );
    console.log(
      "[Scheduler] Started (campaigns every 30s, automations every 5min)."
    );
  }

  stop() {
    this.campaignJob?.stop();
    this.automationJob?.stop();
    this.pruneJob?.stop();
  }

  private async runTick<T extends { id: number }>(
    load: DbLoader<T>,
    run: (item: T) => Promise<SendResult>,
    label: string
  ) {
    const db = await getDb();
    if (!db) return;
    let items: T[] = [];
    try {
      items = await load(db);
    } catch (error) {
      console.error(`[Scheduler] Failed to load ${label} ticks:`, error);
      return;
    }
    for (const item of items) {
      try {
        const result = await run(item);
        const outcome = result.skipped
          ? `skipped (${result.skipped})`
          : result.resumeAt
            ? `hourly limit reached after ${result.sent} email(s), more from ${new Date(result.resumeAt).toISOString()}`
            : "done";
        console.log(`[Scheduler] ${label} #${item.id}: ${outcome}`);
      } catch (error) {
        console.error(`[Scheduler] ${label} #${item.id} failed:`, error);
      }
    }
  }
}
