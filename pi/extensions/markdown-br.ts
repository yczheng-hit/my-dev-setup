/**
 * Render HTML `<br>` / `<br/>` / `<br />` inside Markdown (especially GFM table cells
 * commonly emitted by Gemini models) as real line breaks instead of literal `<br>` text.
 *
 * Zero host-file modifications: patches `Markdown.prototype.renderInlineTokens` at runtime
 * on both the imported `@earendil-works/pi-tui` class and the live bundled `Markdown` class
 * discovered from Pi's TUI tree, with clean teardown on `session_shutdown`.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Markdown, type Component } from "@earendil-works/pi-tui";

type AnyObject = Record<string | symbol, any>;

const WIDGET_ID = "markdown-br-hook";
const PATCHED = Symbol.for("pi-markdown-br.patched");
const BR_HTML_RE = /^\s*<br\s*\/?>\s*$/i;

const EMPTY_COMPONENT: Component = {
  render: () => [],
  invalidate: () => {},
};

/**
 * Convert inline `{ type: "html", raw: "<br>" }` tokens into `{ type: "br", raw: "\n" }`
 * while leaving code blocks and inline codespans (`` `<br>` ``) untouched.
 * Also trims a single leading space on the immediately following text token so
 * `foo <br> bar` starts `bar` flush with column 0 inside table cells.
 */
export function normalizeBrTokens(tokens: readonly any[]): any[] {
  if (!Array.isArray(tokens) || tokens.length === 0) return tokens as any[];
  let changed = false;
  const out: any[] = [];
  let trimNextLeadingSpace = false;

  for (const token of tokens) {
    if (token && token.type === "html" && typeof token.raw === "string" && BR_HTML_RE.test(token.raw)) {
      changed = true;
      out.push({ type: "br", raw: "\n" });
      trimNextLeadingSpace = true;
      continue;
    }

    if (trimNextLeadingSpace) {
      trimNextLeadingSpace = false;
      if (token && token.type === "text" && typeof token.text === "string" && /^[ \t]+/.test(token.text)) {
        changed = true;
        out.push({
          ...token,
          text: token.text.replace(/^[ \t]+/, ""),
          ...(Array.isArray(token.tokens) ? { tokens: normalizeBrTokens(token.tokens) } : {}),
        });
        continue;
      }
    }

    if (token && Array.isArray(token.tokens) && token.tokens.length > 0) {
      const nested = normalizeBrTokens(token.tokens);
      if (nested !== token.tokens) {
        changed = true;
        out.push({ ...token, tokens: nested });
        continue;
      }
    }

    out.push(token);
  }

  return changed ? out : (tokens as any[]);
}

export function patchMarkdownPrototype(
  proto: AnyObject | undefined,
  restoreFns: Array<() => void>,
): boolean {
  if (!proto || typeof proto.renderInlineTokens !== "function" || proto[PATCHED]) {
    return false;
  }
  const original = proto.renderInlineTokens;
  const wrapped = function (this: AnyObject, tokens: readonly any[], styleContext: unknown) {
    return original.call(this, normalizeBrTokens(tokens), styleContext);
  };
  proto[PATCHED] = true;
  proto.renderInlineTokens = wrapped;
  restoreFns.push(() => {
    if (proto.renderInlineTokens === wrapped) proto.renderInlineTokens = original;
    delete proto[PATCHED];
  });
  return true;
}

function walkComponentTree(root: unknown, visit: (node: AnyObject) => void): void {
  const seen = new WeakSet<object>();
  const stack: Array<{ node: unknown; depth: number }> = [{ node: root, depth: 0 }];
  while (stack.length > 0) {
    const item = stack.pop()!;
    const node = item.node;
    if (!node || typeof node !== "object" || item.depth > 20 || seen.has(node)) continue;
    seen.add(node);
    const obj = node as AnyObject;
    visit(obj);
    const nextDepth = item.depth + 1;
    for (const key of ["children", "layoutRoot", "root", "content", "component", "chatContainer", "documentContainer", "screen"]) {
      const val = obj[key];
      if (!val || typeof val !== "object") continue;
      if (Array.isArray(val)) {
        for (const child of val) stack.push({ node: child, depth: nextDepth });
      } else {
        stack.push({ node: val, depth: nextDepth });
      }
    }
  }
}

export default function markdownBrExtension(pi: ExtensionAPI): void {
  const restoreFns: Array<() => void> = [];
  let liveTui: AnyObject | undefined;
  let bundledPatched = false;

  // 1. Patch imported @earendil-works/pi-tui Markdown immediately (SDK / extensions / tests).
  patchMarkdownPrototype(Markdown?.prototype as unknown as AnyObject, restoreFns);

  // 2. Discover & patch the live bundled Markdown class inside Pi's TUI tree.
  function scanAndPatchLiveTui(): void {
    if (!liveTui) return;
    let newlyPatched = false;
    const mountedMarkdowns: AnyObject[] = [];
    walkComponentTree(liveTui, (obj) => {
      if (typeof obj.renderInlineTokens === "function" && typeof obj.renderTable === "function") {
        mountedMarkdowns.push(obj);
        const proto = Object.getPrototypeOf(obj);
        if (patchMarkdownPrototype(proto, restoreFns)) {
          newlyPatched = true;
          bundledPatched = true;
        }
      }
    });
    if (newlyPatched) {
      for (const md of mountedMarkdowns) {
        try {
          md.invalidate?.();
        } catch {}
      }
      try {
        liveTui.requestRender?.();
      } catch {}
    }
  }

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    ctx.ui.setWidget(WIDGET_ID, (tui) => {
      liveTui = tui as unknown as AnyObject;
      scanAndPatchLiveTui();
      return EMPTY_COMPONENT;
    });
  });

  // If the session started empty (no Markdown components mounted yet), catch the first one
  // as soon as assistant messages begin streaming or finish.
  for (const ev of ["message_start", "message_update", "turn_end", "agent_settled"] as const) {
    pi.on(ev, () => {
      if (!bundledPatched) scanAndPatchLiveTui();
    });
  }

  pi.on("session_shutdown", (_event, ctx) => {
    if (ctx.mode === "tui" && ctx.hasUI) {
      ctx.ui.setWidget(WIDGET_ID, undefined);
    }
    while (restoreFns.length > 0) {
      try {
        restoreFns.pop()?.();
      } catch {}
    }
    liveTui = undefined;
    bundledPatched = false;
  });
}
