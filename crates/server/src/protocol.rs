//! 数据帧编码。格式定义见 `proto/frames.md` §1 —— **改这里必须同时改契约与前端**。

use bytes::{BufMut, Bytes, BytesMut};

pub const MAGIC: u8 = 0x4E; // 'N'
pub const KIND_TELEMETRY: u8 = 0x01;
pub const HEADER_LEN: usize = 12;
pub const ENTRY_LEN: usize = 6;

/// 一条 entry：字段 id + 已归一的值。
#[derive(Debug, Clone, Copy)]
pub struct Entry {
    pub id: u16,
    pub value: f32,
}

/// 编码一个遥测数据帧。
///
/// 布局（小端）：
///
/// ```text
/// [0]    u8   MAGIC
/// [1]    u8   KIND
/// [2..4] u16  count
/// [4..8] u32  seq
/// [8..12] f32 t
/// [12..] (u16 id, f32 value) * count
/// ```
pub fn encode_telemetry(seq: u32, t: f32, entries: &[Entry]) -> Bytes {
    let cap = HEADER_LEN + ENTRY_LEN * entries.len();
    let mut buf = BytesMut::with_capacity(cap);
    buf.put_u8(MAGIC);
    buf.put_u8(KIND_TELEMETRY);
    buf.put_u16_le(entries.len() as u16);
    buf.put_u32_le(seq);
    buf.put_f32_le(t);
    for e in entries {
        buf.put_u16_le(e.id);
        buf.put_f32_le(e.value);
    }
    buf.freeze()
}

/// 从 dirty 位图展开 entries。调用方保证 `values` 有足够长度。
/// `mask` 是 **u128**：字段编号已到 71，u64 只到 63。
pub fn entries_from_mask(mask: u128, values: impl Fn(u16) -> f32, out: &mut Vec<Entry>) {
    out.clear();
    let mut m = mask;
    while m != 0 {
        let id = m.trailing_zeros() as u16;
        m &= m - 1;
        if id == 0 {
            continue; // 字段 0 不使用
        }
        out.push(Entry {
            id,
            value: values(id),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_layout_is_stable() {
        let bytes = encode_telemetry(
            7,
            1.5,
            &[
                Entry { id: 1, value: 0.25 },
                Entry {
                    id: 9,
                    value: 100.0,
                },
            ],
        );
        assert_eq!(bytes.len(), HEADER_LEN + 2 * ENTRY_LEN);
        assert_eq!(bytes[0], MAGIC);
        assert_eq!(bytes[1], KIND_TELEMETRY);
        assert_eq!(u16::from_le_bytes([bytes[2], bytes[3]]), 2);
        assert_eq!(
            u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]),
            7
        );
        assert!(
            (f32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) - 1.5).abs() < 1e-6
        );
        assert_eq!(u16::from_le_bytes([bytes[12], bytes[13]]), 1);
        assert!(
            (f32::from_le_bytes([bytes[14], bytes[15], bytes[16], bytes[17]]) - 0.25).abs() < 1e-6
        );
        assert_eq!(u16::from_le_bytes([bytes[18], bytes[19]]), 9);
    }

    #[test]
    fn mask_expands_in_ascending_order() {
        let mut out = Vec::new();
        entries_from_mask(0b1010, f32::from, &mut out);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].id, 1);
        assert_eq!(out[1].id, 3);
    }
}
