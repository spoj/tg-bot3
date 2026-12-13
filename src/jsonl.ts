import { closeSync, fstatSync, openSync, readSync } from "node:fs";

// Snapshot the length once and stop at the first match. An unterminated tail
// may still be in flight. Split on bytes so a UTF-8 character can span blocks.
export function* newestLines(path: string): Generator<string> {
  const fd = openSync(path, "r");
  try {
    let end = fstatSync(fd).size;
    let terminated = false;
    const fragments: Buffer[] = [];
    while (end > 0) {
      const block = Buffer.allocUnsafe(Math.min(64 * 1024, end));
      end -= block.length;
      for (let offset = 0; offset < block.length;) {
        const n = readSync(fd, block, offset, block.length - offset, end + offset);
        if (!n) return; // The file was truncated underneath us.
        offset += n;
      }
      let right = block.length;
      while (right > 0) {
        const nl = block.lastIndexOf(10, right - 1);
        if (terminated) {
          const part = block.subarray(nl + 1, right);
          if (nl < 0 && end > 0) {
            fragments.push(part);
          } else {
            const row = fragments.length ? Buffer.concat([...fragments, part].reverse()) : part;
            fragments.length = 0;
            if (row.length) yield row.toString("utf8");
          }
        }
        if (nl >= 0) terminated = true;
        right = nl;
      }
    }
  } finally {
    closeSync(fd);
  }
}
