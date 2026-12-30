import { resolveSettings } from "@anthropic-ai/claude-agent-sdk";
import type { PermissionMode, PermissionUpdate, SettingSource } from "@anthropic-ai/claude-agent-sdk";

export const SETTING_SOURCES: SettingSource[] = ["user", "project", "local"];

/** What the CLI calls each mode. */
export const MODE_LABELS: Record<PermissionMode, string> = {
  auto: "Auto",
  acceptEdits: "Accept edits",
  default: "Manual",
  plan: "Plan",
  dontAsk: "Don't ask",
  bypassPermissions: "Bypass permissions",
};

/** The modes to choose from in /mode. */
export const MODE_CHOICES = ["auto", "acceptEdits", "default"] as const satisfies PermissionMode[];
export type ModeChoice = (typeof MODE_CHOICES)[number];

// A repository must not be able to switch off its own user's approvals
const NOT_FROM: Record<string, string[]> = {
  project: ["auto", "acceptEdits", "bypassPermissions"],
  local: ["auto", "bypassPermissions"],
};

/** The mode the CLI would start in for this folder: the user's setting, or else auto. */
export async function startingMode(cwd: string): Promise<PermissionMode> {
  try {
    const { effective, sources } = await resolveSettings({ cwd, settingSources: SETTING_SOURCES });
    let mode = "auto";
    for (const { source, settings } of sources) { // the last one counts most
      const wanted: string | undefined = settings.permissions?.defaultMode;
      if (wanted && !NOT_FROM[source]?.includes(wanted)) mode = wanted;
    }
    if (mode === "bypassPermissions") mode = "auto"; // see queryOptions() in claude.ts
    const autoOff = effective.disableAutoMode === "disable" || effective.permissions?.disableAutoMode === "disable";
    if (mode === "auto" && autoOff) return "default";
    return mode in MODE_LABELS ? (mode as PermissionMode) : "default"; // "manual" is another name for it
  } catch (error) {
    console.error("Could not read Claude Code's settings, so Claude asks every time:", (error as Error).message);
    return "default";
  }
}

/**
 * Say what Claude Code's "don't ask again" suggestions would allow. Null when there
 * are none, or when one does something that we can't explain to the user.
 */
export function describeUpdates(updates: PermissionUpdate[]): string | null {
  const parts = updates.map((update) => {
    const where =
      update.destination === "session" ? "in this conversation"
      : update.destination === "userSettings" ? "in all your projects"
      : "in this project";
    if (update.type === "addRules" && update.behavior === "allow") {
      const rules = update.rules.map((r) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName));
      return `${rules.join(", ")} ${where}`;
    }
    if (update.type === "addDirectories") return `files in ${update.directories.join(", ")} ${where}`;
    if (update.type === "setMode" && update.mode === "acceptEdits") return `file edits ${where}`;
    return null;
  });
  return parts.length > 0 && parts.every((part) => part !== null) ? parts.join("; ") : null;
}
