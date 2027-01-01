/**
 * Zero-copy FMD1 binary patch protocol decoder for fastmd.
 *
 * Reads fixed 16-byte WireHeader + 24-byte WirePatchOp entries directly over a
 * Uint8Array / WASM linear memory view via DataView + a single reused TextDecoder.
 */

export const WIRE_MAGIC = 0x31444d46; // "FMD1" little-endian
export const WIRE_VERSION = 1;
export const HEADER_SIZE = 16;
export const OP_SIZE = 24;

export const OpKind = {
  AppendBlock: 0,
  ReplaceBlock: 1,
  AppendBlockContent: 2,
  ReplaceBlockTail: 3,
  RemoveBlock: 4,
  SealBlock: 5,
} as const;
export type OpKind = (typeof OpKind)[keyof typeof OpKind];

export const PatchSlot = {
  None: 0,
  CodeBody: 1,
  TableBody: 2,
  ListItems: 3,
  SemanticBody: 4,
} as const;
export type PatchSlot = (typeof PatchSlot)[keyof typeof PatchSlot];

export const BlockKind = {
  Paragraph: 0,
  Heading: 1,
  ThematicBreak: 2,
  FencedCode: 3,
  IndentedCode: 4,
  HtmlBlock: 5,
  BlockQuote: 6,
  List: 7,
  ListItem: 8,
  Table: 9,
  MathBlock: 10,
  Alert: 11,
  SemanticBlock: 12,
  FootnoteDef: 13,
  LinkRefDef: 14,
  Directive: 15,
} as const;
export type BlockKind = (typeof BlockKind)[keyof typeof BlockKind];

export interface WirePatchOp {
  readonly kind: OpKind;
  readonly slot: PatchSlot;
  readonly blockKind: BlockKind;
  readonly provisional: boolean;
  readonly blockId: number;
  readonly html: string;
}

const textDecoder = new TextDecoder("utf-8");

/**
 * Zero-allocation streaming visitor over an FMD1 binary frame.
 * Ideal for WASM linear memory views: avoids allocating an intermediate array.
 */
export function forEachFmd1Op(
  bytes: Uint8Array,
  visitor: (
    kind: OpKind,
    slot: PatchSlot,
    blockKind: BlockKind,
    provisional: boolean,
    blockId: number,
    html: string,
  ) => void,
): number {
  if (bytes.byteLength < HEADER_SIZE) {
    return 0;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== WIRE_MAGIC) {
    throw new Error("Invalid FMD1 wire magic");
  }
  const version = view.getUint16(4, true);
  if (version !== WIRE_VERSION) {
    throw new Error(`Unsupported FMD1 wire version: ${version}`);
  }
  const opCount = view.getUint32(8, true);
  const payloadOffset = view.getUint32(12, true);

  for (let i = 0; i < opCount; i++) {
    const off = HEADER_SIZE + i * OP_SIZE;
    const kind = view.getUint8(off) as OpKind;
    const slot = view.getUint8(off + 1) as PatchSlot;
    const blockKind = view.getUint8(off + 2) as BlockKind;
    const flags = view.getUint8(off + 3);
    const provisional = (flags & 1) !== 0;
    const blockId = view.getUint32(off + 4, true);
    const pOff = view.getUint32(off + 8, true);
    const pLen = view.getUint32(off + 12, true);

    const html =
      pLen === 0
        ? ""
        : textDecoder.decode(bytes.subarray(payloadOffset + pOff, payloadOffset + pOff + pLen));
    visitor(kind, slot, blockKind, provisional, blockId, html);
  }
  return opCount;
}

/** Decode an FMD1 binary frame into an array of WirePatchOp objects. */
export function decodeFmd1(bytes: Uint8Array): WirePatchOp[] {
  const ops: WirePatchOp[] = [];
  forEachFmd1Op(bytes, (kind, slot, blockKind, provisional, blockId, html) => {
    ops.push({ kind, slot, blockKind, provisional, blockId, html });
  });
  return ops;
}
