//! MAVLink Console：受控的命令入口（`SERIAL_CONTROL` #126）。
//!
//! ## 为什么要有白名单
//!
//! `SERIAL_CONTROL` 是**直通飞控 nsh/shell 的原始通道**，没有语义、没有回执、
//! 没有撤销。一条 `param set` 能改掉解锁检查，一条 `reboot` 能让飞机在空中重启，
//! 一条 `format` 能抹掉存储里的全部日志。它比参数写入危险得多 —— 参数写入至少
//! 有元数据能校验范围，这里什么都拦不住。
//!
//! 所以这个模块的定位是**守门人**，不是终端模拟器：命令先分类，只有三类判定
//! —— 直接放行 / 需要二次确认 / 直接拒绝 —— 而不存在「原样透传」的路径。
//!
//! ## 三档判定
//!
//! | 判定 | 典型命令 | 处理 |
//! |---|---|---|
//! | `Allow` | `status` / `param show` / `mission` / `dmesg` / `free` | 直接发 |
//! | `NeedConfirm` | `param set` / `reboot` / `erase` / `format` / `update` | 前端二次确认后带 `confirm` 再发 |
//! | `Deny` | 空命令 / 含 `;` `|` `&&` `>` `$(` / 超长 / 含控制字符 | 拒绝，说清原因 |
//!
//! 拒绝元字符不是洁癖：nsh 支持 `;` 串联，一条 `status; param set ARMING_CHECK 0`
//! 会绕过「按前缀判定」的整条逻辑。前缀判定 + 元字符拒绝必须同时成立才有意义。
//!
//! ## 分片
//!
//! `SERIAL_CONTROL` 每帧最多 70 字节，且要求**每帧带 `count`**（本帧有效字节数）。
//! 一条命令通常一帧就够，但 `param show *` 的输出是反方向，不在这里处理 ——
//! 输出按到达分片累积，`Console::on_rx` 负责拼回去。

use std::collections::VecDeque;

/// `SERIAL_CONTROL` 的 data 字段长度
pub const CHUNK: usize = 70;

/// 命令最大长度。nsh 的行缓冲是 128 字节左右，超了会被截断成半条命令 ——
/// 半条命令比没有命令更危险（`param set` 截断后可能变成别的参数名）。
pub const MAX_CMD: usize = 120;

/// 保留的输出字节数。够看几百行，又不至于把内存吃满。
pub const MAX_OUTPUT: usize = 32 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Allow,
    NeedConfirm,
    Deny,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decision {
    pub verdict: Verdict,
    /// 拒绝或需要确认时的原因，直接展示给用户
    pub reason: &'static str,
}

const OK: Decision = Decision {
    verdict: Verdict::Allow,
    reason: "",
};

fn deny(reason: &'static str) -> Decision {
    Decision {
        verdict: Verdict::Deny,
        reason,
    }
}

fn need_confirm(reason: &'static str) -> Decision {
    Decision {
        verdict: Verdict::NeedConfirm,
        reason,
    }
}

/// 只读、诊断类命令的前缀。**白名单而不是黑名单**：
/// 未知命令一律拒绝，新固件多出来的命令不会自动获得放行。
const ALLOW_PREFIX: &[&str] = &[
    "help",
    "status",
    "version",
    "param show",
    "param get",
    "param diff",
    "param list",
    "mission",
    "rally",
    "fence",
    "log",
    "dmesg",
    "free",
    "tasks",
    "top",
    "perf",
    "show",
    "ins",
    "ahrs",
    "ekf",
    "vibration",
    "battery",
    "gps",
    "motortest", // 需要 ! 参数，但飞控自身有解锁检查兜底；列在这里是因为排障离不开它
];

/// 会改状态、但属于常规操作的命令：要二次确认。
const CONFIRM_PREFIX: &[&str] = &[
    "param set",
    "param load",
    "param save",
    "param reset",
    "reboot",
    "bootloader",
    "erase",
    "format",
    "update",
    "fw_",
    "storage",
    "rm ",
    "cp ",
    "mv ",
    "mkdir",
    "script",
    "lua",
];

/// shell 元字符。nsh 用 `;` 串联命令，用 `>` 重定向到文件 ——
/// 任何一条都足以绕过前缀判定。
const META: &[&str] = &[";", "|", "&&", "||", ">", "<", "`", "$(", "${", "\n", "\r"];

/// 判定一条命令。`confirm` 为 true 表示用户已经在界面上确认过。
pub fn classify(cmd: &str, confirm: bool) -> Decision {
    let t = cmd.trim();
    if t.is_empty() {
        return deny("空命令");
    }
    if t.len() > MAX_CMD {
        return deny("命令过长，可能被 nsh 截断成半条");
    }
    // 控制字符（含 Tab）一律拒：Tab 在某些 shell 里是补全，会改变实际执行的命令。
    if t.chars().any(|c| c.is_control()) {
        return deny("命令含控制字符");
    }
    if META.iter().any(|m| t.contains(m)) {
        return deny("命令含 shell 元字符（; | > 等），不允许串联或重定向");
    }
    // 前缀判定前先归一化空白：`param   set` 与 `param set` 必须是同一个判定。
    let norm = t.split_whitespace().collect::<Vec<_>>().join(" ");

    // 危险命令优先判定：`param set` 同时命中 ALLOW 里的 `param show`？
    // 不会（前缀不同），但顺序上仍先查危险表，避免将来加白名单时踩到。
    if CONFIRM_PREFIX.iter().any(|p| norm.starts_with(p)) {
        return if confirm {
            OK
        } else {
            need_confirm("该命令会改变飞控状态，需要二次确认")
        };
    }
    if ALLOW_PREFIX
        .iter()
        .any(|p| norm == *p || norm.starts_with(&format!("{p} ")))
    {
        return OK;
    }
    deny("命令不在白名单内（本控制台只放行只读诊断命令）")
}

/// 一条待发送的命令被切成若干帧
pub fn chunks(cmd: &str) -> Vec<Vec<u8>> {
    let mut bytes = cmd.trim().as_bytes().to_vec();
    bytes.push(b'\n'); // nsh 需要行尾才执行
    bytes.chunks(CHUNK).map(|c| c.to_vec()).collect()
}

/// 控制台会话：发送队列 + 输出环形缓冲。
pub struct Console {
    /// 待发送字节（可能跨多条命令）
    pending: VecDeque<u8>,
    /// 收到的输出（已剥掉 CR 与不可打印字符）
    output: String,
    /// 因为超上限被丢掉的字节数，用来告诉用户"上面被截断了"
    dropped: usize,
    /// 已发送的命令条数（用于 UI 显示与"到底发出去没有"的判断）
    sent: u64,
    /// ANSI 转义序列的解析状态（0 正常 / 1 刚收到 ESC / 2 在 CSI 参数段）。
    /// 跨帧保持：输出是分片到达的，序列可能被切在帧边界上。
    esc: u8,
}

impl Console {
    pub fn new() -> Self {
        Self {
            pending: VecDeque::new(),
            output: String::new(),
            dropped: 0,
            sent: 0,
            esc: 0,
        }
    }

    /// 提交一条命令。判定在 `classify`，这里只做排队。
    pub fn submit(&mut self, cmd: &str, confirm: bool) -> Result<usize, &'static str> {
        let d = classify(cmd, confirm);
        if d.verdict == Verdict::Deny {
            return Err(d.reason);
        }
        if d.verdict == Verdict::NeedConfirm {
            return Err(d.reason);
        }
        let parts = chunks(cmd);
        for b in parts.iter().flatten() {
            self.pending.push_back(*b);
        }
        self.sent += 1;
        Ok(parts.len())
    }

    /// 取下一帧。返回 `(data, count)`，没有待发数据时返回 `None`。
    /// `count` 必须逐帧给出：飞控按它决定有效字节数，给错会发出半条命令。
    pub fn next_chunk(&mut self) -> Option<(Vec<u8>, u8)> {
        if self.pending.is_empty() {
            return None;
        }
        let n = CHUNK.min(self.pending.len());
        let data: Vec<u8> = (0..n).filter_map(|_| self.pending.pop_front()).collect();
        Some((data, n as u8))
    }

    pub fn has_pending(&self) -> bool {
        !self.pending.is_empty()
    }

    pub fn sent(&self) -> u64 {
        self.sent
    }

    /// 消化飞控回显的输出，返回本次新增的可打印文本。
    ///
    /// 剥掉 `\r`（nsh 用 `\r\n`，不剥会在界面上留下一堆空行）与不可打印字符
    /// （`\x1b[2J` 这类 ANSI 序列会把界面刷成空白）。
    pub fn on_rx(&mut self, data: &[u8]) -> String {
        let mut added = String::new();
        for &b in data {
            // 终端转义序列要整段跳过，不能只丢 ESC：`\x1b[2J` 丢掉 ESC 之后
            // 会留下 `[2J` 三个可打印字符，界面上就是一堆乱码。
            // CSI 序列以 ESC 开头、以 0x40..=0x7e 的终止字节结束。
            match self.esc {
                // 刚收到 ESC：`[` 表示 CSI 参数段开始，其它是单字符转义（ESC c 之类），直接吞掉
                1 => {
                    self.esc = if b == b'[' { 2 } else { 0 };
                    continue;
                }
                // CSI 参数段：终止字节是 0x40..=0x7e（`[2J` 的 `J`、`[1;31m` 的 `m`）
                2 => {
                    if (0x40..=0x7e).contains(&b) {
                        self.esc = 0;
                    }
                    continue;
                }
                _ => {}
            }
            if b == 0x1b {
                self.esc = 1;
                continue;
            }
            // 只收可打印 ASCII 与换行
            if b == b'\n' || (0x20..0x7f).contains(&b) {
                added.push(b as char);
            }
        }
        if added.is_empty() {
            return added;
        }
        self.output.push_str(&added);
        if self.output.len() > MAX_OUTPUT {
            // 保留尾部：用户关心的是刚发生的事，不是十分钟前的启动日志。
            let cut = self.output.len() - MAX_OUTPUT;
            let cut = (0..=cut)
                .rev()
                .find(|i| self.output.is_char_boundary(*i))
                .unwrap_or(0);
            self.output.drain(..cut);
            self.dropped += cut;
        }
        added
    }

    pub fn output(&self) -> &str {
        &self.output
    }

    pub fn dropped(&self) -> usize {
        self.dropped
    }

    pub fn clear(&mut self) {
        self.output.clear();
        self.dropped = 0;
    }

    /// 断开链路时调用：丢弃未发送的命令。
    ///
    /// **不清输出**：重连后用户还要看断之前飞控说了什么，那是排障的主要线索。
    pub fn on_link_down(&mut self) {
        self.pending.clear();
    }
}

impl Default for Console {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_only_commands_pass() {
        assert_eq!(classify("status", false).verdict, Verdict::Allow);
        assert_eq!(
            classify("param show ARMING_CHECK", false).verdict,
            Verdict::Allow
        );
        assert_eq!(classify("  dmesg  ", false).verdict, Verdict::Allow);
        assert_eq!(classify("mission", false).verdict, Verdict::Allow);
    }

    #[test]
    fn state_changing_commands_need_confirm() {
        let d = classify("param set ARMING_CHECK 0", false);
        assert_eq!(d.verdict, Verdict::NeedConfirm);
        assert!(d.reason.contains("确认"));
        // 确认过之后放行
        assert_eq!(
            classify("param set ARMING_CHECK 0", true).verdict,
            Verdict::Allow
        );
        assert_eq!(classify("reboot", false).verdict, Verdict::NeedConfirm);
    }

    #[test]
    fn metacharacters_are_denied_even_with_confirm() {
        // 关键用例：`status` 本身是白名单，串上一条危险命令必须整体拒绝，
        // 否则前缀判定形同虚设。
        for cmd in [
            "status; param set ARMING_CHECK 0",
            "status && reboot",
            "param show * > /fs/microsd/x",
            "`reboot`",
            "echo $(reboot)",
        ] {
            assert_eq!(classify(cmd, true).verdict, Verdict::Deny, "{cmd} 应被拒绝");
        }
    }

    #[test]
    fn unknown_commands_are_denied() {
        // 白名单是 allowlist：新固件多出来的命令不会自动获得放行
        assert_eq!(classify("nsh", false).verdict, Verdict::Deny);
        assert_eq!(classify("foo bar", true).verdict, Verdict::Deny);
        assert_eq!(classify("", false).verdict, Verdict::Deny);
    }

    #[test]
    fn overlong_command_is_denied() {
        let long = "param show ".to_string() + &"A".repeat(MAX_CMD);
        assert_eq!(classify(&long, false).verdict, Verdict::Deny);
    }

    #[test]
    fn prefix_must_be_a_whole_word() {
        // `show ` 与 `status` 都是白名单，但 `statusX` 不是
        assert_eq!(classify("statusX", false).verdict, Verdict::Deny);
        assert_eq!(classify("show tasks", false).verdict, Verdict::Allow);
        assert_eq!(classify("showtasks", false).verdict, Verdict::Deny);
    }

    #[test]
    fn chunks_split_at_70_bytes_and_keep_count() {
        let long = "param show ".to_string() + &"A".repeat(100);
        let parts = chunks(&long);
        assert!(parts.len() >= 2);
        assert!(parts[0].len() <= CHUNK);
        // 拼回去必须与原文一致（末尾多一个 \n）
        let joined: Vec<u8> = parts.iter().flatten().copied().collect();
        assert_eq!(joined, format!("{long}\n").into_bytes());
    }

    #[test]
    fn console_queues_and_drains() {
        let mut c = Console::new();
        assert_eq!(c.submit("status", false).unwrap(), 1);
        assert!(c.has_pending());
        let (data, n) = c.next_chunk().unwrap();
        assert_eq!(data, b"status\n");
        assert_eq!(n, 7);
        assert!(!c.has_pending());
        assert_eq!(c.sent(), 1);
    }

    #[test]
    fn console_rejects_denied_command_without_queuing() {
        let mut c = Console::new();
        assert!(c.submit("status; reboot", true).is_err());
        assert!(!c.has_pending(), "被拒的命令不能留在队列里");
        assert_eq!(c.sent(), 0);
    }

    #[test]
    fn rx_strips_cr_and_escapes() {
        let mut c = Console::new();
        let added = c.on_rx(b"hello\r\n\x1b[2Jworld\r\n");
        assert_eq!(added, "hello\nworld\n", "CR 与 ANSI 序列都要剥掉");
        assert_eq!(c.output(), "hello\nworld\n");
    }

    #[test]
    fn output_is_capped_keeping_the_tail() {
        let mut c = Console::new();
        let line = "x".repeat(1000) + "\n";
        for _ in 0..(MAX_OUTPUT / line.len() + 10) {
            c.on_rx(line.as_bytes());
        }
        assert!(c.output().len() <= MAX_OUTPUT);
        assert!(c.dropped() > 0, "被截断的部分要能报出来");
    }

    #[test]
    fn link_down_drops_queue_but_keeps_output() {
        let mut c = Console::new();
        c.on_rx(b"boot ok\n");
        c.submit("status", false).unwrap();
        c.on_link_down();
        assert!(!c.has_pending(), "断链后未发送的命令应丢弃");
        assert_eq!(c.output(), "boot ok\n", "输出是排障线索，断链后仍要保留");
    }
}
