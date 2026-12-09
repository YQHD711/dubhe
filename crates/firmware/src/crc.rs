//! AP_Math 的 crc32（初值 0、不取反、表驱动反射多项式 0xEDB88320）。
//!
//! **为什么不用 crc32fast**：协议校验的是飞控算出来的那个值，
//! 飞控侧是 `AP_Math/crc.cpp` 的 `crc32_small()`：
//!
//! ```text
//! crc = table[(crc ^ byte) & 0xFF] ^ (crc >> 8)   // 初值 0
//! ```
//!
//! 它与 `crc32fast` 的差别只有两处：初值（0 vs 0xFFFFFFFF）和末尾取反。
//! 用错了不会报错，只会得到一个「看起来像 CRC」的错误数字 —— 所以这里自己实现，
//! 并用 uploader.py 的表逐项断言（见 tests）。

use std::sync::OnceLock;

fn table() -> &'static [u32; 256] {
    static T: OnceLock<[u32; 256]> = OnceLock::new();
    T.get_or_init(|| {
        let mut t = [0u32; 256];
        let mut i = 0usize;
        while i < 256 {
            let mut c = i as u32;
            let mut k = 0;
            while k < 8 {
                c = if c & 1 != 0 {
                    0xEDB8_8320 ^ (c >> 1)
                } else {
                    c >> 1
                };
                k += 1;
            }
            t[i] = c;
            i += 1;
        }
        t
    })
}

/// 累进 CRC。与飞控逐字节一致。
pub fn crc32(data: &[u8], state: u32) -> u32 {
    let t = table();
    let mut s = state;
    for &b in data {
        s = t[((s ^ b as u32) & 0xFF) as usize] ^ (s >> 8);
    }
    s
}

/// 整片 flash 的 CRC：镜像先用 0xFF 补到 `flash_size`（4 字节对齐），再算 CRC。
///
/// 补的是 **flash 总大小**而不是镜像长度：擦除后的 flash 是 0xFF，
/// 所以飞控算 CRC 时把没写到的部分也算进去了。uploader.py 的 `firmware.crc(padlen)`
/// 就是这个语义；按镜像长度算会得到一个永远不会匹配的值。
pub fn flash_crc(image: &[u8], flash_size: u32) -> u32 {
    let mut s = crc32(image, 0);
    let target = flash_size as usize;
    let mut at = image.len();
    // 以 4 字节为单位补，和 bootloader 的读法一致（uploader.py: range(len, padlen-1, 4)）
    while at < target {
        s = crc32(&[0xFF; 4], s);
        at += 4;
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    /// uploader.py 的 crctab 前 8 项。表生成器写错时这里立刻炸。
    #[test]
    fn table_head_matches_uploader_py() {
        let t = table();
        let want = [
            0x0000_0000u32,
            0x7707_3096,
            0xEE0E_612C,
            0x9909_51BA,
            0x076D_C419,
            0x706A_F48F,
            0xE963_A535,
            0x9E64_95A3,
        ];
        assert_eq!(&t[..8], &want[..]);
    }

    /// 已知向量：空输入 state=0 就是 0；这与 crc32fast 不同（它给 0xFFFFFFFF→0）。
    #[test]
    fn empty_is_zero_not_all_ones() {
        assert_eq!(crc32(&[], 0), 0);
    }

    /// uploader.py 里 crc 的语义：逐字节累进，与分片调用等价。
    #[test]
    fn incremental_equals_oneshot() {
        let data: Vec<u8> = (0..=255u8).collect();
        let one = crc32(&data, 0);
        let mut two = 0;
        for c in data.chunks(37) {
            two = crc32(c, two);
        }
        assert_eq!(one, two);
    }

    /// 补 0xFF 到整片 flash：长度刚好 4 的倍数时不多补一块。
    #[test]
    fn flash_crc_pads_to_flash_size_in_words() {
        let image = vec![0x11u8; 8];
        // 8 字节镜像 + flash 16 字节 → 再补 8 字节 0xFF
        let mut a = crc32(&image, 0);
        a = crc32(&[0xFF; 4], a);
        a = crc32(&[0xFF; 4], a);
        assert_eq!(flash_crc(&image, 16), a);
        // flash 大小与镜像相同 → 一点不补
        assert_eq!(flash_crc(&image, 8), crc32(&image, 0));
    }
}
