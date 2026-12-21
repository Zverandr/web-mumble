#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Вещатель «Эфир» на pymumble.

Подключается к Mumble отдельным клиентом, сидит в выбранном канале,
принимает звук канала (Opus -> PCM 48 кГц моно), пересчитывает в
24 кГц моно и отдаёт в мост: wss://127.0.0.1:64739/publish.

Мост присылает текстовые сообщения {"type":"channel","channel":"..."} —
вещатель переходит в указанный канал.

Запускается службой efir-broadcaster.service.
"""
import array
import asyncio
import json
import os
import ssl
import sys
import threading
import time
import urllib.parse

# pymumble 1.6.1 использует ssl.wrap_socket, удалённый в Python 3.12+.
if not hasattr(ssl, "wrap_socket"):
    def _wrap_socket(sock, keyfile=None, certfile=None, server_side=False,
                     cert_reqs=ssl.CERT_NONE, ssl_version=None, ca_certs=None,
                     do_handshake_on_connect=True, suppress_ragged_eofs=True,
                     ciphers=None):
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
        if certfile:
            ctx.load_cert_chain(certfile, keyfile)
        if ciphers:
            ctx.set_ciphers(ciphers)
        return ctx.wrap_socket(sock, server_side=server_side,
                               do_handshake_on_connect=do_handshake_on_connect,
                               suppress_ragged_eofs=suppress_ragged_eofs)
    ssl.wrap_socket = _wrap_socket
if not hasattr(ssl, "PROTOCOL_TLSv1"):
    ssl.PROTOCOL_TLSv1 = ssl.PROTOCOL_TLS_CLIENT

sys.path.insert(0, "/opt/radio-broadcast/vendor")
import pymumble_py3 as pymumble                      # noqa: E402
from pymumble_py3 import callbacks, constants        # noqa: E402

HOST = os.environ.get("EFIR_MUMBLE_HOST", "mumble.example.org")
PORT = int(os.environ.get("EFIR_MUMBLE_PORT", "64738"))
NAME = os.environ.get("EFIR_MUMBLE_NAME", "efir-broadcaster")
CHANNEL = os.environ.get("EFIR_CHANNEL", "Весь_Эфир")
BRIDGE = os.environ.get("EFIR_BRIDGE", "wss://127.0.0.1:64739").rstrip("/")
STATE_DIR = "/var/lib/efir"
STATE_FILE = os.path.join(STATE_DIR, "broadcaster-state.json")

MUMBLE_RATE = 48000
OUT_RATE = int(os.environ.get("EFIR_PUBLISH_RATE", "24000"))
FRAME_SEC = 0.02
OUT_FRAME_BYTES = int(OUT_RATE * FRAME_SEC) * 2      # 960 байт = 20 мс
SILENCE = b"\x00" * OUT_FRAME_BYTES
MAX_PENDING = OUT_RATE * 2 // 2                      # 0.5 с аудио в байтах

log_lock = threading.Lock()


def log(text):
    line = time.strftime("%Y-%m-%d %H:%M:%S ") + text
    with log_lock:
        print(line, flush=True)


# --- накопление и пересчёт аудио -----------------------------------------
pending = bytearray()
pending_lock = threading.Lock()

stats = {"audio_frames": 0, "silence_frames": 0, "audio_bytes": 0, "drops": 0}
stats_lock = threading.Lock()

desired_channel = CHANNEL
desired_lock = threading.Lock()
joined_channel = None
joined_lock = threading.Lock()
current_client = None
client_lock = threading.Lock()
stop_event = threading.Event()


def downsample(pcm):
    """48 кГц -> 24 кГц, усреднение пар (простой фильтр от наложения)."""
    a = array.array("h")
    a.frombytes(pcm)
    if len(a) % 2:
        a = a[:-1]
    out = array.array("h", ((a[i] + a[i + 1]) >> 1 for i in range(0, len(a), 2)))
    return out.tobytes()


def on_sound(user, chunk):
    data = downsample(chunk.pcm)
    if not data:
        return
    with pending_lock:
        pending.extend(data)
        if len(pending) > MAX_PENDING:
            extra = len(pending) - MAX_PENDING
            del pending[:extra]
            with stats_lock:
                stats["drops"] += 1
    with stats_lock:
        stats["audio_bytes"] += len(data)


def take_frame():
    """Ровно один кадр 20 мс; недостающее добиваем тишиной."""
    with pending_lock:
        if len(pending) >= OUT_FRAME_BYTES:
            frame = bytes(pending[:OUT_FRAME_BYTES])
            del pending[:OUT_FRAME_BYTES]
            real = True
        elif pending:
            frame = bytes(pending) + b"\x00" * (OUT_FRAME_BYTES - len(pending))
            pending.clear()
            real = True
        else:
            frame = SILENCE
            real = False
    with stats_lock:
        if real:
            stats["audio_frames"] += 1
        else:
            stats["silence_frames"] += 1
    return frame


def clear_pending():
    with pending_lock:
        pending.clear()


# --- Mumble ----------------------------------------------------------------
def join_channel(client, name):
    global joined_channel
    try:
        channel = client.channels.find_by_name(name)
    except Exception as error:
        log("channel %r not found: %s" % (name, error))
        return False
    try:
        channel.move_in()
    except Exception as error:
        log("move_in %r failed: %s" % (name, error))
        return False
    with joined_lock:
        joined_channel = name
    log("joined channel %r" % name)
    return True


def mumble_worker():
    global current_client, joined_channel
    while not stop_event.is_set():
        client = None
        try:
            client = pymumble.Mumble(HOST, NAME, port=PORT, reconnect=True)
            client.receive_sound = True
            client.callbacks.set_callback(constants.PYMUMBLE_CLBK_SOUNDRECEIVED, on_sound)
            client.start()
            client.is_ready()
            with client_lock:
                current_client = client
            with desired_lock:
                channel = desired_channel
            join_channel(client, channel)
            log("connected to %s:%d as %r" % (HOST, PORT, NAME))

            while not stop_event.is_set():
                time.sleep(1)
                if client.connected != constants.PYMUMBLE_CONN_STATE_CONNECTED or getattr(client, "exit", False):
                    log("mumble connection lost")
                    break
                with desired_lock:
                    wanted = desired_channel
                with joined_lock:
                    joined = joined_channel
                if wanted != joined:
                    join_channel(client, wanted)
                    clear_pending()
        except Exception as error:
            log("mumble error: %r" % (error,))
        finally:
            with client_lock:
                if current_client is client:
                    current_client = None
            with joined_lock:
                joined_channel = None
            if client is not None:
                try:
                    client.stop()
                except Exception:
                    pass
        if not stop_event.is_set():
            time.sleep(3)


def set_channel(name):
    global desired_channel
    with desired_lock:
        if desired_channel == name:
            return
        desired_channel = name
    log("switching to channel %r" % name)
    with client_lock:
        client = current_client
    if client is not None:
        if join_channel(client, name):
            clear_pending()


# --- мост ------------------------------------------------------------------
def ssl_context():
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    return ctx


async def publisher_sender(ws):
    next_tick = time.monotonic()
    while True:
        next_tick += FRAME_SEC
        await ws.send(take_frame())
        delay = next_tick - time.monotonic()
        if delay > 0:
            await asyncio.sleep(delay)
        elif delay < -0.5:
            next_tick = time.monotonic()


async def publisher_receiver(ws):
    async for message in ws:
        if not isinstance(message, str):
            continue
        try:
            data = json.loads(message)
        except ValueError:
            continue
        kind = data.get("type")
        if kind == "channel":
            name = data.get("channel")
            if name:
                set_channel(name)
        elif kind == "error":
            log("bridge error: %s" % data.get("message"))


async def run_publisher():
    uri = "%s/publish?rate=%d&ch=1&channel=%s" % (
        BRIDGE, OUT_RATE, urllib.parse.quote(CHANNEL))
    ctx = ssl_context()
    while not stop_event.is_set():
        try:
            async with pymumble_websockets_connect(uri, ctx) as ws:
                log("publish connected: %s" % uri)
                receiver = asyncio.create_task(publisher_receiver(ws))
                try:
                    await publisher_sender(ws)
                finally:
                    receiver.cancel()
        except asyncio.CancelledError:
            raise
        except Exception as error:
            log("publish error: %r" % (error,))
        await asyncio.sleep(2)


def pymumble_websockets_connect(uri, ctx):
    import websockets
    return websockets.connect(uri, ssl=ctx, max_size=None,
                              ping_interval=20, ping_timeout=20,
                              open_timeout=15)


async def stats_loop():
    while not stop_event.is_set():
        await asyncio.sleep(60)
        with stats_lock:
            now = dict(stats)
        with desired_lock:
            channel = desired_channel
        with pending_lock:
            backlog = len(pending) // 2
        log("stats frames=%(audio_frames)d silence=%(silence_frames)d "
            "bytes=%(audio_bytes)d drops=%(drops)d" % now +
            " backlog=%d channel=%s" % (backlog, channel))


def write_state():
    """Сердцебиение для сторожа: жив ли Mumble-клиент."""
    with client_lock:
        client = current_client
    connected = bool(client is not None and
                     client.connected == constants.PYMUMBLE_CONN_STATE_CONNECTED)
    with joined_lock:
        channel = joined_channel
    with stats_lock:
        snapshot = dict(stats)
    state = {
        "time": time.time(),
        "mumble_connected": connected,
        "channel": channel,
        "audio_frames": snapshot["audio_frames"],
        "silence_frames": snapshot["silence_frames"],
        "audio_bytes": snapshot["audio_bytes"],
    }
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        tmp = STATE_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(state, fh)
        os.replace(tmp, STATE_FILE)
    except OSError as error:
        log("state write error: %s" % error)


async def state_loop():
    while not stop_event.is_set():
        await asyncio.sleep(20)
        write_state()


def main():
    thread = threading.Thread(target=mumble_worker, name="mumble", daemon=True)
    thread.start()
    try:
        asyncio.run(_async_main())
    except KeyboardInterrupt:
        pass
    finally:
        stop_event.set()


async def _async_main():
    tasks = [asyncio.create_task(run_publisher()),
             asyncio.create_task(stats_loop()),
             asyncio.create_task(state_loop())]
    try:
        await asyncio.gather(*tasks)
    except asyncio.CancelledError:
        pass


if __name__ == "__main__":
    main()
