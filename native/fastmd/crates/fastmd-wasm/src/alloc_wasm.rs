//! Ultra-lean zero-dependency coalescing free-list + bump allocator for `wasm32` `#![no_std]`.
//!
//! Replaces `std`'s ~15–20 KB `dlmalloc` + allocator glue with a ~600-byte allocator supporting:
//! - Arbitrary power-of-two alignments
//! - Immediate forward & backward coalescing on `dealloc`
//! - Bump-frontier tail reclamation (LIFO scratch allocations return directly to the bump pointer)
//! - Zero-copy in-place `realloc` (both within slack and at the bump frontier)
//!
//! The core `FreeListHeap` logic is target-independent so it is exhaustively stress-tested
//! under native `cargo test -p fastmd-wasm`.

use core::alloc::Layout;
use core::mem::{align_of, size_of};
use core::ptr::{self, null_mut};

/// Header stored immediately before every allocated user pointer.
#[repr(C)]
struct AllocHdr {
    /// Raw chunk base address owned by the heap.
    base: usize,
    /// Total byte size of the raw chunk starting at `base`.
    size: usize,
}

/// Intrusive node stored at the start of every free block (address-ordered singly-linked list).
#[repr(C)]
struct FreeNode {
    size: usize,
    next: *mut FreeNode,
}

const UNIT: usize = size_of::<AllocHdr>();
const MIN_BLOCK: usize = UNIT * 2;
#[cfg(all(target_arch = "wasm32", not(test)))]
const WASM_PAGE_SIZE: usize = 65_536;

const _: () = {
    assert!(UNIT.is_power_of_two());
    assert!(align_of::<AllocHdr>() <= UNIT);
    assert!(size_of::<FreeNode>() <= MIN_BLOCK);
    assert!(align_of::<FreeNode>() <= UNIT);
};

#[inline]
const fn align_up(val: usize, align: usize) -> usize {
    let mask = align - 1;
    (val + mask) & !mask
}

/// Core single-threaded coalescing free-list + bump heap.
pub(crate) struct FreeListHeap {
    head: *mut FreeNode,
    bump_cur: usize,
    bump_end: usize,
}

impl FreeListHeap {
    pub(crate) const fn new() -> Self {
        Self {
            head: null_mut(),
            bump_cur: 0,
            bump_end: 0,
        }
    }

    /// Allocate a block satisfying `layout`, calling `grow(min_bytes)` if more backing memory is needed.
    /// `grow` returns `Some((base_addr, byte_len))` where `base_addr` is `UNIT`-aligned and `byte_len >= min_bytes`.
    pub(crate) unsafe fn alloc_with<F>(&mut self, layout: Layout, grow: F) -> *mut u8
    where
        F: FnOnce(usize) -> Option<(usize, usize)>,
    {
        let req_size = layout.size();
        if req_size == 0 {
            return layout.align() as *mut u8;
        }
        let align = layout.align().max(UNIT);
        // Raw chunk needs room for `AllocHdr` + alignment padding up to `align` + `req_size`.
        let overhead = if align <= UNIT { UNIT } else { align };
        let Some(raw_need) = req_size.checked_add(overhead) else {
            return null_mut();
        };
        let need = align_up(raw_need, UNIT).max(MIN_BLOCK);
        if need < raw_need {
            return null_mut();
        }

        // 1. First-fit scan in address-ordered free list.
        let mut prev: *mut FreeNode = null_mut();
        let mut cur = self.head;
        while !cur.is_null() {
            let c_size = unsafe { (*cur).size };
            let c_next = unsafe { (*cur).next };
            if c_size >= need {
                let (chunk_addr, chunk_size) = if c_size - need >= MIN_BLOCK {
                    let rem_addr = (cur as usize) + need;
                    let rem = rem_addr as *mut FreeNode;
                    unsafe {
                        (*rem).size = c_size - need;
                        (*rem).next = c_next;
                    }
                    if prev.is_null() {
                        self.head = rem;
                    } else {
                        unsafe { (*prev).next = rem };
                    }
                    (cur as usize, need)
                } else {
                    if prev.is_null() {
                        self.head = c_next;
                    } else {
                        unsafe { (*prev).next = c_next };
                    }
                    (cur as usize, c_size)
                };
                return unsafe { Self::finish_alloc(chunk_addr, chunk_size, align, req_size) };
            }
            prev = cur;
            cur = c_next;
        }

        // 2. Bump-allocate from frontier, growing backing memory if necessary.
        if self.bump_end.saturating_sub(self.bump_cur) < need {
            let Some((new_base, new_len)) = grow(need) else {
                return null_mut();
            };
            if new_base == self.bump_end && self.bump_end != 0 {
                self.bump_end += new_len;
            } else {
                // Return any leftover tail of the previous region to the free list.
                let leftover = self.bump_end.saturating_sub(self.bump_cur);
                if leftover >= MIN_BLOCK && self.bump_cur != 0 {
                    unsafe { self.insert_free(self.bump_cur, leftover, false) };
                }
                self.bump_cur = align_up(new_base, UNIT);
                let end = new_base + new_len;
                self.bump_end = end & !(UNIT - 1);
            }
            if self.bump_end.saturating_sub(self.bump_cur) < need {
                return null_mut();
            }
        }

        let chunk_addr = self.bump_cur;
        self.bump_cur += need;
        unsafe { Self::finish_alloc(chunk_addr, need, align, req_size) }
    }

    #[inline]
    unsafe fn finish_alloc(
        chunk_addr: usize,
        chunk_size: usize,
        align: usize,
        req_size: usize,
    ) -> *mut u8 {
        let user_addr = align_up(chunk_addr + UNIT, align);
        debug_assert!(user_addr + req_size <= chunk_addr + chunk_size);
        let hdr_ptr = (user_addr - UNIT) as *mut AllocHdr;
        unsafe {
            ptr::write(
                hdr_ptr,
                AllocHdr {
                    base: chunk_addr,
                    size: chunk_size,
                },
            );
        }
        user_addr as *mut u8
    }

    /// Free a block previously returned by `alloc_with` / `realloc_with`.
    pub(crate) unsafe fn dealloc(&mut self, ptr: *mut u8, layout: Layout) {
        if ptr.is_null() || layout.size() == 0 {
            return;
        }
        let hdr = unsafe { ptr::read((ptr as usize - UNIT) as *const AllocHdr) };
        unsafe { self.insert_free(hdr.base, hdr.size, true) };
    }

    /// Insert `[addr .. addr + size]` into the address-ordered free list with full
    /// forward/backward coalescing and optional bump-frontier tail reclamation.
    unsafe fn insert_free(&mut self, mut addr: usize, mut size: usize, reclaim_tail: bool) {
        // Fast path: block sits right at the bump frontier and has no preceding free block touching it.
        let mut prev: *mut FreeNode = null_mut();
        let mut cur = self.head;
        while !cur.is_null() && (cur as usize) < addr {
            prev = cur;
            cur = unsafe { (*cur).next };
        }

        // Forward coalesce with `cur`
        let next = if !cur.is_null() && addr + size == (cur as usize) {
            size += unsafe { (*cur).size };
            unsafe { (*cur).next }
        } else {
            cur
        };

        // Backward coalesce with `prev`
        if !prev.is_null() && (prev as usize) + unsafe { (*prev).size } == addr {
            addr = prev as usize;
            size += unsafe { (*prev).size };
            if reclaim_tail && next.is_null() && addr + size == self.bump_cur {
                // Reclaim coalesced tail block directly into bump frontier!
                self.bump_cur = addr;
                // Unlink `prev`
                unsafe { self.unlink_node(prev) };
            } else {
                unsafe {
                    (*prev).size = size;
                    (*prev).next = next;
                }
            }
            return;
        }

        // Tail reclamation if this block touches `bump_cur`
        if reclaim_tail && next.is_null() && addr + size == self.bump_cur {
            self.bump_cur = addr;
            return;
        }

        let node = addr as *mut FreeNode;
        unsafe {
            (*node).size = size;
            (*node).next = next;
        }
        if prev.is_null() {
            self.head = node;
        } else {
            unsafe { (*prev).next = node };
        }
    }

    unsafe fn unlink_node(&mut self, target: *mut FreeNode) {
        if self.head == target {
            self.head = unsafe { (*target).next };
            return;
        }
        let mut cur = self.head;
        while !cur.is_null() {
            let nxt = unsafe { (*cur).next };
            if nxt == target {
                unsafe { (*cur).next = (*target).next };
                return;
            }
            cur = nxt;
        }
    }

    /// Reallocate a block in-place whenever possible (slack or bump-frontier extension).
    pub(crate) unsafe fn realloc_with<F>(
        &mut self,
        ptr: *mut u8,
        layout: Layout,
        new_size: usize,
        grow: F,
    ) -> *mut u8
    where
        F: FnOnce(usize) -> Option<(usize, usize)>,
    {
        if new_size == 0 {
            unsafe { self.dealloc(ptr, layout) };
            return layout.align() as *mut u8;
        }
        if ptr.is_null() || layout.size() == 0 {
            let Ok(new_layout) = Layout::from_size_align(new_size, layout.align()) else {
                return null_mut();
            };
            return unsafe { self.alloc_with(new_layout, grow) };
        }

        let hdr_ptr = (ptr as usize - UNIT) as *mut AllocHdr;
        let hdr = unsafe { ptr::read(hdr_ptr) };
        let avail = (hdr.base + hdr.size) - (ptr as usize);

        // Fast path 1: existing chunk already has enough bytes!
        if new_size <= avail {
            return ptr;
        }

        // Fast path 2: chunk sits right at the bump frontier and frontier has room!
        if hdr.base + hdr.size == self.bump_cur {
            let extra = align_up(new_size - avail, UNIT);
            if self.bump_end.saturating_sub(self.bump_cur) >= extra {
                self.bump_cur += extra;
                unsafe {
                    (*hdr_ptr).size = hdr.size + extra;
                }
                return ptr;
            }
        }

        // General path: allocate, copy, free old block.
        let Ok(new_layout) = Layout::from_size_align(new_size, layout.align()) else {
            return null_mut();
        };
        let new_ptr = unsafe { self.alloc_with(new_layout, grow) };
        if !new_ptr.is_null() {
            let copy_len = layout.size().min(new_size);
            unsafe {
                ptr::copy_nonoverlapping(ptr, new_ptr, copy_len);
                self.dealloc(ptr, layout);
            }
        }
        new_ptr
    }
}

#[cfg(all(target_arch = "wasm32", not(test)))]
mod wasm_global {
    use super::*;
    use core::alloc::GlobalAlloc;
    use core::cell::UnsafeCell;

    struct WasmHeapCell(UnsafeCell<FreeListHeap>);
    // SAFETY: `wasm32` without atomics is strictly single-threaded.
    unsafe impl Sync for WasmHeapCell {}

    static HEAP: WasmHeapCell = WasmHeapCell(UnsafeCell::new(FreeListHeap::new()));

    #[inline]
    fn grow_wasm_memory(min_bytes: usize) -> Option<(usize, usize)> {
        // Grow by at least 2 pages (128 KB) or enough pages for `min_bytes` to amortize syscalls.
        let pages = min_bytes.div_ceil(WASM_PAGE_SIZE).max(2);
        let prev_pages = core::arch::wasm32::memory_grow::<0>(pages);
        if prev_pages == usize::MAX {
            // Retry with exact minimal pages if over-allocation hit the linear-memory cap.
            let min_pages = min_bytes.div_ceil(WASM_PAGE_SIZE).max(1);
            if min_pages < pages {
                let retry = core::arch::wasm32::memory_grow::<0>(min_pages);
                if retry != usize::MAX {
                    return Some((retry * WASM_PAGE_SIZE, min_pages * WASM_PAGE_SIZE));
                }
            }
            return None;
        }
        Some((prev_pages * WASM_PAGE_SIZE, pages * WASM_PAGE_SIZE))
    }

    pub struct WasmAlloc;

    unsafe impl GlobalAlloc for WasmAlloc {
        #[inline]
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            unsafe { (*HEAP.0.get()).alloc_with(layout, grow_wasm_memory) }
        }

        #[inline]
        unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
            unsafe { (*HEAP.0.get()).dealloc(ptr, layout) }
        }

        #[inline]
        unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
            unsafe { (*HEAP.0.get()).realloc_with(ptr, layout, new_size, grow_wasm_memory) }
        }
    }

    #[global_allocator]
    static GLOBAL_ALLOC: WasmAlloc = WasmAlloc;
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::vec;
    use alloc::vec::Vec;

    struct MockArena {
        buf: Vec<u64>,
        cursor: usize,
    }

    impl MockArena {
        fn new(bytes: usize) -> Self {
            Self {
                buf: vec![0u64; bytes.div_ceil(8)],
                cursor: 0,
            }
        }

        fn grow(&mut self, min_bytes: usize) -> Option<(usize, usize)> {
            let chunk = min_bytes.max(4096);
            let total = self.buf.len() * 8;
            let align_chunk = align_up(chunk, 16);
            if self.cursor + align_chunk > total {
                return None;
            }
            let base = (self.buf.as_mut_ptr() as usize) + self.cursor;
            self.cursor += align_chunk;
            Some((base, align_chunk))
        }
    }

    #[test]
    fn free_list_heap_alignment_coalescing_realloc_and_stress() {
        let mut arena = MockArena::new(1024 * 1024);
        let mut heap = FreeListHeap::new();

        // 1. Test alignments 1..=256 and exact byte preservation
        let mut blocks: Vec<(*mut u8, Layout, u8)> = Vec::new();
        for (idx, &align) in [1usize, 2, 4, 8, 16, 32, 64, 128, 256].iter().enumerate() {
            let size = 13 + idx * 37;
            let layout = Layout::from_size_align(size, align).unwrap();
            let ptr = unsafe { heap.alloc_with(layout, |n| arena.grow(n)) };
            assert!(!ptr.is_null());
            assert_eq!((ptr as usize) % align, 0, "misaligned for align={align}");
            let fill = (idx as u8).wrapping_add(1);
            unsafe { ptr::write_bytes(ptr, fill, size) };
            blocks.push((ptr, layout, fill));
        }

        // Verify contents untouched across allocations
        for &(ptr, layout, fill) in &blocks {
            let slice = unsafe { core::slice::from_raw_parts(ptr, layout.size()) };
            assert!(slice.iter().all(|&b| b == fill));
        }

        // 2. Free odd blocks then even blocks to test both forward & backward coalescing + tail reclamation
        let mut kept = Vec::new();
        for (i, item) in blocks.into_iter().enumerate() {
            if i % 2 == 1 {
                unsafe { heap.dealloc(item.0, item.1) };
            } else {
                kept.push(item);
            }
        }
        for (ptr, layout, fill) in kept {
            let slice = unsafe { core::slice::from_raw_parts(ptr, layout.size()) };
            assert!(slice.iter().all(|&b| b == fill));
            unsafe { heap.dealloc(ptr, layout) };
        }
        // After freeing all blocks, free list must be completely empty (reclaimed to bump_cur)!
        assert!(
            heap.head.is_null(),
            "expected all coalesced blocks to reclaim to bump frontier"
        );

        // 3. Test in-place realloc at bump frontier + general realloc
        let mut layout = Layout::from_size_align(32, 8).unwrap();
        let mut p = unsafe { heap.alloc_with(layout, |n| arena.grow(n)) };
        assert!(!p.is_null());
        unsafe {
            for i in 0..32u8 {
                *p.add(i as usize) = i;
            }
        }
        let p_grown = unsafe { heap.realloc_with(p, layout, 256, |n| arena.grow(n)) };
        assert_eq!(p_grown, p, "bump-frontier realloc should grow in place");
        unsafe {
            for i in 0..32u8 {
                assert_eq!(*p_grown.add(i as usize), i);
            }
        }
        p = p_grown;
        layout = Layout::from_size_align(256, 8).unwrap();

        // Allocate a barrier after `p` so next realloc must relocate
        let barrier_layout = Layout::from_size_align(64, 8).unwrap();
        let barrier = unsafe { heap.alloc_with(barrier_layout, |n| arena.grow(n)) };
        let p_reloc = unsafe { heap.realloc_with(p, layout, 1024, |n| arena.grow(n)) };
        assert!(!p_reloc.is_null());
        assert_ne!(p_reloc, p);
        unsafe {
            for i in 0..32u8 {
                assert_eq!(*p_reloc.add(i as usize), i);
            }
            heap.dealloc(barrier, barrier_layout);
            heap.dealloc(p_reloc, Layout::from_size_align(1024, 8).unwrap());
        }
        assert!(heap.head.is_null());

        // 4. Deterministic pseudo-random churn stress loop (2,000 ops)
        let mut rng: u64 = 0x9E37_79B9_7F4A_7C15;
        let mut live: Vec<(*mut u8, Layout, u8)> = Vec::new();
        for step in 0..2_000u32 {
            rng ^= rng << 13;
            rng ^= rng >> 7;
            rng ^= rng << 17;
            if live.len() < 48 && (rng & 3) != 0 {
                let sz = ((rng >> 8) % 2048) as usize + 1;
                let align = 1usize << ((rng >> 20) % 6); // 1..=32
                let lay = Layout::from_size_align(sz, align).unwrap();
                let ptr = unsafe { heap.alloc_with(lay, |n| arena.grow(n)) };
                assert!(!ptr.is_null(), "OOM at step {step}");
                assert_eq!((ptr as usize) % align, 0);
                let tag = (step & 0xFF) as u8;
                unsafe { ptr::write_bytes(ptr, tag, sz) };
                live.push((ptr, lay, tag));
            } else if !live.is_empty() {
                let idx = ((rng >> 12) as usize) % live.len();
                let (ptr, lay, tag) = live.swap_remove(idx);
                let sl = unsafe { core::slice::from_raw_parts(ptr, lay.size()) };
                assert!(sl.iter().all(|&b| b == tag), "corruption detected at step {step}");
                if (rng & 7) == 0 {
                    // Realloc instead of free
                    let new_sz = ((rng >> 24) % 2048) as usize + 1;
                    let new_ptr = unsafe { heap.realloc_with(ptr, lay, new_sz, |n| arena.grow(n)) };
                    assert!(!new_ptr.is_null());
                    let check_len = lay.size().min(new_sz);
                    let nsl = unsafe { core::slice::from_raw_parts(new_ptr, check_len) };
                    assert!(nsl.iter().all(|&b| b == tag));
                    unsafe { ptr::write_bytes(new_ptr, tag, new_sz) };
                    live.push((
                        new_ptr,
                        Layout::from_size_align(new_sz, lay.align()).unwrap(),
                        tag,
                    ));
                } else {
                    unsafe { heap.dealloc(ptr, lay) };
                }
            }
        }
        for (ptr, lay, tag) in live {
            let sl = unsafe { core::slice::from_raw_parts(ptr, lay.size()) };
            assert!(sl.iter().all(|&b| b == tag));
            unsafe { heap.dealloc(ptr, lay) };
        }
        assert!(heap.head.is_null(), "expected full reclamation after stress loop");
    }
}
