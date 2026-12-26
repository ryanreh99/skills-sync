// Renders a recorded terminal transcript as a self-contained animated SVG.
//
// The transcript is append-only (prompt lines and command output), which is
// all the README demos need. Each line is drawn once and revealed by a CSS
// keyframe, typing is a background-coloured cover that steps right, and the
// view scrolls by translating the content group. The result is tens of KB,
// stays crisp at any zoom, and plays in GitHub and npm README <img> tags.

const ESC = "\u001b";
const BEL = "\u0007";
const CSI_PATTERN = new RegExp(`^${ESC}\\[([0-9;?]*)([ -/]*)([@-~])`);
const OSC_PATTERN = new RegExp(`^${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`);

export const THEME = {
  background: "#0f1521",
  chrome: "#161e2d",
  border: "#253049",
  title: "#7f8aa0",
  foreground: "#d7deea",
  prompt: "#7fca7d",
  comment: "#7f8aa0",
  cursor: "#8bb6ff",
  palette: [
    "#0f1521", "#ef7c8e", "#7fca7d", "#e5b868", "#6ea6ff", "#c792ea", "#7fdbca", "#d7deea",
    "#7f8aa0", "#f29aa8", "#9cd999", "#ebc988", "#8bb6ff", "#d9b8f7", "#a6e9df", "#f0f5fb"
  ]
};

const FONT_SIZE = 14;
const CHAR_WIDTH = 8.4;
const LINE_HEIGHT = 19;
const PAD_X = 18;
const PAD_Y = 14;
const CHROME_HEIGHT = 34;

function xterm256(index) {
  if (index < 16) {
    return THEME.palette[index];
  }
  if (index >= 232) {
    const level = 8 + (index - 232) * 10;
    return rgb(level, level, level);
  }
  const cube = index - 16;
  const steps = [0, 95, 135, 175, 215, 255];
  return rgb(steps[Math.floor(cube / 36)], steps[Math.floor(cube / 6) % 6], steps[cube % 6]);
}

function rgb(r, g, b) {
  return `#${[r, g, b].map((value) => value.toString(16).padStart(2, "0")).join("")}`;
}

function applySgr(state, params) {
  const codes = params.length === 0 ? [0] : params;
  for (let index = 0; index < codes.length; index += 1) {
    const code = codes[index];
    if (code === 0) {
      state.fg = null;
      state.bold = false;
      state.dim = false;
    } else if (code === 1) {
      state.bold = true;
    } else if (code === 2) {
      state.dim = true;
    } else if (code === 22) {
      state.bold = false;
      state.dim = false;
    } else if (code >= 30 && code <= 37) {
      state.fg = THEME.palette[code - 30];
    } else if (code >= 90 && code <= 97) {
      state.fg = THEME.palette[code - 90 + 8];
    } else if (code === 39) {
      state.fg = null;
    } else if (code === 38 && codes[index + 1] === 5) {
      state.fg = xterm256(codes[index + 2] ?? 7);
      index += 2;
    } else if (code === 38 && codes[index + 1] === 2) {
      state.fg = rgb(codes[index + 2] ?? 0, codes[index + 3] ?? 0, codes[index + 4] ?? 0);
      index += 4;
    }
  }
}

// Splits ANSI-coloured text into lines of styled runs. Only SGR colour
// sequences are honoured; any other control sequence is dropped.
export function parseAnsiLines(text) {
  const lines = [];
  const state = { fg: null, bold: false, dim: false };
  let runs = [];
  let buffer = "";

  const flush = () => {
    if (buffer.length > 0) {
      runs.push({ text: buffer, fg: state.fg, bold: state.bold, dim: state.dim });
      buffer = "";
    }
  };

  const normalized = text.replace(/\r\n/g, "\n").replace(/\t/g, "  ");
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index];
    if (char === ESC) {
      const csi = CSI_PATTERN.exec(normalized.slice(index));
      if (csi) {
        if (csi[3] === "m" && !csi[1].includes("?")) {
          flush();
          applySgr(state, csi[1] === "" ? [] : csi[1].split(";").map((value) => Number(value) || 0));
        }
        index += csi[0].length - 1;
        continue;
      }
      const osc = OSC_PATTERN.exec(normalized.slice(index));
      index += osc ? osc[0].length - 1 : 1;
      continue;
    }
    if (char === "\n") {
      flush();
      lines.push(runs);
      runs = [];
      continue;
    }
    if (char === "\r") {
      buffer = "";
      runs = [];
      continue;
    }
    buffer += char;
  }
  flush();
  if (runs.length > 0) {
    lines.push(runs);
  }
  while (lines.length > 0 && lineText(lines[lines.length - 1]).trim() === "") {
    lines.pop();
  }
  return lines;
}

function lineText(runs) {
  return runs.map((run) => run.text).join("");
}

/** Breaks a line that is wider than the terminal at the last space that fits. */
function wrapRuns(runs, cols) {
  const text = lineText(runs).trimEnd();
  if (text.length <= cols) {
    return [runs];
  }
  const space = text.lastIndexOf(" ", cols);
  const cut = space > 0 ? space + 1 : cols;
  const head = [];
  const tail = [];
  let column = 0;
  for (const run of runs) {
    const at = Math.max(0, cut - column);
    if (at > 0) {
      head.push({ ...run, text: run.text.slice(0, at) });
    }
    if (at < run.text.length) {
      tail.push({ ...run, text: run.text.slice(at) });
    }
    column += run.text.length;
  }
  return [head, ...wrapRuns(tail, cols)];
}

function escapeXml(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function renderRuns(runs, y) {
  let column = 0;
  const parts = [];
  for (const run of runs) {
    const text = run.text;
    if (text.trim().length > 0) {
      const attrs = [`x="${(PAD_X + column * CHAR_WIDTH).toFixed(1)}"`];
      if (run.fg) {
        attrs.push(`fill="${run.fg}"`);
      }
      if (run.bold) {
        attrs.push(`font-weight="700"`);
      }
      if (run.dim) {
        attrs.push(`opacity="0.65"`);
      }
      // Leading spaces become an x offset so runs stay column-aligned.
      const leading = text.length - text.trimStart().length;
      if (leading > 0) {
        attrs[0] = `x="${(PAD_X + (column + leading) * CHAR_WIDTH).toFixed(1)}"`;
      }
      parts.push(`<tspan ${attrs.join(" ")}>${escapeXml(text.trimStart().trimEnd())}</tspan>`);
    }
    column += text.length;
  }
  return parts.length > 0 ? `<text y="${y}">${parts.join("")}</text>` : "";
}

function pct(time, total) {
  return `${((time / total) * 100).toFixed(3)}%`;
}

// Builds a timeline from scripted steps.
//   { type: "prompt", text }       typed command line, then its output
//   { output }                     ANSI text printed after the prompt
//   { type: "comment", text }      a dim "# ..." line that appears at once
export function buildTimeline(steps, options = {}) {
  const typeMs = options.typeMs ?? 38;
  const maxTypingMs = options.maxTypingMs ?? 1700;
  const lineMs = options.lineMs ?? 28;
  const defaultHoldMs = options.holdMs ?? 1300;

  const lines = [];
  const typing = [];
  let time = options.startDelayMs ?? 500;

  for (const step of steps) {
    if (step.type === "comment") {
      lines.push({ runs: [{ text: step.text, fg: THEME.comment }], at: time });
      time += step.holdMs ?? 700;
      continue;
    }

    const promptRuns = [{ text: "$ ", fg: THEME.prompt, bold: true }, { text: step.text, fg: THEME.foreground }];
    const lineIndex = lines.length;
    lines.push({ runs: promptRuns, at: time });
    const charMs = Math.min(typeMs, maxTypingMs / Math.max(step.text.length, 1));
    const typingMs = Math.round(charMs * step.text.length);
    typing.push({ lineIndex, start: time + 250, end: time + 250 + typingMs, chars: step.text.length });
    time += 250 + typingMs + 350;

    const outputLines = parseAnsiLines(step.output ?? "").flatMap((runs) => wrapRuns(runs, options.cols ?? Infinity));
    for (const runs of outputLines) {
      lines.push({ runs, at: time });
      time += lineMs;
    }
    if (outputLines.length > 0) {
      lines.push({ runs: [], at: time });
    }
    time += step.holdMs ?? defaultHoldMs;
  }

  const finalPrompt = lines.length;
  lines.push({ runs: [{ text: "$ ", fg: THEME.prompt, bold: true }], at: time });
  typing.push({ lineIndex: finalPrompt, start: time, end: time, chars: 0, idle: true });
  const total = time + (options.endHoldMs ?? 3500);
  return { lines, typing, total };
}

export function renderSvg(timeline, { cols, rows, title }) {
  const { lines, typing, total } = timeline;
  const width = Math.round(cols * CHAR_WIDTH + PAD_X * 2);
  const viewHeight = Math.round(rows * LINE_HEIGHT + PAD_Y * 2);
  const height = CHROME_HEIGHT + viewHeight;
  const duration = `${(total / 1000).toFixed(2)}s`;
  const stepEnd = "animation-timing-function:steps(1,end)";

  const css = [];
  const body = [];

  // Line reveal: group lines that appear at the same moment.
  const revealClasses = new Map();
  lines.forEach((line, index) => {
    const key = line.at;
    if (!revealClasses.has(key)) {
      const name = `r${revealClasses.size}`;
      revealClasses.set(key, name);
      css.push(`@keyframes ${name}{0%{opacity:0;${stepEnd}}${pct(line.at, total)}{opacity:1;${stepEnd}}100%{opacity:1}}`);
      css.push(`.${name}{animation:${name} ${duration} infinite}`);
    }
    line.className = revealClasses.get(key);
    line.y = PAD_Y + index * LINE_HEIGHT + LINE_HEIGHT * 0.75;
    line.index = index;
  });

  // Scrolling: keep the newest revealed line inside the viewport.
  const scrollFrames = [];
  let offset = 0;
  for (const line of lines) {
    const needed = Math.max(0, line.index - rows + 1);
    if (needed > offset) {
      offset = needed;
      scrollFrames.push({ at: line.at, offset });
    }
  }
  if (scrollFrames.length > 0) {
    const frames = [`0%{transform:translateY(0);${stepEnd}}`];
    for (const frame of scrollFrames) {
      frames.push(`${pct(frame.at, total)}{transform:translateY(-${frame.offset * LINE_HEIGHT}px);${stepEnd}}`);
    }
    frames.push(`100%{transform:translateY(-${offset * LINE_HEIGHT}px)}`);
    css.push(`@keyframes scroll{${frames.join("")}}`);
    css.push(`.scroll{animation:scroll ${duration} infinite}`);
  }

  for (const line of lines) {
    const rendered = renderRuns(line.runs, line.y);
    if (rendered) {
      body.push(`<g class="${line.className}">${rendered}</g>`);
    }
  }

  // Typing covers and the cursor.
  typing.forEach((entry, index) => {
    const line = lines[entry.lineIndex];
    const startX = PAD_X + 2 * CHAR_WIDTH;
    const coverWidth = entry.chars * CHAR_WIDTH;
    const top = line.y - LINE_HEIGHT * 0.75;
    const name = `t${index}`;
    if (!entry.idle) {
      css.push(
        `@keyframes ${name}{0%{transform:translateX(0)}${pct(entry.start, total)}{transform:translateX(0);animation-timing-function:steps(${entry.chars},end)}${pct(entry.end, total)}{transform:translateX(${coverWidth.toFixed(1)}px)}100%{transform:translateX(${coverWidth.toFixed(1)}px)}}`
      );
      css.push(`.${name}{animation:${name} ${duration} infinite}`);
    }
    // The cursor is shown from the prompt's appearance until output starts.
    const nextLine = lines[entry.lineIndex + 1];
    const hideAt = entry.idle ? total : nextLine ? nextLine.at : total;
    const cursorName = `c${index}`;
    css.push(
      `@keyframes ${cursorName}{0%{opacity:0;${stepEnd}}${pct(line.at, total)}{opacity:1;${stepEnd}}${pct(Math.min(hideAt, total), total)}{opacity:0;${stepEnd}}100%{opacity:0}}`
    );
    css.push(`.${cursorName}{animation:${cursorName} ${duration} infinite}`);
    const cover = entry.idle
      ? ""
      : `<rect x="${startX.toFixed(1)}" y="${top.toFixed(1)}" width="${(coverWidth + CHAR_WIDTH * 2).toFixed(1)}" height="${LINE_HEIGHT}" fill="${THEME.background}"/>`;
    body.push(
      `<g class="${entry.idle ? "" : name}">${cover}<rect class="${cursorName}" x="${startX.toFixed(1)}" y="${(top + 2).toFixed(1)}" width="${(CHAR_WIDTH - 0.6).toFixed(1)}" height="${LINE_HEIGHT - 3}" fill="${THEME.cursor}"/></g>`
    );
  });

  const dots = [
    ["#ff5f57", 20],
    ["#febc2e", 40],
    ["#28c840", 60]
  ]
    .map(([fill, cx]) => `<circle cx="${cx}" cy="${CHROME_HEIGHT / 2}" r="6" fill="${fill}"/>`)
    .join("");

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(title)} terminal demo">`,
    `<style>text{font-family:ui-monospace,SFMono-Regular,"Cascadia Code",Menlo,Consolas,"Liberation Mono",monospace;font-size:${FONT_SIZE}px;fill:${THEME.foreground};white-space:pre}${css.join("")}</style>`,
    `<defs><clipPath id="view"><rect x="0" y="${CHROME_HEIGHT}" width="${width}" height="${viewHeight}"/></clipPath></defs>`,
    `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="10" fill="${THEME.background}" stroke="${THEME.border}"/>`,
    `<path d="M0.5 ${CHROME_HEIGHT}V10.5a10 10 0 0 1 10-10H${width - 10.5}a10 10 0 0 1 10 10V${CHROME_HEIGHT}Z" fill="${THEME.chrome}"/>`,
    `<line x1="0.5" y1="${CHROME_HEIGHT}" x2="${width - 0.5}" y2="${CHROME_HEIGHT}" stroke="${THEME.border}"/>`,
    dots,
    `<text x="${width / 2}" y="${CHROME_HEIGHT / 2 + 4.5}" text-anchor="middle" style="fill:${THEME.title};font-size:12.5px">${escapeXml(title)}</text>`,
    `<g clip-path="url(#view)"><g transform="translate(0 ${CHROME_HEIGHT})"><g class="scroll">${body.join("")}</g></g></g>`,
    `</svg>`,
    ""
  ].join("\n");
}
