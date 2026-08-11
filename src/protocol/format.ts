import type { OutboxItem } from "./types.js";

export function formatItem(item: OutboxItem): string {
  const head = `[#${item.seq}] ${item.kind} session=${item.sessionId} agent=${item.agent} ${item.ts}`;
  const body = item.error
    ? `${item.error.code}: ${item.error.message}`
    : item.request
      ? `options: ${item.request.options.map((o) => `${o.optionId} (${o.name})`).join(", ")}`
      : item.text;
  return `${head}\n  ${body.split("\n").join("\n  ")}`;
}
