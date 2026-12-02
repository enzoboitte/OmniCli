/**
 * LibreChat agents wrap documents in `:::artifact{identifier="…" type="…" title="…"}` … `:::`
 * blocks meant for its web side panel. The terminal shows them as plain markdown instead:
 * the title in bold, the content as markdown or a code block, without the directive lines.
 */
export class ArtifactFilter {
  private partial = "";
  /** Part of the current line already passed through. */
  private lineOpen = false;
  private state: "normal" | "opened" | "inside" = "normal";
  private markdown = false;
  /** A bare closing fence, dropped if the artifact ends right after it. */
  private heldFence: string | undefined;

  push(text: string): string {
    let out = "";
    let rest = text;
    while (rest.length > 0) {
      const newline = rest.indexOf("\n");
      if (this.lineOpen) {
        if (newline < 0) return out + rest;
        out += rest.slice(0, newline + 1);
        rest = rest.slice(newline + 1);
        this.lineOpen = false;
        continue;
      }
      if (newline < 0) {
        this.partial += rest;
        if (!this.mayBeDirective(this.partial)) {
          out += this.releaseHeld() + this.partial;
          this.partial = "";
          this.lineOpen = true;
        }
        return out;
      }
      const line = this.partial + rest.slice(0, newline);
      this.partial = "";
      rest = rest.slice(newline + 1);
      out += this.line(line);
    }
    return out;
  }

  /** The text still held at the end of a reply. */
  flush(): string {
    // The closing `:::` usually ends the reply without a trailing newline.
    const last = this.partial === "" ? "" : this.line(this.partial);
    const out = this.releaseHeld() + last.replace(/\n$/, "");
    this.partial = "";
    this.lineOpen = false;
    this.state = "normal";
    return out;
  }

  private mayBeDirective(partial: string): boolean {
    const start = partial.trimStart();
    return start === "" || start.startsWith(":") || start.startsWith("`");
  }

  private releaseHeld(): string {
    const held = this.heldFence;
    this.heldFence = undefined;
    return held === undefined ? "" : `${held}\n`;
  }

  private line(line: string): string {
    const trimmed = line.trim();
    if (this.state === "normal") {
      const open = /^:::artifact\{(.*)\}$/.exec(trimmed);
      if (!open) return `${line}\n`;
      const attrs = open[1] ?? "";
      const title = /title="([^"]*)"/.exec(attrs)?.[1]?.trim();
      const type = /type="([^"]*)"/.exec(attrs)?.[1] ?? "";
      this.markdown = /markdown|text\/plain/i.test(type);
      this.state = "opened";
      return title ? `**${title}**\n\n` : "";
    }
    if (this.state === "opened") {
      this.state = "inside";
      if (trimmed.startsWith("```") && this.markdown) return "";
      if (trimmed.startsWith("```")) return `${line}\n`;
    }
    if (/^:::$/.test(trimmed)) {
      this.state = "normal";
      const held = this.heldFence;
      this.heldFence = undefined;
      // A code artifact keeps its closing fence; a markdown one never showed its opening one.
      return held !== undefined && !this.markdown ? `${held}\n` : "";
    }
    const released = this.releaseHeld();
    if (trimmed === "```") {
      this.heldFence = line;
      return released;
    }
    return `${released}${line}\n`;
  }
}
