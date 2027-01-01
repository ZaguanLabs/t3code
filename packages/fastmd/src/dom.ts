/**
 * Zero-dependency DOM & headless Virtual DOM patch appliers for fastmd's 6-op FMD1 protocol.
 */

import { BlockKind, OpKind, PatchSlot, forEachFmd1Op, type WirePatchOp } from "./wire.ts";

export interface DomApplierOptions {
  readonly onBeforeInsert?: (root: ParentNode, op: WirePatchOp) => void;
}

/** Browser DOM patch applier backed by a BlockId -> Element map. */
export class FastMdDomApplier {
  private readonly container: HTMLElement;
  private readonly blocks = new Map<number, HTMLElement>();
  private readonly tails = new Map<number, HTMLElement>();
  private readonly tpl: HTMLTemplateElement;
  private readonly onBeforeInsert?: ((root: ParentNode, op: WirePatchOp) => void) | undefined;

  constructor(container: HTMLElement, options: DomApplierOptions = {}) {
    this.container = container;
    this.tpl = container.ownerDocument.createElement("template");
    this.onBeforeInsert = options.onBeforeInsert;
  }

  applyWire(frame: Uint8Array): number {
    return forEachFmd1Op(frame, (kind, slot, blockKind, provisional, blockId, html) => {
      this.applyOp({ kind, slot, blockKind, provisional, blockId, html });
    });
  }

  applyOp(op: WirePatchOp): void {
    const { kind, slot, provisional, blockId, html } = op;
    switch (kind) {
      case OpKind.AppendBlock: {
        const el = this.parseSingleElement(html, op);
        if (!el) return;
        this.blocks.set(blockId, el);
        this.container.appendChild(el);
        break;
      }
      case OpKind.ReplaceBlock: {
        const el = this.parseSingleElement(html, op);
        if (!el) return;
        const prev = this.blocks.get(blockId);
        if (prev && prev.parentNode === this.container) {
          this.container.replaceChild(el, prev);
        } else {
          this.container.appendChild(el);
        }
        this.blocks.set(blockId, el);
        this.tails.delete(blockId);
        break;
      }
      case OpKind.AppendBlockContent: {
        const el = this.blocks.get(blockId);
        if (!el || !html) return;
        if (slot === PatchSlot.CodeBody) {
          const code = el.querySelector("code");
          if (!code) return;
          const frag = this.parseFragment(html, op);
          const tail = this.tails.get(blockId);
          if (tail && tail.parentNode === code) {
            code.insertBefore(frag, tail);
          } else {
            code.appendChild(frag);
          }
        } else if (slot === PatchSlot.TableBody) {
          let tbody = el.querySelector("tbody");
          if (!tbody) {
            tbody = this.container.ownerDocument.createElement("tbody");
            el.appendChild(tbody);
          }
          const rows = this.parseTableRows(html, op);
          for (const row of rows) {
            tbody.appendChild(row);
          }
        } else {
          const frag = this.parseFragment(html, op);
          el.appendChild(frag);
        }
        break;
      }
      case OpKind.ReplaceBlockTail: {
        const el = this.blocks.get(blockId);
        if (!el) return;
        const code = el.querySelector("code");
        if (!code) return;
        let tail = this.tails.get(blockId);
        if (!html) {
          if (tail) {
            tail.remove();
            this.tails.delete(blockId);
          }
          return;
        }
        if (!tail) {
          tail = this.container.ownerDocument.createElement("span");
          tail.setAttribute("data-fmd-tail", "true");
          code.appendChild(tail);
          this.tails.set(blockId, tail);
        }
        const frag = this.parseFragment(html, op);
        tail.replaceChildren(frag);
        break;
      }
      case OpKind.RemoveBlock: {
        const prev = this.blocks.get(blockId);
        if (prev) {
          prev.remove();
          this.blocks.delete(blockId);
        }
        this.tails.delete(blockId);
        break;
      }
      case OpKind.SealBlock: {
        const el = this.blocks.get(blockId);
        if (el && !provisional) {
          el.removeAttribute("data-fmd-provisional");
        }
        const tail = this.tails.get(blockId);
        if (tail && !tail.textContent) {
          tail.remove();
          this.tails.delete(blockId);
        }
        break;
      }
    }
  }

  finalizeInPlace(): void {
    for (const el of this.blocks.values()) {
      el.removeAttribute("data-fmd-provisional");
    }
    for (const [id, tail] of this.tails.entries()) {
      if (!tail.textContent) {
        tail.remove();
        this.tails.delete(id);
      }
    }
  }

  clear(): void {
    this.container.textContent = "";
    this.blocks.clear();
    this.tails.clear();
  }

  private parseFragment(html: string, op: WirePatchOp): DocumentFragment {
    this.tpl.innerHTML = html;
    const frag = this.tpl.content;
    if (this.onBeforeInsert) {
      this.onBeforeInsert(frag, op);
    }
    return frag;
  }

  private parseSingleElement(html: string, op: WirePatchOp): HTMLElement | null {
    const frag = this.parseFragment(html, op);
    return frag.firstElementChild as HTMLElement | null;
  }

  private parseTableRows(html: string, op: WirePatchOp): Element[] {
    this.tpl.innerHTML = `<table><tbody>${html}</tbody></table>`;
    const tbody = this.tpl.content.querySelector("tbody");
    if (!tbody) return [];
    if (this.onBeforeInsert) {
      this.onBeforeInsert(tbody, op);
    }
    return Array.from(tbody.children);
  }
}

/**
 * Headless/SSR Virtual DOM applier for incremental block HTML materialization.
 */
export class VirtualDomApplier {
  private order: number[] = [];
  private blocks = new Map<
    number,
    {
      kind: BlockKind;
      html: string;
      codeTail: string;
      tableExtraRows: string;
      sealed: boolean;
    }
  >();

  applyWire(frame: Uint8Array): number {
    return forEachFmd1Op(frame, (kind, slot, blockKind, _provisional, blockId, html) => {
      switch (kind) {
        case OpKind.AppendBlock:
        case OpKind.ReplaceBlock:
          if (!this.order.includes(blockId)) this.order.push(blockId);
          this.blocks.set(blockId, {
            kind: blockKind,
            html,
            codeTail: "",
            tableExtraRows: "",
            sealed: false,
          });
          break;
        case OpKind.AppendBlockContent: {
          const blk = this.blocks.get(blockId);
          if (!blk) break;
          if (slot === PatchSlot.CodeBody) {
            const suffix = "</code></pre>\n";
            const idx = blk.html.lastIndexOf(suffix);
            if (idx >= 0) {
              blk.html = blk.html.slice(0, idx) + html + suffix;
            }
          } else if (slot === PatchSlot.TableBody) {
            blk.tableExtraRows += html;
          } else {
            blk.html += html;
          }
          break;
        }
        case OpKind.ReplaceBlockTail: {
          const blk = this.blocks.get(blockId);
          if (blk) blk.codeTail = html;
          break;
        }
        case OpKind.RemoveBlock:
          this.order = this.order.filter((id) => id !== blockId);
          this.blocks.delete(blockId);
          break;
        case OpKind.SealBlock: {
          const blk = this.blocks.get(blockId);
          if (blk) blk.sealed = true;
          break;
        }
      }
    });
  }

  get blockOrder(): readonly number[] {
    return this.order;
  }

  blockHtml(blockId: number): string {
    const blk = this.blocks.get(blockId);
    if (!blk) return "";
    if (blk.kind === BlockKind.Table && blk.tableExtraRows.length > 0) {
      const tbodyEnd = "</tbody>\n</table>\n";
      const tblEnd = "</table>\n";
      if (blk.html.endsWith(tbodyEnd)) {
        return blk.html.slice(0, -tbodyEnd.length) + blk.tableExtraRows + tbodyEnd;
      }
      if (blk.html.endsWith(tblEnd)) {
        return blk.html.slice(0, -tblEnd.length) + "<tbody>\n" + blk.tableExtraRows + tbodyEnd;
      }
    }
    if (blk.kind === BlockKind.FencedCode && blk.codeTail.length > 0) {
      const suffix = "</code></pre>\n";
      if (blk.html.endsWith(suffix)) {
        return blk.html.slice(0, -suffix.length) + blk.codeTail + suffix;
      }
    }
    return blk.html;
  }

  materialize(): string {
    let out = "";
    for (const id of this.order) {
      out += this.blockHtml(id);
    }
    return out;
  }
}
