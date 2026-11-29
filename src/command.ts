import { existsSync } from "node:fs";
import { delimiter, extname, join, resolve } from "node:path";

export interface Launch {
  file: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

/**
 * How to start a command. On Windows, `.cmd` shims such as `npx` need cmd.exe,
 * which re-parses its command line, so arguments must be escaped for it; a
 * real executable must not go through it at all.
 */
export function launch(command: string[], env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): Launch {
  const [cmd, ...args] = command;
  if (platform !== "win32") return { file: cmd, args };
  const file = find(cmd, env) ?? cmd;
  if (!/\.(?:cmd|bat)$/i.test(file)) return { file, args };
  // Shims in node_modules/.bin start a second cmd.exe, which parses once more.
  const twice = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(file);
  const line = [escapeMeta(file), ...args.map((a) => escapeArg(a, twice))].join(" ");
  return {
    file: envOf(env, "ComSpec") ?? "cmd.exe",
    args: ["/d", "/s", "/c", `"${line}"`],
    windowsVerbatimArguments: true,
  };
}

function envOf(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  return key && env[key];
}

function find(cmd: string, env: NodeJS.ProcessEnv): string | undefined {
  const exts = (envOf(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";");
  const names = extname(cmd) && exts.some((e) => e.toLowerCase() === extname(cmd).toLowerCase()) ? [cmd] : exts.map((e) => cmd + e);
  const dirs = /[\\/]/.test(cmd) ? [""] : (envOf(env, "PATH") ?? "").split(delimiter).map((d) => d.replace(/^"|"$/g, ""));
  for (const dir of dirs) {
    for (const name of names) {
      const path = dir ? join(dir, name) : resolve(name);
      if (existsSync(path)) return path;
    }
  }
  return undefined;
}

const escapeMeta = (s: string) => s.replace(/([()\][%!^"`<>&|;, *?])/g, "^$1");

/** Quote for the C runtime's parser, then escape for cmd.exe's. */
function escapeArg(arg: string, twice: boolean): string {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  return twice ? escapeMeta(escapeMeta(quoted)) : escapeMeta(quoted);
}
