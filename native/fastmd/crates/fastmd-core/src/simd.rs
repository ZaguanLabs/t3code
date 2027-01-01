//! Encapsulated SIMD byte scanners with scalar/SWAR fallback.
//!
//! This module is the ONLY place in `fastmd-core` where `unsafe` code is permitted,
//! strictly limited to audited SIMD intrinsics verified against scalar reference parity tests.

#[allow(unsafe_code)]
mod imp {
    /// Find the first occurrence of `needle` in `haystack`.
    #[inline]
    pub fn find_byte(haystack: &[u8], needle: u8) -> Option<usize> {
        #[cfg(all(target_arch = "x86_64", feature = "std"))]
        {
            if std::arch::is_x86_feature_detected!("avx2") && haystack.len() >= 32 {
                // SAFETY: AVX2 availability was checked at runtime above.
                return unsafe { find_byte_avx2(haystack, needle) };
            }
        }

        #[cfg(target_arch = "x86_64")]
        {
            if haystack.len() >= 16 {
                // SAFETY: SSE2 is guaranteed on all x86_64 targets.
                return unsafe { find_byte_sse2(haystack, needle) };
            }
        }

        #[cfg(target_arch = "aarch64")]
        {
            if haystack.len() >= 16 {
                // SAFETY: NEON is guaranteed on all aarch64 targets.
                return unsafe { find_byte_neon(haystack, needle) };
            }
        }

        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            if haystack.len() >= 16 {
                // SAFETY: simd128 target feature is enabled at compile time.
                return unsafe { find_byte_wasm128(haystack, needle) };
            }
        }

        find_byte_swar(haystack, needle)
    }

    /// Find the first byte that requires HTML escaping (`&`, `<`, `>`, `"`).
    #[inline]
    pub fn find_html_escape(haystack: &[u8]) -> Option<usize> {
        #[cfg(all(target_arch = "x86_64", feature = "std"))]
        {
            if std::arch::is_x86_feature_detected!("avx2") && haystack.len() >= 32 {
                // SAFETY: AVX2 availability was checked at runtime above.
                return unsafe { find_html_escape_avx2(haystack) };
            }
        }

        #[cfg(target_arch = "x86_64")]
        {
            if haystack.len() >= 16 {
                // SAFETY: SSE2 is guaranteed on all x86_64 targets.
                return unsafe { find_html_escape_sse2(haystack) };
            }
        }

        #[cfg(target_arch = "aarch64")]
        {
            if haystack.len() >= 16 {
                // SAFETY: NEON is guaranteed on all aarch64 targets.
                return unsafe { find_html_escape_neon(haystack) };
            }
        }

        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            if haystack.len() >= 16 {
                // SAFETY: simd128 target feature is enabled at compile time.
                return unsafe { find_html_escape_wasm128(haystack) };
            }
        }

        find_html_escape_swar(haystack)
    }

    /// Fast 4x unrolled lookup-table scanner for inline Markdown triggers.
    #[inline]
    pub fn find_any_lut(haystack: &[u8], lut: &[u8; 256]) -> Option<usize> {
        find_any_lut_mask(haystack, lut, 0xFF)
    }

    /// Fast 4x unrolled bitmask lookup-table scanner (`(lut[b] & mask) != 0`).
    #[inline]
    pub fn find_any_lut_mask(haystack: &[u8], lut: &[u8; 256], mask: u8) -> Option<usize> {
        let len = haystack.len();
        let mut i = 0;
        while i + 4 <= len {
            let b0 = lut[haystack[i] as usize] & mask;
            let b1 = lut[haystack[i + 1] as usize] & mask;
            let b2 = lut[haystack[i + 2] as usize] & mask;
            let b3 = lut[haystack[i + 3] as usize] & mask;
            if (b0 | b1 | b2 | b3) != 0 {
                if b0 != 0 {
                    return Some(i);
                }
                if b1 != 0 {
                    return Some(i + 1);
                }
                if b2 != 0 {
                    return Some(i + 2);
                }
                return Some(i + 3);
            }
            i += 4;
        }
        while i < len {
            if (lut[haystack[i] as usize] & mask) != 0 {
                return Some(i);
            }
            i += 1;
        }
        None
    }

    /// Portable 64-bit SWAR fallback for `find_byte`.
    #[inline]
    pub fn find_byte_swar(haystack: &[u8], needle: u8) -> Option<usize> {
        let len = haystack.len();
        let mut i = 0;
        let repeat = u64::from_ne_bytes([needle; 8]);
        const LO: u64 = 0x0101_0101_0101_0101;
        const HI: u64 = 0x8080_8080_8080_8080;

        while i + 8 <= len {
            let chunk = u64::from_ne_bytes([
                haystack[i],
                haystack[i + 1],
                haystack[i + 2],
                haystack[i + 3],
                haystack[i + 4],
                haystack[i + 5],
                haystack[i + 6],
                haystack[i + 7],
            ]);
            let x = chunk ^ repeat;
            let has_zero = x.wrapping_sub(LO) & !x & HI;
            if has_zero != 0 {
                #[cfg(target_endian = "little")]
                let offset = (has_zero.trailing_zeros() >> 3) as usize;
                #[cfg(target_endian = "big")]
                let offset = (has_zero.leading_zeros() >> 3) as usize;
                return Some(i + offset);
            }
            i += 8;
        }

        while i < len {
            if haystack[i] == needle {
                return Some(i);
            }
            i += 1;
        }
        None
    }

    /// Portable 64-bit SWAR scanner for HTML escape characters (`&`, `<`, `>`, `"`).
    /// Scans 8 bytes per iteration on targets without SIMD (including baseline `wasm32`).
    #[inline]
    pub fn find_html_escape_swar(haystack: &[u8]) -> Option<usize> {
        const LO: u64 = 0x0101_0101_0101_0101;
        const HI: u64 = 0x8080_8080_8080_8080;
        const V_AMP: u64 = u64::from_ne_bytes([b'&'; 8]);
        const V_LT: u64 = u64::from_ne_bytes([b'<'; 8]);
        const V_GT: u64 = u64::from_ne_bytes([b'>'; 8]);
        const V_QUOT: u64 = u64::from_ne_bytes([b'"'; 8]);

        let len = haystack.len();
        let mut i = 0;
        while i + 8 <= len {
            let chunk = u64::from_ne_bytes([
                haystack[i],
                haystack[i + 1],
                haystack[i + 2],
                haystack[i + 3],
                haystack[i + 4],
                haystack[i + 5],
                haystack[i + 6],
                haystack[i + 7],
            ]);
            let x1 = chunk ^ V_AMP;
            let x2 = chunk ^ V_LT;
            let x3 = chunk ^ V_GT;
            let x4 = chunk ^ V_QUOT;
            let has_zero = ((x1.wrapping_sub(LO) & !x1)
                | (x2.wrapping_sub(LO) & !x2)
                | (x3.wrapping_sub(LO) & !x3)
                | (x4.wrapping_sub(LO) & !x4))
                & HI;
            if has_zero != 0 {
                #[cfg(target_endian = "little")]
                let offset = (has_zero.trailing_zeros() >> 3) as usize;
                #[cfg(target_endian = "big")]
                let offset = (has_zero.leading_zeros() >> 3) as usize;
                return Some(i + offset);
            }
            i += 8;
        }
        find_html_escape_scalar(&haystack[i..]).map(|off| i + off)
    }

    #[inline]
    pub fn find_html_escape_scalar(haystack: &[u8]) -> Option<usize> {
        for (i, &b) in haystack.iter().enumerate() {
            if matches!(b, b'&' | b'<' | b'>' | b'"') {
                return Some(i);
            }
        }
        None
    }

    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "sse2")]
    unsafe fn find_byte_sse2(haystack: &[u8], needle: u8) -> Option<usize> {
        use core::arch::x86_64::*;
        let len = haystack.len();
        let ptr = haystack.as_ptr();
        let vneedle = _mm_set1_epi8(needle as i8);
        let mut i = 0;

        while i + 16 <= len {
            let chunk = unsafe { _mm_loadu_si128(ptr.add(i) as *const __m128i) };
            let cmp = _mm_cmpeq_epi8(chunk, vneedle);
            let mask = _mm_movemask_epi8(cmp) as u32;
            if mask != 0 {
                return Some(i + mask.trailing_zeros() as usize);
            }
            i += 16;
        }

        while i < len {
            if unsafe { *ptr.add(i) } == needle {
                return Some(i);
            }
            i += 1;
        }
        None
    }

    #[cfg(all(target_arch = "x86_64", feature = "std"))]
    #[target_feature(enable = "avx2")]
    unsafe fn find_byte_avx2(haystack: &[u8], needle: u8) -> Option<usize> {
        use core::arch::x86_64::*;
        let len = haystack.len();
        let ptr = haystack.as_ptr();
        let vneedle = _mm256_set1_epi8(needle as i8);
        let mut i = 0;

        while i + 32 <= len {
            let chunk = unsafe { _mm256_loadu_si256(ptr.add(i) as *const __m256i) };
            let cmp = _mm256_cmpeq_epi8(chunk, vneedle);
            let mask = _mm256_movemask_epi8(cmp) as u32;
            if mask != 0 {
                return Some(i + mask.trailing_zeros() as usize);
            }
            i += 32;
        }

        if i + 16 <= len {
            let vneedle128 = _mm_set1_epi8(needle as i8);
            let chunk = unsafe { _mm_loadu_si128(ptr.add(i) as *const __m128i) };
            let cmp = _mm_cmpeq_epi8(chunk, vneedle128);
            let mask = _mm_movemask_epi8(cmp) as u32;
            if mask != 0 {
                return Some(i + mask.trailing_zeros() as usize);
            }
            i += 16;
        }

        while i < len {
            if unsafe { *ptr.add(i) } == needle {
                return Some(i);
            }
            i += 1;
        }
        None
    }

    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "sse2")]
    unsafe fn find_html_escape_sse2(haystack: &[u8]) -> Option<usize> {
        use core::arch::x86_64::*;
        let len = haystack.len();
        let ptr = haystack.as_ptr();
        let v_amp = _mm_set1_epi8(b'&' as i8);
        let v_lt = _mm_set1_epi8(b'<' as i8);
        let v_gt = _mm_set1_epi8(b'>' as i8);
        let v_quot = _mm_set1_epi8(b'"' as i8);
        let mut i = 0;

        while i + 16 <= len {
            let c = unsafe { _mm_loadu_si128(ptr.add(i) as *const __m128i) };
            let m = _mm_or_si128(
                _mm_or_si128(_mm_cmpeq_epi8(c, v_amp), _mm_cmpeq_epi8(c, v_lt)),
                _mm_or_si128(_mm_cmpeq_epi8(c, v_gt), _mm_cmpeq_epi8(c, v_quot)),
            );
            let mask = _mm_movemask_epi8(m) as u32;
            if mask != 0 {
                return Some(i + mask.trailing_zeros() as usize);
            }
            i += 16;
        }

        find_html_escape_scalar(&haystack[i..]).map(|off| i + off)
    }

    #[cfg(all(target_arch = "x86_64", feature = "std"))]
    #[target_feature(enable = "avx2")]
    unsafe fn find_html_escape_avx2(haystack: &[u8]) -> Option<usize> {
        use core::arch::x86_64::*;
        let len = haystack.len();
        let ptr = haystack.as_ptr();
        let v_amp = _mm256_set1_epi8(b'&' as i8);
        let v_lt = _mm256_set1_epi8(b'<' as i8);
        let v_gt = _mm256_set1_epi8(b'>' as i8);
        let v_quot = _mm256_set1_epi8(b'"' as i8);
        let mut i = 0;

        while i + 32 <= len {
            let c = unsafe { _mm256_loadu_si256(ptr.add(i) as *const __m256i) };
            let m = _mm256_or_si256(
                _mm256_or_si256(_mm256_cmpeq_epi8(c, v_amp), _mm256_cmpeq_epi8(c, v_lt)),
                _mm256_or_si256(_mm256_cmpeq_epi8(c, v_gt), _mm256_cmpeq_epi8(c, v_quot)),
            );
            let mask = _mm256_movemask_epi8(m) as u32;
            if mask != 0 {
                return Some(i + mask.trailing_zeros() as usize);
            }
            i += 32;
        }

        find_html_escape_scalar(&haystack[i..]).map(|off| i + off)
    }

    #[cfg(target_arch = "aarch64")]
    unsafe fn find_byte_neon(haystack: &[u8], needle: u8) -> Option<usize> {
        use core::arch::aarch64::*;
        let len = haystack.len();
        let ptr = haystack.as_ptr();
        let vneedle = vdupq_n_u8(needle);
        let mut i = 0;

        while i + 16 <= len {
            let chunk = unsafe { vld1q_u8(ptr.add(i)) };
            let cmp = vceqq_u8(chunk, vneedle);
            if vmaxvq_u8(cmp) != 0 {
                for j in 0..16 {
                    if unsafe { *ptr.add(i + j) } == needle {
                        return Some(i + j);
                    }
                }
            }
            i += 16;
        }
        while i < len {
            if unsafe { *ptr.add(i) } == needle {
                return Some(i);
            }
            i += 1;
        }
        None
    }

    #[cfg(target_arch = "aarch64")]
    unsafe fn find_html_escape_neon(haystack: &[u8]) -> Option<usize> {
        use core::arch::aarch64::*;
        let len = haystack.len();
        let ptr = haystack.as_ptr();
        let v_amp = vdupq_n_u8(b'&');
        let v_lt = vdupq_n_u8(b'<');
        let v_gt = vdupq_n_u8(b'>');
        let v_quot = vdupq_n_u8(b'"');
        let mut i = 0;

        while i + 16 <= len {
            let c = unsafe { vld1q_u8(ptr.add(i)) };
            let m = vorrq_u8(
                vorrq_u8(vceqq_u8(c, v_amp), vceqq_u8(c, v_lt)),
                vorrq_u8(vceqq_u8(c, v_gt), vceqq_u8(c, v_quot)),
            );
            if vmaxvq_u8(m) != 0 {
                return find_html_escape_scalar(&haystack[i..i + 16]).map(|off| i + off);
            }
            i += 16;
        }
        find_html_escape_scalar(&haystack[i..]).map(|off| i + off)
    }

    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    unsafe fn find_byte_wasm128(haystack: &[u8], needle: u8) -> Option<usize> {
        use core::arch::wasm32::*;
        let len = haystack.len();
        let ptr = haystack.as_ptr();
        let vneedle = u8x16_splat(needle);
        let mut i = 0;
        while i + 16 <= len {
            let c = unsafe { v128_load(ptr.add(i) as *const v128) };
            let mask = u8x16_bitmask(u8x16_eq(c, vneedle));
            if mask != 0 {
                return Some(i + mask.trailing_zeros() as usize);
            }
            i += 16;
        }
        while i < len {
            if unsafe { *ptr.add(i) } == needle {
                return Some(i);
            }
            i += 1;
        }
        None
    }

    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    unsafe fn find_html_escape_wasm128(haystack: &[u8]) -> Option<usize> {
        use core::arch::wasm32::*;
        let len = haystack.len();
        let ptr = haystack.as_ptr();
        let v_amp = u8x16_splat(b'&');
        let v_lt = u8x16_splat(b'<');
        let v_gt = u8x16_splat(b'>');
        let v_quot = u8x16_splat(b'"');
        let mut i = 0;
        while i + 16 <= len {
            let c = unsafe { v128_load(ptr.add(i) as *const v128) };
            let m = v128_or(
                v128_or(u8x16_eq(c, v_amp), u8x16_eq(c, v_lt)),
                v128_or(u8x16_eq(c, v_gt), u8x16_eq(c, v_quot)),
            );
            let mask = u8x16_bitmask(m);
            if mask != 0 {
                return Some(i + mask.trailing_zeros() as usize);
            }
            i += 16;
        }
        find_html_escape_scalar(&haystack[i..]).map(|off| i + off)
    }
}

pub use imp::{find_any_lut, find_any_lut_mask, find_byte, find_html_escape};

#[cfg(test)]
mod tests {
    use super::imp::{find_byte_swar, find_html_escape_scalar, find_html_escape_swar};
    use super::*;
    use alloc::vec;

    #[test]
    fn simd_find_byte_parity() {
        for len in 0..=130 {
            let mut buf = vec![b'a'; len];
            assert_eq!(find_byte(&buf, b'\n'), None);
            assert_eq!(find_byte_swar(&buf, b'\n'), None);
            for pos in 0..len {
                buf[pos] = b'\n';
                assert_eq!(find_byte(&buf, b'\n'), Some(pos), "len={len} pos={pos}");
                assert_eq!(find_byte_swar(&buf, b'\n'), Some(pos));
                buf[pos] = b'a';
            }
        }
    }

    #[test]
    fn simd_find_html_escape_parity() {
        for needle in [b'&', b'<', b'>', b'"'] {
            for len in 0..=130 {
                let mut buf = vec![b'x'; len];
                assert_eq!(find_html_escape(&buf), None);
                for pos in 0..len {
                    buf[pos] = needle;
                    assert_eq!(find_html_escape(&buf), find_html_escape_scalar(&buf));
                    assert_eq!(find_html_escape_swar(&buf), Some(pos));
                    assert_eq!(find_html_escape(&buf), Some(pos));
                    buf[pos] = b'x';
                }
            }
        }
    }
}
