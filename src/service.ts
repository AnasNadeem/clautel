import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const LAUNCHD_LABEL = "com.clautel.daemon";
export const SYSTEMD_UNIT = "clautel";

export interface ServiceSpec {
  /** The command that runs the daemon. Its last part is the script. */
  program: string[];
  logFile: string;
  home: string;
  path: string;
}

/** Where this platform's service file belongs, whether or not it exists. */
export function serviceFile(): string {
  return process.platform === "darwin"
    ? path.join(os.homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`)
    : path.join(os.homedir(), ".config", "systemd", "user", `${SYSTEMD_UNIT}.service`);
}

const XML: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
const escapeXml = (text: string) => text.replace(/[&<>]/g, (c) => XML[c]);
const unescapeXml = (text: string) => text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

// Only PATH and HOME are passed on. Secrets come from ~/.clautel/config.json.

/**
 * With PathState, launchd restarts the daemon only while its script exists. It
 * would otherwise try forever after Clautel was moved or uninstalled.
 */
export function launchdPlist({ program, logFile, home, path }: ServiceSpec): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    ${program.map((part) => `<string>${escapeXml(part)}</string>`).join("\n    ")}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>PathState</key>
    <dict>
      <key>${escapeXml(program.at(-1)!)}</key>
      <true/>
    </dict>
  </dict>
  <key>ThrottleInterval</key>
  <integer>35</integer>
  <key>StandardOutPath</key>
  <string>${escapeXml(logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(logFile)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escapeXml(path)}</string>
    <key>HOME</key>
    <string>${escapeXml(home)}</string>
  </dict>
</dict>
</plist>`;
}

const noSpecifiers = (text: string) => text.replace(/%/g, "%%");
const quote = (text: string) => `"${noSpecifiers(text).replace(/["\\]/g, "\\$&")}"`;

/** Like launchdPlist(), the condition ends the restarts when the script is gone. */
export function systemdUnit({ program, logFile, home, path }: ServiceSpec): string {
  return `[Unit]
Description=Clautel - Telegram bridge for Claude Code
After=network-online.target
Wants=network-online.target
ConditionPathExists=${noSpecifiers(program.at(-1)!)}

[Service]
Type=simple
ExecStart=${program.map((part) => quote(part).replace(/\$/g, "$$$$")).join(" ")}
Restart=always
RestartSec=10
StandardOutput=append:${noSpecifiers(logFile)}
StandardError=append:${noSpecifiers(logFile)}
Environment=${quote(`HOME=${home}`)}
Environment=${quote(`PATH=${path}`)}

[Install]
WantedBy=default.target
`;
}

/** The file an installed service needs but can't find: Node or the daemon script. */
export function missingProgram(file = serviceFile()): string | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch {
    return undefined; // not installed
  }
  const plistArgs = text.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)?.[1];
  const program = plistArgs
    ? [...plistArgs.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => unescapeXml(m[1]))
    : [...(text.match(/^ExecStart=(.*)$/m)?.[1] ?? "").matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map((m) =>
        (m[1]?.replace(/\\(.)/g, "$1") ?? m[2]).replace(/\$\$/g, "$").replace(/%%/g, "%")
      );
  return program.find((part) => path.isAbsolute(part) && !fs.existsSync(part));
}
