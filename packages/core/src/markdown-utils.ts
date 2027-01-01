export interface ActiveCodeFence {
  char: "`" | "~";
  length: number;
}

export interface FenceTransition {
  /** Whether this line itself is an opening or closing fence delimiter line. */
  isFenceLine: boolean;
  /** Whether this line is inside a fenced code block (including fence lines). */
  inFence: boolean;
  /** Active fence state to pass when processing the next line. */
  nextFence: ActiveCodeFence | null;
}

const OPENING_FENCE_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const CLOSING_FENCE_RE = /^\s{0,3}(`{3,}|~{3,})\s*$/;

/**
 * Advance CommonMark fenced code block state by one line.
 * - Opening fence: 0–3 leading spaces followed by >= 3 backticks or tildes.
 *   Backtick info strings may not contain backticks (so ```inline``` text
 *   never opens a fence).
 * - Closing fence: 0–3 leading spaces followed by at least as many of the same
 *   fence character and optional trailing whitespace only (so a 3-backtick inner
 *   fence inside a 4-backtick outer fence never closes the outer fence).
 */
export function advanceCodeFenceState(
  line: string,
  activeFence: ActiveCodeFence | null,
): FenceTransition {
  if (activeFence === null) {
    const openMatch = line.match(OPENING_FENCE_RE);
    if (openMatch) {
      const marker = openMatch[1]!;
      const info = openMatch[2] ?? "";
      const char = marker[0] as "`" | "~";
      if (char === "`" && info.includes("`")) {
        return { isFenceLine: false, inFence: false, nextFence: null };
      }
      return {
        isFenceLine: true,
        inFence: true,
        nextFence: { char, length: marker.length },
      };
    }
    return { isFenceLine: false, inFence: false, nextFence: null };
  }

  const closeMatch = line.match(CLOSING_FENCE_RE);
  if (closeMatch) {
    const marker = closeMatch[1]!;
    if (marker[0] === activeFence.char && marker.length >= activeFence.length) {
      return { isFenceLine: true, inFence: true, nextFence: null };
    }
  }

  return { isFenceLine: false, inFence: true, nextFence: activeFence };
}

/**
 * Replace CommonMark inline backtick code spans with spaces (preserving newlines),
 * so markdown link matchers ignore links inside inline code while keeping links
 * whose labels contain inline code (e.g. ``[`foo`](./bar.md)``) intact.
 */
export function stripInlineCodeSpans(content: string): string {
  let out = "";
  let i = 0;
  const len = content.length;

  while (i < len) {
    if (content[i] !== "`") {
      out += content[i];
      i++;
      continue;
    }

    let openEnd = i;
    while (openEnd < len && content[openEnd] === "`") {
      openEnd++;
    }
    const tickCount = openEnd - i;

    let j = openEnd;
    let foundClose = -1;
    while (j < len) {
      if (content[j] === "\n" && content[j + 1] === "\n") {
        break;
      }
      if (content[j] === "`") {
        let closeEnd = j;
        while (closeEnd < len && content[closeEnd] === "`") {
          closeEnd++;
        }
        if (closeEnd - j === tickCount) {
          foundClose = closeEnd;
          break;
        }
        j = closeEnd;
        continue;
      }
      j++;
    }

    if (foundClose !== -1) {
      for (let k = i; k < foundClose; k++) {
        out += content[k] === "\n" ? "\n" : " ";
      }
      i = foundClose;
    } else {
      out += content.slice(i, openEnd);
      i = openEnd;
    }
  }

  return out;
}
