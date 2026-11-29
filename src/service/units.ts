export const SERVICE_NAME = 'cc-mcp';
export const LAUNCHD_LABEL = 'io.github.aravhawk.cc-mcp';

export interface UnitSpec {
  node: string;
  entry: string;
  /** PATH of the shell that installed the service, so the unit finds the same claude, git and npm. */
  path: string;
  /** Only when the installing shell overrode CC_MCP_HOME or CC_MCP_ENV_FILE. */
  extraEnv: Record<string, string>;
}

const systemdQuote = (value: string): string => `"${value.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%')}"`;

/**
 * KillMode=process is deliberate: task runners are detached and must survive a restart of the server.
 * The default (control-group) would kill them together with it.
 */
export function renderSystemdUnit(spec: UnitSpec): string {
  const env = { PATH: spec.path, CC_MCP_SERVICE: '1', ...spec.extraEnv };
  return [
    '[Unit]',
    'Description=cc-mcp: Claude Code task runner MCP server',
    'After=network-online.target',
    'Wants=network-online.target',
    'StartLimitIntervalSec=300',
    'StartLimitBurst=10',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${systemdQuote(spec.node)} ${systemdQuote(spec.entry)} serve`,
    ...Object.entries(env).map(([key, value]) => `Environment=${systemdQuote(`${key}=${value}`)}`),
    'Restart=on-failure',
    'RestartSec=5',
    'KillMode=process',
    'TimeoutStopSec=20',
    'NoNewPrivileges=true',
    'UMask=0077',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

const xml = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** AbandonProcessGroup is launchd's KillMode=process: detached runners outlive the server. */
export function renderLaunchdPlist(spec: UnitSpec, logFile: string): string {
  const env = { PATH: spec.path, CC_MCP_SERVICE: '1', ...spec.extraEnv };
  const entries = Object.entries(env).map(([key, value]) => `    <key>${xml(key)}</key>\n    <string>${xml(value)}</string>`);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key><string>${LAUNCHD_LABEL}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${xml(spec.node)}</string>`,
    `    <string>${xml(spec.entry)}</string>`,
    '    <string>serve</string>',
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...entries,
    '  </dict>',
    '  <key>RunAtLoad</key><true/>',
    '  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>',
    '  <key>ThrottleInterval</key><integer>5</integer>',
    '  <key>AbandonProcessGroup</key><true/>',
    '  <key>ProcessType</key><string>Background</string>',
    `  <key>StandardOutPath</key><string>${xml(logFile)}</string>`,
    `  <key>StandardErrorPath</key><string>${xml(logFile)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}
