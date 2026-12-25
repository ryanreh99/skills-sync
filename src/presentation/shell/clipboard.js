// Copies text with the command that the system already has for it, because a clipboard package brings more than forty
// others along. The first command that exists wins.
import { spawn } from "node:child_process";

// Windows' own clip.exe guesses the encoding of what it reads, and gets some texts wrong.
const POWERSHELL_SCRIPT =
  "[Console]::InputEncoding = [Text.UTF8Encoding]::new($false); Set-Clipboard -Value ([Console]::In.ReadToEnd())";
const POWERSHELL_ARGS = ["-NoProfile", "-NonInteractive", "-Command", POWERSHELL_SCRIPT];

const COMMANDS = {
  win32: [["powershell.exe", POWERSHELL_ARGS]],
  darwin: [["pbcopy", []]],
  // The last one is for Linux inside Windows, which has no clipboard of its own.
  linux: [
    ["wl-copy", []],
    ["xclip", ["-selection", "clipboard"]],
    ["xsel", ["--clipboard", "--input"]],
    ["powershell.exe", POWERSHELL_ARGS]
  ]
};

/** Resolves to false when there is no such command, or when it cannot reach a clipboard. */
function pipeTo(command, args, text) {
  return new Promise((resolve) => {
    // pbcopy reads its input in the encoding that LC_CTYPE names.
    const child = spawn(command, args, { env: { ...process.env, LC_CTYPE: "UTF-8" }, stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
    child.stdin.on("error", () => {
      // The command ended without reading everything. Its exit code says whether that matters.
    });
    child.stdin.end(text, "utf8");
  });
}

export async function copyToClipboard(text, commands = COMMANDS[process.platform] ?? COMMANDS.linux) {
  for (const [command, args] of commands) {
    if (await pipeTo(command, args, text)) {
      return;
    }
  }
  const names = commands.map(([command]) => command).join(", ");
  throw new Error(`Could not copy: none of ${names} worked here. On Linux, install wl-clipboard or xclip.`);
}
