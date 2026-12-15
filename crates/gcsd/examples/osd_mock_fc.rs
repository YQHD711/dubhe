//! 临时 E2E mock：模拟 ArduPilot OSD5/OSD6 参数槽位与 EN 参数（仅用于本地验收，不入库）。
use std::collections::HashMap;
use std::io::Write;
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mav_core::MavMessage;
use mav_core::mavlink::dialects::all::*;
use mav_core::mavlink::{MavHeader, MavlinkReader, write_v2_msg};
use num_traits::FromPrimitive;

struct Slot {
    name: String,
    min: f32,
    max: f32,
    inc: f32,
    ct: u8,
}

fn main() {
    let port: u16 = std::env::args()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(5799);
    let listener = TcpListener::bind(("127.0.0.1", port)).expect("bind");
    println!("mock fc listening on {port}");
    for stream in listener.incoming() {
        let Ok(stream) = stream else { break };
        println!("gcsd connected");
        let writer = Arc::new(Mutex::new(stream.try_clone().unwrap()));
        let hbw = writer.clone();
        std::thread::spawn(move || {
            let mut seq = 0u8;
            loop {
                let mut w = hbw.lock().unwrap();
                let h = MavHeader {
                    system_id: 1,
                    component_id: 1,
                    sequence: seq,
                };
                let msg = MavMessage::HEARTBEAT(HEARTBEAT_DATA {
                    custom_mode: 0,
                    mavtype: MavType::MAV_TYPE_QUADROTOR,
                    autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
                    base_mode: Default::default(),
                    system_status: MavState::MAV_STATE_ACTIVE,
                    mavlink_version: 3,
                });
                let _ = write_v2_msg(&mut *w, h, &msg);
                let _ = w.flush();
                seq = seq.wrapping_add(1);
                drop(w);
                std::thread::sleep(Duration::from_millis(500));
            }
        });
        let mut reader = MavlinkReader::new(stream.try_clone().unwrap());
        let mut seq: u8 = 0;
        let mut params: HashMap<String, (f32, u8)> = HashMap::new();
        for (n, v, t) in [
            ("BATT_CAPACITY", 5000.0f32, 9u8),
            ("RSSI_TYPE", 0.0, 9),
            ("OSD5_PARAM1_EN", 1.0, 9),
            ("OSD5_PARAM2_EN", 0.0, 9),
            ("OSD6_PARAM1_EN", 1.0, 9),
            ("OSD6_PARAM2_EN", 0.0, 9),
        ] {
            params.insert(n.into(), (v, t));
        }
        let mut slots: HashMap<(u8, u8), Slot> = HashMap::new();
        slots.insert(
            (5, 1),
            Slot {
                name: "BATT_CAPACITY".into(),
                min: 0.0,
                max: 16777215.0,
                inc: 0.1,
                ct: 0,
            },
        );
        slots.insert(
            (6, 1),
            Slot {
                name: "RSSI_TYPE".into(),
                min: 0.0,
                max: 3.0,
                inc: 1.0,
                ct: 4,
            },
        );
        loop {
            let (hdr, msg) = match reader.read_any_message::<MavMessage>() {
                Ok(x) => x,
                Err(e) => {
                    eprintln!("read end: {e:?}");
                    break;
                }
            };
            let _ = hdr;
            let mut w = writer.lock().unwrap();
            let send = |w: &mut TcpStream, seq: &mut u8, msg: MavMessage| {
                let h = MavHeader {
                    system_id: 1,
                    component_id: 1,
                    sequence: *seq,
                };
                let _ = write_v2_msg(w, h, &msg);
                let _ = w.flush();
                *seq = seq.wrapping_add(1);
            };
            match msg {
                MavMessage::PARAM_REQUEST_LIST(_) => {
                    let total = params.len() as u16;
                    let mut items: Vec<(String, f32, u8)> = params
                        .iter()
                        .map(|(k, (v, t))| (k.clone(), *v, *t))
                        .collect();
                    items.sort_by(|a, b| a.0.cmp(&b.0));
                    for (i, (name, val, pt)) in items.into_iter().enumerate() {
                        let param_type = num_traits::FromPrimitive::from_u8(pt)
                            .unwrap_or(MavParamType::MAV_PARAM_TYPE_REAL32);
                        send(
                            &mut w,
                            &mut seq,
                            MavMessage::PARAM_VALUE(PARAM_VALUE_DATA {
                                param_value: val,
                                param_count: total,
                                param_index: i as u16,
                                param_id: name.as_str().into(),
                                param_type,
                            }),
                        );
                    }
                }
                MavMessage::PARAM_REQUEST_READ(d) => {
                    let name = d.param_id.to_str().unwrap_or("").to_string();
                    if let Some((v, t)) = params.get(&name).copied() {
                        let param_type = num_traits::FromPrimitive::from_u8(t)
                            .unwrap_or(MavParamType::MAV_PARAM_TYPE_REAL32);
                        send(
                            &mut w,
                            &mut seq,
                            MavMessage::PARAM_VALUE(PARAM_VALUE_DATA {
                                param_value: v,
                                param_count: params.len() as u16,
                                param_index: 0,
                                param_id: name.as_str().into(),
                                param_type,
                            }),
                        );
                    }
                }
                MavMessage::PARAM_SET(d) => {
                    let name = d.param_id.to_str().unwrap_or("").to_string();
                    params.insert(name.clone(), (d.param_value, d.param_type as u8));
                    eprintln!("PARAM_SET {name} = {}", d.param_value);
                    send(
                        &mut w,
                        &mut seq,
                        MavMessage::PARAM_VALUE(PARAM_VALUE_DATA {
                            param_value: d.param_value,
                            param_count: params.len() as u16,
                            param_index: 0,
                            param_id: name.as_str().into(),
                            param_type: d.param_type,
                        }),
                    );
                }
                MavMessage::OSD_PARAM_SHOW_CONFIG(d) => {
                    let key = (d.osd_screen, d.osd_index);
                    let data = if let Some(s) = slots.get(&key) {
                        OSD_PARAM_SHOW_CONFIG_REPLY_DATA {
                            request_id: d.request_id,
                            min_value: s.min,
                            max_value: s.max,
                            increment: s.inc,
                            result: OsdParamConfigError::OSD_PARAM_SUCCESS,
                            param_id: s.name.as_str().into(),
                            config_type: OsdParamConfigType::from_u8(s.ct)
                                .unwrap_or(OsdParamConfigType::OSD_PARAM_NONE),
                        }
                    } else {
                        OSD_PARAM_SHOW_CONFIG_REPLY_DATA {
                            request_id: d.request_id,
                            min_value: 0.0,
                            max_value: 0.0,
                            increment: 0.0,
                            result: OsdParamConfigError::OSD_PARAM_INVALID_PARAMETER_INDEX,
                            param_id: "".into(),
                            config_type: OsdParamConfigType::OSD_PARAM_NONE,
                        }
                    };
                    send(
                        &mut w,
                        &mut seq,
                        MavMessage::OSD_PARAM_SHOW_CONFIG_REPLY(data),
                    );
                }
                MavMessage::OSD_PARAM_CONFIG(d) => {
                    let key = (d.osd_screen, d.osd_index);
                    let name = d.param_id.to_str().unwrap_or("").trim().to_uppercase();
                    eprintln!(
                        "OSD_PARAM_CONFIG {:?} {name} -> {}..{} inc {}",
                        key, d.min_value, d.max_value, d.increment
                    );
                    slots.insert(
                        key,
                        Slot {
                            name,
                            min: d.min_value,
                            max: d.max_value,
                            inc: d.increment,
                            ct: d.config_type as u8,
                        },
                    );
                    send(
                        &mut w,
                        &mut seq,
                        MavMessage::OSD_PARAM_CONFIG_REPLY(OSD_PARAM_CONFIG_REPLY_DATA {
                            request_id: d.request_id,
                            result: OsdParamConfigError::OSD_PARAM_SUCCESS,
                        }),
                    );
                }
                _ => {}
            }
        }
        println!("gcsd disconnected");
    }
}
