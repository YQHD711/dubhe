//! 探针：SITL 到底接不接受 FENCE_POINT？
//!
//! 在写完整的多边形围栏之前先回答这一个问题 —— 如果 SITL 不认，
//! 后面的协议、接线、地图编辑全是在一条死路上铺代码。
//!
//! 结论（已对照 ArduPilot 源码核实）：协议是通的，当时探针推 4 个点触发了
//! `_total >= 5` 的下限，正解见 `mission::fence`（FENCE_TOTAL = 顶点数 + 2）。
//!
//! 用现成的 MavSession（不手搓帧）：它会处理心跳、v1/v2、序列号。
//!
//! 用法：cargo run -p gcsd --example fence_probe -- tcp:127.0.0.1:5760

use std::time::Duration;

use mav_core::MavMessage;
// mav-core re-export 了 mavlink 与方言，gcsd 不需要直接依赖它
use mav_core::mavlink::dialects::ardupilotmega as apm;

const TARGET_SYSTEM: u8 = 1;
const TARGET_COMPONENT: u8 = 1;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let addr = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "tcp:127.0.0.1:5760".to_string());
    let ep: transport::Endpoint = addr.parse()?;
    let io = transport::open(&ep).await?;
    println!("已连接 {ep}");

    let (rd, wr) = tokio::io::split(io);
    let session = mav_core::MavSession::start(rd, wr, mav_core::SessionConfig::default());
    let mut rx = session.subscribe();

    // 等心跳
    println!("等心跳…");
    let mut got_hb = false;
    for _ in 0..40 {
        if let Ok(Ok(f)) = tokio::time::timeout(Duration::from_millis(500), rx.recv()).await {
            if let MavMessage::HEARTBEAT(_) = &f.msg {
                got_hb = true;
                break;
            }
        }
    }
    if !got_hb {
        println!("没收到心跳，退出");
        return Ok(());
    }
    println!("收到心跳");

    // **不要设 FENCE_TOTAL**：它的 pdef 文档写着 "do not update manually"，
    // 那是飞控自己根据 eeprom 里存的点数维护的。
    // 第一版手动设成 4，飞控对每个推来的点都回 "Invalid FENCE_TOTAL"。
    // 正确做法是直接推点，飞控自己更新计数。
    println!("（不设 FENCE_TOTAL，直接推点）");

    // 2) 逐条发点
    let pts = [
        (47.3978_f32, 8.5456_f32),
        (47.3988, 8.5456),
        (47.3988, 8.5466),
        (47.3978, 8.5466),
    ];
    for (i, (lat, lng)) in pts.iter().enumerate() {
        let idx = (i + 1) as u8;
        println!("-> FENCE_POINT idx={idx}/{}", pts.len());
        session
            .send(apm::MavMessage::FENCE_POINT(apm::FENCE_POINT_DATA {
                target_system: TARGET_SYSTEM,
                target_component: TARGET_COMPONENT,
                idx,
                count: pts.len() as u8,
                lat: *lat,
                lng: *lng,
            }))
            .await;
        tokio::time::sleep(Duration::from_millis(700)).await;
    }

    // 3) 听回执 5 秒
    println!("听回执 5 秒…");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut acks = 0;
    while tokio::time::Instant::now() < deadline {
        if let Ok(Ok(f)) = tokio::time::timeout(Duration::from_millis(300), rx.recv()).await {
            match &f.msg {
                MavMessage::FENCE_POINT(d) => {
                    acks += 1;
                    println!(
                        "  <- FENCE_POINT idx={} count={} lat={:.6} lng={:.6}",
                        d.idx, d.count, d.lat, d.lng
                    );
                }
                MavMessage::STATUSTEXT(d) => {
                    println!("  <- STATUSTEXT {}", d.text.to_str().unwrap_or("?"));
                }
                _ => {}
            }
        }
    }

    // 4) 读回 FENCE_TOTAL
    println!("读回 FENCE_TOTAL（飞控应自己更新成 4）");
    session
        .send(apm::MavMessage::PARAM_REQUEST_READ(
            apm::PARAM_REQUEST_READ_DATA {
                target_system: TARGET_SYSTEM,
                target_component: TARGET_COMPONENT,
                param_id: "FENCE_TOTAL".into(),
                param_index: -1,
            },
        ))
        .await;
    let t2 = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < t2 {
        if let Ok(Ok(f)) = tokio::time::timeout(Duration::from_millis(300), rx.recv()).await {
            if let MavMessage::PARAM_VALUE(d) = &f.msg {
                if d.param_id.to_str().unwrap_or("") == "FENCE_TOTAL" {
                    println!("  FENCE_TOTAL = {}", d.param_value);
                }
            }
        }
    }

    println!("--- 结论 ---");
    if acks == 0 {
        println!("飞控没有回任何 FENCE_POINT。");
        println!();
        println!("实测到的现象（ArduCopter SITL 4.x）：");
        println!("  * STATUSTEXT: Received message (FENCE_FETCH_POINT) is deprecated");
        println!("  * STATUSTEXT: Invalid FENCE_TOTAL   <- 每推一个点回一条");
        println!("  * 但读回 FENCE_TOTAL 确实变成了推的点数");
        println!();
        println!("已读 ArduPilot 源码（libraries/AC_Fence/AC_PolyFence_loader.cpp）：");
        println!("  * handle_msg_fence_point 要求 _total==0 或 _total>=5，");
        println!("    否则直接回 Invalid FENCE_TOTAL —— 探针推 4 个点（2 个块 + 2 个闭合点）");
        println!("    正好落进这个分支，不是协议走不通；");
        println!("  * 还要求 packet.count == _total，所以必须先写 FENCE_TOTAL 再推点。");
        println!();
        println!("正解见 crates/mission/src/fence.rs：FENCE_TOTAL = 顶点数 + 2（≥5），");
        println!("先 PARAM_SET 再逐点推，每条 FENCE_POINT.count 带这个总数。");
    } else {
        println!("飞控回了 {acks} 个 FENCE_POINT，说明接受这套协议");
    }
    Ok(())
}

// param_id 是 16 字节定长数组，&str 可以直接 .into()（与 params_link.rs 的写法一致）
