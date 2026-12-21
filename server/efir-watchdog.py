#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Сторож эфира: мост, вещатель, память, сертификат и уборка мусора.

Запускается efir-watchdog.timer каждые 2 минуты.
Если вещатель пропал, поток встал или Chrome разросся — перезапускает
efir-broadcaster. Раз в сутки в 04:00 чистит кэш Chrome, /tmp и журналы.
"""
import json
import os
import shutil
import ssl
import subprocess
import sys
import time
import urllib.request

HEALTH = "https://127.0.0.1:64739/health"
STATE = "/var/lib/efir/watchdog-state.json"
BROADCASTER_STATE = "/var/lib/efir/broadcaster-state.json"
LOG = "/var/log/efir-watchdog.log"
CERT = "/opt/mumblebridge/gateway/tls/radio.example.org.crt"
CHANNEL = "Весь_Эфир"
SERVICE = "efir-broadcaster.service"
CGROUP = "/sys/fs/cgroup/system.slice/" + SERVICE + "/cgroup.procs"
PROFILE = "/var/lib/efir/chrome-profile"

RESTART_COOLDOWN = 600      # не чаще раза в 10 минут
FAILS_BEFORE_RESTART = 2    # два подряд «плохих» замера
MAX_RSS_MB = int(os.environ.get("EFIR_MAX_RSS_MB", "1400"))
CLEAN_HOUR = 4              # ежедневная уборка в 04:00

CACHE_DIRS = [
    "Default/Cache",
    "Default/Code Cache",
    "Default/GPUCache",
    "Default/DawnGraphiteCache",
    "Default/DawnWebGPUCache",
    "Default/Service Worker/CacheStorage",
    "Default/Service Worker/ScriptCache",
    "GrShaderCache",
    "ShaderCache",
    "Crashpad",
]


def log(text):
    line = time.strftime("%Y-%m-%d %H:%M:%S ") + text
    print(line)
    try:
        os.makedirs(os.path.dirname(LOG), exist_ok=True)
        with open(LOG, "a", encoding="utf-8") as fh:
            fh.write(line + "\n")
    except OSError:
        pass


def load_state():
    try:
        with open(STATE, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return {}


def save_state(state):
    try:
        os.makedirs(os.path.dirname(STATE), exist_ok=True)
        tmp = STATE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(state, fh)
        os.replace(tmp, STATE)
    except OSError as error:
        log("state write error: %s" % error)


def fetch_health():
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    with urllib.request.urlopen(HEALTH, context=ctx, timeout=10) as resp:
        return json.loads(resp.read().decode("utf-8"))


def cert_days_left():
    try:
        out = subprocess.run(
            ["openssl", "x509", "-enddate", "-noout", "-in", CERT],
            capture_output=True, text=True, timeout=10).stdout.strip()
        if "=" not in out:
            return None
        value = out.split("=", 1)[1].strip()
        expires = time.mktime(time.strptime(value, "%b %d %H:%M:%S %Y %Z"))
        return int((expires - time.time()) // 86400)
    except Exception:
        return None


def service_rss_mb():
    """Суммарная память процессов службы вещателя, МБ."""
    total_kb = 0
    try:
        with open(CGROUP, "r", encoding="ascii") as fh:
            pids = [line.strip() for line in fh if line.strip()]
    except OSError:
        pids = []
    for pid in pids:
        try:
            with open("/proc/%s/status" % pid, "r", encoding="utf-8") as fh:
                for line in fh:
                    if line.startswith("VmRSS:"):
                        total_kb += int(line.split()[1])
                        break
        except OSError:
            continue
    return total_kb // 1024


def restart_broadcaster(reason):
    log("RESTART broadcaster: " + reason)
    subprocess.run(["systemctl", "restart", SERVICE], timeout=60)


def daily_cleanup(state, now):
    """Раз в сутки: чистый кэш Chrome, /tmp, журналы.
    Возвращает True, если уборка выполнялась (тогда проверки пропускаем)."""
    today = time.strftime("%Y-%m-%d", time.localtime(now))
    if state.get("clean") == today:
        return False
    if time.localtime(now).tm_hour < CLEAN_HOUR:
        return False

    log("daily cleanup: start")
    subprocess.run(["systemctl", "stop", SERVICE], timeout=60)
    freed = 0
    for rel in CACHE_DIRS:
        path = os.path.join(PROFILE, rel)
        try:
            freed += int(subprocess.run(["du", "-sk", path], capture_output=True,
                                        text=True, timeout=30).stdout.split()[0])
        except Exception:
            pass
        shutil.rmtree(path, ignore_errors=True)
    subprocess.run(["systemctl", "start", SERVICE], timeout=60)

    # Ждём, пока вещатель снова зайдёт в Mumble (до 60 секунд).
    for _ in range(30):
        time.sleep(2)
        try:
            if (fetch_health().get("broadcast") or {}).get("active"):
                break
        except Exception:
            pass

    for path, days in (("/tmp", 3), ("/var/tmp", 7)):
        try:
            subprocess.run(["find", path, "-mindepth", "1", "-maxdepth", "1",
                            "-mtime", "+%d" % days, "-exec", "rm", "-rf", "{}", "+"],
                           timeout=120)
        except Exception as error:
            log("cleanup %s error: %s" % (path, error))

    try:
        subprocess.run(["journalctl", "--vacuum-time=14d"], timeout=120,
                       capture_output=True)
    except Exception:
        pass

    state["clean"] = today
    log("daily cleanup: done, cache freed ~%d MB" % (freed // 1024))
    return True


def disk_free_gb():
    try:
        out = subprocess.run(["df", "-Pk", "/"], capture_output=True, text=True, timeout=10).stdout
        line = out.strip().splitlines()[-1].split()
        return int(line[3]) // 1024 // 1024
    except Exception:
        return None


def mumble_problem():
    """Проверка сердцебиения вещателя: жив ли его Mumble-клиент.

    Ловит случай, когда мост работает и кадры тишины идут, а сам
    Mumble-клиент завис или отвалился — тогда в эфире тишина.
    """
    try:
        with open(BROADCASTER_STATE, "r", encoding="utf-8") as fh:
            info = json.load(fh)
    except (OSError, ValueError):
        return "broadcaster state missing"
    age = time.time() - float(info.get("time") or 0)
    if age > 150:
        return "broadcaster state stale %ds" % age
    if not info.get("mumble_connected"):
        return "mumble disconnected"
    return None


def main():
    state = load_state()
    now = time.time()
    state["fails"] = int(state.get("fails", 0))
    state["last_restart"] = float(state.get("last_restart", 0))

    days = cert_days_left()
    state["cert_days"] = days
    if days is not None and days < 21:
        log("WARN certificate expires in %d days" % days)

    free_gb = disk_free_gb()
    if free_gb is not None and free_gb < 3:
        log("WARN low disk space: %s GB" % free_gb)

    try:
        cleaned = daily_cleanup(state, now)
    except Exception as error:
        log("cleanup failed: %s" % error)
        cleaned = False
    if cleaned:
        save_state(state)
        return 0

    rss = service_rss_mb()
    state["rss_mb"] = rss
    if rss > MAX_RSS_MB:
        if now - state["last_restart"] > RESTART_COOLDOWN:
            restart_broadcaster("memory %d MB > %d MB" % (rss, MAX_RSS_MB))
            state["last_restart"] = now
            state["fails"] = 0
            save_state(state)
            return 0
        log("memory %d MB > %d MB, waiting for cooldown" % (rss, MAX_RSS_MB))

    try:
        health = fetch_health()
    except Exception as error:
        state["fails"] += 1
        log("BRIDGE-ERROR %s (fails=%d)" % (error, state["fails"]))
        save_state(state)
        return 1

    broadcast = health.get("broadcast") or {}
    active = bool(broadcast.get("active"))
    frames = int(broadcast.get("frames") or 0)
    listeners = int(broadcast.get("listeners") or 0)
    channel = health.get("channel") or ""

    problem = None
    if not active:
        problem = "broadcast inactive"
    elif frames == int(state.get("frames", -1)) and listeners > 0:
        problem = "frames frozen"
    else:
        problem = mumble_problem()

    state["frames"] = frames
    state["listeners"] = listeners

    if problem:
        state["fails"] += 1
        log("%s (fails=%d, listeners=%d)" % (problem, state["fails"], listeners))
        if (state["fails"] >= FAILS_BEFORE_RESTART and
                now - state["last_restart"] > RESTART_COOLDOWN):
            restart_broadcaster(problem)
            state["fails"] = 0
            state["last_restart"] = now
    else:
        if state["fails"]:
            log("OK recovered (fails reset)")
        state["fails"] = 0
        log("OK active=%s frames=%d listeners=%d rss=%dMB channel=%s cert=%s disk=%sGB" %
            (active, frames, listeners, rss, channel, days, free_gb))

    save_state(state)
    return 0


if __name__ == "__main__":
    sys.exit(main())
