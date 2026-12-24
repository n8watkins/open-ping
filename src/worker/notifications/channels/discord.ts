/**
 * Discord webhook sender (PRD §12). Pure delivery: POSTs a message (optionally
 * with embeds) to a Discord webhook URL. No DB access, no outbox/retry logic.
 * Runs in the Cloudflare Workers runtime - only global `fetch` is used.
 */

import { postJson, type SendResult } from "./http";

export type { SendResult };

export interface DiscordEmbed {
  title?: string;
  description?: string;
  url?: string;
  color?: number;
  fields?: { name: string; value: string; inline?: boolean }[];
  timestamp?: string;
  footer?: { text: string };
}

export interface DiscordMessage {
  content?: string;
  embeds?: DiscordEmbed[];
}

/** Embed accent color for a monitor state (used by callers building embeds). */
export function stateColor(state: string): number {
  switch (state) {
    case "up":
      return 0x2fbf6e; // green
    case "degraded":
      return 0xf5a524; // amber
    case "down":
      return 0xef4757; // red
    default:
      return 0x64748b; // gray
  }
}

/** Discord answers 204 No Content on success. */
export function sendDiscordMessage(webhookUrl: string, body: DiscordMessage): Promise<SendResult> {
  return postJson(webhookUrl, body, "discord_error");
}
