package com.rgcs.gcs

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbDeviceConnection
import android.hardware.usb.UsbEndpoint
import android.hardware.usb.UsbInterface
import android.hardware.usb.UsbManager
import android.os.Build
import android.util.Log
import android.widget.Toast
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress

/**
 * USB 串口 ↔ 本地 UDP 的桥。
 *
 * 为什么是 UDP 而不是 JNI 串口：
 *   Android 上普通应用打不开 /dev/ttyACM0（要 root），只能用 UsbManager + bulkTransfer；
 *   而 gcsd 的数据源本来就支持 `udpin:0.0.0.0:14550`，并且**会记住第一个对端做双向收发**
 *   （见 crates/transport/src/udp.rs 的 peer 学习）。
 *   所以这里只要把飞控字节搬进 127.0.0.1:14550、再把回来的字节写回 USB，
 *   **Rust 侧一行都不用改**。
 *
 * 支持的设备：USB CDC-ACM（Pixhawk / Cube / 多数 PX4、ArduPilot 板子的原生 USB）。
 * CH340 / CP210x / FTDI 这类数传电台的芯片协议不同（要各自的控制请求），
 * 目前会走到「没有 CDC 串口接口」的提示——那是下一步的事，不要假装能连。
 */
object UsbSerialBridge {
    private const val TAG = "rgcs-usb"
    private const val UDP_PORT = 14550
    private const val ACTION_PERM = "com.rgcs.gcs.USB_PERMISSION"

    @Volatile private var running = false
    private var connection: UsbDeviceConnection? = null
    private var epIn: UsbEndpoint? = null
    private var epOut: UsbEndpoint? = null
    private var dataIface: UsbInterface? = null
    private var socket: DatagramSocket? = null
    private var reader: Thread? = null
    private var writer: Thread? = null
    private var permReceiver: BroadcastReceiver? = null

    private class Picked(val iface: UsbInterface, val inEp: UsbEndpoint, val outEp: UsbEndpoint)

    /** 插上飞控时系统会启动本 Activity 并带上 ATTACHED */
    fun onUsbIntent(ctx: Context, intent: Intent?) {
        if (intent == null) return
        if (intent.action != UsbManager.ACTION_USB_DEVICE_ATTACHED) return
        val dev = extraDevice(intent) ?: return
        Log.i(TAG, "收到 USB_DEVICE_ATTACHED: " + dev.deviceName)
        connect(ctx, dev)
    }

    /** 冷启动时飞控已经插着：系统不会再发 ATTACHED，得自己扫一遍 */
    fun autoConnect(ctx: Context) {
        if (running) return
        val mgr = ctx.getSystemService(Context.USB_SERVICE) as? UsbManager ?: return
        val dev = mgr.deviceList.values.firstOrNull { isCandidate(it) } ?: return
        Log.i(TAG, "冷启动扫描到 USB 串口: " + dev.deviceName)
        connect(ctx, dev)
    }

    fun connect(ctx: Context, device: UsbDevice) {
        val mgr = ctx.getSystemService(Context.USB_SERVICE) as? UsbManager ?: return
        if (!mgr.hasPermission(device)) {
            requestPermission(ctx, mgr, device)
            return
        }
        open(ctx, mgr, device)
    }

    // ---- 权限 ----

    private fun requestPermission(ctx: Context, mgr: UsbManager, device: UsbDevice) {
        unregisterPerm(ctx)
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(c: Context, i: Intent) {
                if (i.action != ACTION_PERM) return
                unregisterPerm(c)
                val granted = i.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false)
                val dev = extraDevice(i) ?: device
                if (granted) open(c, mgr, dev) else toast(c, "USB 权限被拒绝：飞控连不上")
            }
        }
        permReceiver = receiver
        val filter = IntentFilter(ACTION_PERM)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ctx.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            @Suppress("UnspecifiedRegisterReceiverFlag")
            ctx.registerReceiver(receiver, filter)
        }
        val pi = PendingIntent.getBroadcast(
            ctx,
            0,
            Intent(ACTION_PERM).setPackage(ctx.packageName),
            PendingIntent.FLAG_MUTABLE
        )
        Log.i(TAG, "申请 USB 权限: " + device.deviceName)
        mgr.requestPermission(device, pi)
        toast(ctx, "允许 rgcs 访问 USB 设备后可连飞控")
    }

    private fun unregisterPerm(ctx: Context) {
        val r = permReceiver ?: return
        permReceiver = null
        try {
            ctx.unregisterReceiver(r)
        } catch (_: Throwable) {
        }
    }

    // ---- 打开 + 起桥 ----

    private fun open(ctx: Context, mgr: UsbManager, device: UsbDevice) {
        if (running) close()
        val picked = pickEndpoints(device)
        if (picked == null) {
            Log.w(TAG, "设备没有 CDC bulk 接口: " + device.deviceName)
            toast(ctx, "这个 USB 设备不是 CDC 串口：目前只支持飞控原生 USB")
            return
        }
        val conn = mgr.openDevice(device)
        if (conn == null) {
            toast(ctx, "打开 USB 设备失败")
            return
        }
        if (!conn.claimInterface(picked.iface, true)) {
            conn.close()
            toast(ctx, "占用 USB 接口失败（可能被别的应用占着）")
            return
        }
        // CDC 线速：USB 全速下不影响带宽，但不少固件要看到 SET_LINE_CODING 才开始发数据
        setLineCoding(conn, picked.iface.id, 115200)

        val sock = try {
            DatagramSocket().apply {
                // MAVFTP burst 会把链路打到几百 KB/s：一包就是几 KB，
                // 默认的接收缓冲（几十 KB）撑不住一次 burst，内核直接丢包 ——
                // 丢了就要等超时重发，速度反而掉到几十 KB/s。
                try {
                    receiveBufferSize = 1 shl 20
                    sendBufferSize = 1 shl 20
                } catch (_: Throwable) {
                    // 某些 ROM 限制上限，设不上就退回默认值，不影响可用性
                }
            }
        } catch (t: Throwable) {
            conn.close()
            toast(ctx, "本地 UDP 端口分配失败: " + t.message)
            return
        }

        connection = conn
        epIn = picked.inEp
        epOut = picked.outEp
        dataIface = picked.iface
        socket = sock
        running = true

        reader = Thread({ readLoop() }, "rgcs-usb-read").also { it.isDaemon = true; it.start() }
        writer = Thread({ writeLoop() }, "rgcs-usb-write").also { it.isDaemon = true; it.start() }

        Log.i(TAG, "USB 串口已桥接到 udp://127.0.0.1:" + UDP_PORT)
        toast(ctx, "飞控已连接（USB 串口 → 本机 14550）")
    }

    private fun pickEndpoints(device: UsbDevice): Picked? {
        // 优先 CDC data 接口（class 10）：bulk 端点在那里
        for (i in 0 until device.interfaceCount) {
            val itf = device.getInterface(i)
            if (itf.interfaceClass != UsbConstants.USB_CLASS_CDC_DATA) continue
            val p = endpointsOf(itf) ?: continue
            return Picked(itf, p.first, p.second)
        }
        // 兜底：任何带 bulk 输入+输出的接口
        for (i in 0 until device.interfaceCount) {
            val itf = device.getInterface(i)
            val p = endpointsOf(itf) ?: continue
            return Picked(itf, p.first, p.second)
        }
        return null
    }

    private fun endpointsOf(itf: UsbInterface): Pair<UsbEndpoint, UsbEndpoint>? {
        var inEp: UsbEndpoint? = null
        var outEp: UsbEndpoint? = null
        for (i in 0 until itf.endpointCount) {
            val e = itf.getEndpoint(i)
            if (e.type != UsbConstants.USB_ENDPOINT_XFER_BULK) continue
            if (e.direction == UsbConstants.USB_DIR_IN) inEp = e else outEp = e
        }
        val i = inEp ?: return null
        val o = outEp ?: return null
        return i to o
    }

    private fun setLineCoding(conn: UsbDeviceConnection, ifaceId: Int, baud: Int) {
        val d = ByteArray(7)
        d[0] = (baud and 0xFF).toByte()
        d[1] = ((baud shr 8) and 0xFF).toByte()
        d[2] = ((baud shr 16) and 0xFF).toByte()
        d[3] = ((baud shr 24) and 0xFF).toByte()
        d[4] = 0 // 1 个停止位
        d[5] = 0 // 无校验
        d[6] = 8 // 8 数据位
        conn.controlTransfer(0x21, 0x20, 0, ifaceId, d, d.size, 200)
        // DTR | RTS：有的飞控不拉这两根线就不发心跳
        conn.controlTransfer(0x21, 0x22, 3, ifaceId, null, 0, 200)
    }

    // ---- 两个方向的搬运 ----

    private fun readLoop() {
        val loopback = InetAddress.getByName("127.0.0.1")
        val buf = ByteArray(8192)
        while (running) {
            val c = connection ?: break
            val e = epIn ?: break
            val n = try {
                c.bulkTransfer(e, buf, buf.size, 300)
            } catch (t: Throwable) {
                Log.w(TAG, "USB 读失败: " + t.message)
                -1
            }
            if (n < 0) {
                // 超时是常态（30 Hz 心跳之间就是空的），别当成断开
                continue
            }
            if (n == 0) continue
            try {
                socket?.send(DatagramPacket(buf, n, loopback, UDP_PORT))
            } catch (t: Throwable) {
                Log.w(TAG, "UDP 发送失败: " + t.message)
                break
            }
        }
        Log.i(TAG, "USB 读线程退出")
    }

    private fun writeLoop() {
        val buf = ByteArray(4096)
        val pkt = DatagramPacket(buf, buf.size)
        while (running) {
            val s = socket ?: break
            try {
                pkt.length = buf.size
                s.receive(pkt)
            } catch (t: Throwable) {
                // close() 会打断阻塞的 receive，属于正常退出路径
                break
            }
            val n = pkt.length
            if (n <= 0) continue
            val c = connection ?: break
            val e = epOut ?: break
            try {
                c.bulkTransfer(e, pkt.data, n, 500)
            } catch (t: Throwable) {
                Log.w(TAG, "USB 写失败: " + t.message)
                break
            }
        }
        Log.i(TAG, "USB 写线程退出")
    }

    fun close() {
        if (!running) return
        running = false
        try {
            socket?.close()
        } catch (_: Throwable) {
        }
        socket = null
        val c = connection
        val itf = dataIface
        connection = null
        epIn = null
        epOut = null
        dataIface = null
        if (c != null) {
            try {
                if (itf != null) c.releaseInterface(itf)
            } catch (_: Throwable) {
            }
            try {
                c.close()
            } catch (_: Throwable) {
            }
        }
        reader = null
        writer = null
        Log.i(TAG, "USB 桥已关闭")
    }

    // ---- 小工具 ----

    private fun isCandidate(device: UsbDevice): Boolean = pickEndpoints(device) != null

    @Suppress("DEPRECATION")
    private fun extraDevice(intent: Intent): UsbDevice? =
        intent.getParcelableExtra(UsbManager.EXTRA_DEVICE) as? UsbDevice

    private fun toast(ctx: Context, msg: String) {
        try {
            Toast.makeText(ctx.applicationContext, msg, Toast.LENGTH_SHORT).show()
        } catch (_: Throwable) {
        }
    }
}
