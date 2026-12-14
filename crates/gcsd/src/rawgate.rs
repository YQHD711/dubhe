//! 原始直通读取闸门：BLHeli 4way 等非 MAVLink 协议与 MAVLink 共用同一条链路。
//!
//! `RawTap` 包在 MAVLink 读取端之前。直通模式关闭时它完全透明；开启时它把底层读到的
//! 字节送进 `raw_tx` 通道，对 MAVLink 解析器只返回 `Pending`，于是 BLHeli 的回复
//! 不会进入 MAVLink 帧解析器，而直通结束后 MAVLink 读取原样恢复。
//! 写入方向的切换由 `MavSession::set_raw_mode` 控制（直通期间丢弃普通出站帧）。

use std::io;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::task::{Context, Poll};

use tokio::io::{AsyncRead, ReadBuf};
use tokio::sync::mpsc;

/// 读取闸门。`R` 是链路读取半部（通常为 `tokio::io::ReadHalf<Box<dyn Duplex>>`），它实现 `Unpin`。
pub struct RawTap<R> {
    inner: R,
    tx: mpsc::UnboundedSender<Vec<u8>>,
    active: Arc<AtomicBool>,
}

impl<R> RawTap<R> {
    pub fn new(inner: R, tx: mpsc::UnboundedSender<Vec<u8>>, active: Arc<AtomicBool>) -> Self {
        Self { inner, tx, active }
    }
}

impl<R: AsyncRead + Unpin> AsyncRead for RawTap<R> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        if !this.active.load(Ordering::Acquire) {
            return Pin::new(&mut this.inner).poll_read(cx, buf);
        }
        // 直通模式：把读到的字节转交给原始通道，绝不交给 MAVLink 解析器。
        // 循环直到 inner 返回 Pending，避免空转（Pending 时已注册 waker，有新数据会被唤醒）。
        let mut tmp = [0u8; 512];
        loop {
            let mut read = ReadBuf::new(&mut tmp);
            match Pin::new(&mut this.inner).poll_read(cx, &mut read) {
                Poll::Ready(Ok(())) => {
                    let n = read.filled().len();
                    if n == 0 {
                        // EOF：把关闭信号交还给上层（上层会走断链重连）
                        return Poll::Ready(Ok(()));
                    }
                    if this.tx.send(tmp[..n].to_vec()).is_err() {
                        return Poll::Ready(Err(io::Error::new(
                            io::ErrorKind::BrokenPipe,
                            "raw passthrough receiver closed",
                        )));
                    }
                }
                Poll::Ready(Err(e)) => return Poll::Ready(Err(e)),
                Poll::Pending => return Poll::Pending,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn transparent_when_inactive_and_diverts_when_active() {
        let (mut client, server) = tokio::io::duplex(64);
        let (tx, mut rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let active = Arc::new(AtomicBool::new(false));
        let mut tap = RawTap::new(server, tx, active.clone());
        client.write_all(b"MAV").await.unwrap();
        let mut buf = [0u8; 8];
        let n = tokio::time::timeout(std::time::Duration::from_secs(1), tap.read(&mut buf))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&buf[..n], b"MAV");
        active.store(true, Ordering::Release);
        // 真实系统里 MAVLink 读任务一直在 poll 这个读取端；直通模式下它只返回 Pending，
        // 由后台持续 poll 把字节推进 raw 通道。这里用同样的持续读取来驱动。
        let driver = tokio::spawn(async move {
            let mut buf = [0u8; 16];
            loop {
                match tap.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
            }
        });
        client.write_all(b"BLHELI").await.unwrap();
        let got = tokio::time::timeout(std::time::Duration::from_secs(1), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got, b"BLHELI");
        driver.abort();
    }
}
