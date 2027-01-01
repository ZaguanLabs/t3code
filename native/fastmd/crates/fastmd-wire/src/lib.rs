#![cfg_attr(not(feature = "std"), no_std)]
#![deny(unsafe_code)]

//! Zero-copy little-endian flat binary wire protocol (`FMD1`) for `fastmd` FFI and WASM bindings.
//!
//! Layout (4-byte aligned, little-endian):
//! - `WireHeader` (16 bytes): magic `"FMD1"`, version `u16`, flags `u16`, `op_count: u32`, `payload_offset: u32`
//! - `WirePatchOp[op_count]` (24 bytes each): `op_kind: u8`, `slot: u8`, `block_kind: u8`, `op_flags: u8`,
//!   `block_id: u32`, `payload_offset: u32`, `payload_len: u32`, `meta: u64`
//! - Payload slab: contiguous UTF-8 byte slab containing all patch HTML/ANSI strings.

extern crate alloc;

use alloc::vec::Vec;
use fastmd_core::BlockId;
use fastmd_html::{HtmlPatchBatch, HtmlPatchOpKind, PatchSlot};

pub const WIRE_MAGIC: [u8; 4] = *b"FMD1";
pub const WIRE_VERSION: u16 = 1;
pub const HEADER_SIZE: usize = 16;
pub const OP_SIZE: usize = 24;

pub const OP_FLAG_PROVISIONAL: u8 = 1 << 0;

/// Encode an `HtmlPatchBatch` into `out` (reusing its allocation) in `FMD1` binary format.
pub fn encode_html_batch(batch: &HtmlPatchBatch, out: &mut Vec<u8>) {
    out.clear();
    let op_count = batch.ops.len() as u32;
    let payload_offset = (HEADER_SIZE + batch.ops.len() * OP_SIZE) as u32;
    let total_len = payload_offset as usize + batch.payload.len();
    out.reserve(total_len);

    // WireHeader (16 bytes)
    out.extend_from_slice(&WIRE_MAGIC);
    out.extend_from_slice(&WIRE_VERSION.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // flags
    out.extend_from_slice(&op_count.to_le_bytes());
    out.extend_from_slice(&payload_offset.to_le_bytes());

    // WirePatchOp array (24 bytes each)
    for op in &batch.ops {
        let op_flags = if op.provisional { OP_FLAG_PROVISIONAL } else { 0 };
        let plen = op.html_range.end - op.html_range.start;
        out.push(op.kind as u8);
        out.push(op.slot as u8);
        out.push(op.block_kind as u8);
        out.push(op_flags);
        out.extend_from_slice(&op.block_id.0.to_le_bytes());
        out.extend_from_slice(&op.html_range.start.to_le_bytes());
        out.extend_from_slice(&plen.to_le_bytes());
        out.extend_from_slice(&0u64.to_le_bytes()); // reserved meta
    }

    // Payload slab
    out.extend_from_slice(batch.payload.as_bytes());
}

#[derive(Copy, Clone, Eq, PartialEq, Debug)]
pub struct DecodedOp<'a> {
    pub kind: HtmlPatchOpKind,
    pub slot: PatchSlot,
    pub block_kind_raw: u8,
    pub provisional: bool,
    pub block_id: BlockId,
    pub payload: &'a str,
}

/// Zero-copy reader over an `FMD1` binary wire buffer.
#[derive(Copy, Clone, Debug)]
pub struct WireReader<'a> {
    buf: &'a [u8],
    op_count: u32,
    payload_offset: usize,
}

impl<'a> WireReader<'a> {
    pub fn parse(buf: &'a [u8]) -> Option<Self> {
        if buf.len() < HEADER_SIZE || buf[0..4] != WIRE_MAGIC {
            return None;
        }
        let version = u16::from_le_bytes([buf[4], buf[5]]);
        if version != WIRE_VERSION {
            return None;
        }
        let op_count = u32::from_le_bytes([buf[8], buf[9], buf[10], buf[11]]);
        let payload_offset = u32::from_le_bytes([buf[12], buf[13], buf[14], buf[15]]) as usize;
        let expected_ops_end = HEADER_SIZE.checked_add((op_count as usize).checked_mul(OP_SIZE)?)?;
        if payload_offset < expected_ops_end || payload_offset > buf.len() {
            return None;
        }
        Some(Self {
            buf,
            op_count,
            payload_offset,
        })
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.op_count as usize
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.op_count == 0
    }

    pub fn get(&self, index: usize) -> Option<DecodedOp<'a>> {
        if index >= self.op_count as usize {
            return None;
        }
        let off = HEADER_SIZE + index * OP_SIZE;
        let b = &self.buf[off..off + OP_SIZE];
        let kind = match b[0] {
            0 => HtmlPatchOpKind::AppendBlock,
            1 => HtmlPatchOpKind::ReplaceBlock,
            2 => HtmlPatchOpKind::AppendBlockContent,
            3 => HtmlPatchOpKind::ReplaceBlockTail,
            4 => HtmlPatchOpKind::RemoveBlock,
            5 => HtmlPatchOpKind::SealBlock,
            _ => return None,
        };
        let slot = match b[1] {
            0 => PatchSlot::None,
            1 => PatchSlot::CodeBody,
            2 => PatchSlot::TableBody,
            3 => PatchSlot::ListItems,
            4 => PatchSlot::SemanticBody,
            _ => return None,
        };
        let block_kind_raw = b[2];
        let provisional = (b[3] & OP_FLAG_PROVISIONAL) != 0;
        let block_id = BlockId(u32::from_le_bytes([b[4], b[5], b[6], b[7]]));
        let p_off = u32::from_le_bytes([b[8], b[9], b[10], b[11]]) as usize;
        let p_len = u32::from_le_bytes([b[12], b[13], b[14], b[15]]) as usize;
        let start = self.payload_offset.checked_add(p_off)?;
        let end = start.checked_add(p_len)?;
        if end > self.buf.len() {
            return None;
        }
        let payload = core::str::from_utf8(&self.buf[start..end]).ok()?;
        Some(DecodedOp {
            kind,
            slot,
            block_kind_raw,
            provisional,
            block_id,
            payload,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use fastmd_core::{Options, Preset};
    use fastmd_html::HtmlSession;

    #[test]
    fn wire_roundtrip_zero_copy() {
        let mut sess = HtmlSession::new(Options::from_preset(Preset::Ai));
        let b1 = sess.push_str("# Hello **fastmd**\n\n```rust\nfn main() {}\n```\n");
        let mut wire = Vec::new();
        encode_html_batch(&b1, &mut wire);

        let reader = WireReader::parse(&wire).expect("valid FMD1 wire");
        assert_eq!(reader.len(), b1.ops.len());
        for (i, orig) in b1.ops.iter().enumerate() {
            let dec = reader.get(i).unwrap();
            assert_eq!(dec.kind, orig.kind);
            assert_eq!(dec.slot, orig.slot);
            assert_eq!(dec.block_id, orig.block_id);
            assert_eq!(dec.provisional, orig.provisional);
            assert_eq!(dec.payload, b1.html_for(orig));
        }
    }
}
