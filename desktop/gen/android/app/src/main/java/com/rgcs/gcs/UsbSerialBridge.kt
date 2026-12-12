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
    /**
     * 刷写独占通道的本地 TCP 端口。
     *
     * 有连接进来就把 USB 端点交给这条连接（MAVLink 的 UDP 转发自动让位），
     * 连接断开就恢复。刷写期间飞控本来就在 bootloader 里、没有 MAVLink 可跑，
     * 所以"让位"不会丢任何东西。
     */
    private const val FLASH_PORT = 14551
    private const val ACTION_PERM = "com.rgcs.gcs.USB_PERMISSION"

    @Volatile private var running = false
    /** 刷写通道监听（常驻；Rust 侧每次刷写新建一条连接） */
    private var flashServer: java.net.ServerSocket? = null
    /** 当前独占这条 USB 的连接；非 null 时 MAVLink 转发让位 */
    @Volatile private var flash: java.net.Socket? = null
    /** 两个方向都可能写 USB（UDP 路径与刷写路径），串行化避免交错 */
    private val usbWriteLock = Any()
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
        startFlashServer()
        toast(ctx, "飞控已连接（USB 串口 → 本机 14550）")
    }


    /**
     * **USB 重枚举守护**：每 1.5 s 扫一遍。
     *
     * 飞控重启进 bootloader 时 USB 会断开再连上，设备节点从 /001/003 变成 /001/005，
     * 而 Android 只在"插入事件"时给 Activity 发 intent —— 应用在前台时这条 intent
     * 不一定送到，于是桥停在 running=false，刷写通道里一个字节都没有
     * （实测：identify 报"没有 bootloader 应答"，但 /dev/bus/usb 下已经是新设备）。
     *
     * 轮询比接 intent 可靠：不依赖 Activity 生命周期，也不依赖厂商 ROM 的广播行为。
     */
    private var watchdog: Thread? = null
    /**
     * 已经为哪些设备申请过权限。
     *
     * 没有这个集合时，watchdog 每 4 秒就会重新 requestPermission 一次 ——
     * 系统会**反复弹授权框**，用户点一次的时间都等不到就被下一个弹窗顶掉。
     * 同一个 deviceName 只问一次；被拒之后要等用户手动重启应用才会再问。
     */
    private val askedPerm = java.util.Collections.synchronizedSet(HashSet<String>())

    fun startWatchdog(ctx: Context) {
        if (watchdog != null) return
        val app = ctx.applicationContext
        val t = Thread({
            val mgr = app.getSystemService(Context.USB_SERVICE) as? UsbManager ?: return@Thread
            var lastReq = 0L
            while (true) {
                try {
                    if (!running) {
                        val dev = mgr.deviceList.values.firstOrNull { isCandidate(it) }
                        if (dev != null) {
                            if (mgr.hasPermission(dev)) {
                                Log.i(TAG, "watchdog: 接管 USB 串口 " + dev.deviceName)
                                open(app, mgr, dev)
                            } else if (!askedPerm.contains(dev.deviceName) && System.currentTimeMillis() - lastReq > 1000) {
                                lastReq = System.currentTimeMillis()
                                askedPerm.add(dev.deviceName)
                                Log.i(TAG, "watchdog: 申请权限 " + dev.deviceName)
                                requestPermission(app, mgr, dev)
                            }
                        }
                    }
                } catch (_: Throwable) {
                }
                Thread.sleep(1500)
            }
        }, "rgcs-usb-watchdog")
        t.isDaemon = true
        t.start()
        watchdog = t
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
            // 刷写通道独占时，USB 上跑的是 bootloader 协议，必须原样交给它，
            // 不能再塞进 14550 给 gcsd 的 MAVLink 解析器
            val f = flash
            if (f != null) {
                try {
                    f.getOutputStream().write(buf, 0, n)
                    f.getOutputStream().flush()
                } catch (t: Throwable) {
                    Log.w(TAG, "刷写通道写失败: " + t.message)
                    dropFlash(f)
                }
                continue
            }
            try {
                socket?.send(DatagramPacket(buf, n, loopback, UDP_PORT))
            } catch (t: Throwable) {
                Log.w(TAG, "UDP 发送失败: " + t.message)
                break
            }
        }
        Log.i(TAG, "USB 读线程退出")
    }

    // ---- 刷写独占通道 ----

    /**
     * 起本地 TCP 监听：**有连接进来即独占 USB 端点**。
     *
     * 为什么不干脆让 gcsd 直接开 /dev/ttyACM*：Android 上普通应用没有那个节点，
     * 也没有权限；USB 只能经 UsbManager 的 bulkTransfer 读写。所以"直连串口"
     * 在 Android 上只能是"本机一条独占的字节通道"，这条 TCP 就是它。
     *
     * 端口固定 14551（Rust 侧 firmware::port 认 tcp: 前缀）。
     */
    private fun startFlashServer() {
        if (flashServer != null) return
        try {
            val ss = java.net.ServerSocket(FLASH_PORT, 1, InetAddress.getByName("127.0.0.1"))
            flashServer = ss
            Log.i(TAG, "刷写通道监听 127.0.0.1:" + FLASH_PORT)
            Thread({
                while (!ss.isClosed) {
                    val client = try {
                        ss.accept()
                    } catch (t: Throwable) {
                        break
                    }
                    Log.i(TAG, "刷写通道已接入: " + client.remoteSocketAddress)
                    flash?.let { dropFlash(it) }
                    flash = client
                    Thread({ flashReadLoop(client) }, "rgcs-usb-flash").also {
                        it.isDaemon = true
                        it.start()
                    }
                }
            }, "rgcs-usb-flash-accept").also {
                it.isDaemon = true
                it.start()
            }
        } catch (t: Throwable) {
            Log.w(TAG, "刷写通道监听失败: " + t.message)
        }
    }

    /** 从独占连接读（= bootloader 收到的字节），原样写进 USB */
    private fun flashReadLoop(sock: java.net.Socket) {
        val buf = ByteArray(4096)
        try {
            val ins = sock.getInputStream()
            while (flash === sock) {
                val n = ins.read(buf)
                if (n < 0) break
                if (n == 0) continue
                writeUsb(buf, n)
            }
        } catch (t: Throwable) {
            Log.i(TAG, "刷写通道结束: " + t.message)
        } finally {
            dropFlash(sock)
        }
    }

    private fun writeUsb(data: ByteArray, n: Int) {
        val c = connection
        val e = epOut
        if (c == null || e == null) {
            // bootloader 重枚举的间隙：这一包直接丢，bootloader 会重发
            return
        }
        synchronized(usbWriteLock) {
            try {
                c.bulkTransfer(e, data, n, 500)
            } catch (t: Throwable) {
                Log.w(TAG, "USB 写失败: " + t.message)
            }
        }
    }

    private fun dropFlash(sock: java.net.Socket) {
        if (flash === sock) {
            flash = null
            Log.i(TAG, "刷写通道关闭，恢复 MAVLink 转发")
        }
        try {
            sock.close()
        } catch (_: Throwable) {
        }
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
