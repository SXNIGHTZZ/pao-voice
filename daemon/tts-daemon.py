# coding=utf-8
r"""tts-daemon —— 常驻嗓子：合成一次就不用再付启动的钱。

## 它解决什么

每念一句就重起一个进程、重新建一次连接，光启动就 1~2 秒，比合成本身还长。
这里让它常驻：**初始化只做一次**，客户端把一句文本丢过来就立刻返回，不等它播完。
插件那边因此能和模型生成同时进行——第一句文字到齐就出声，
而不是等整段回复写完才开始合成。

## 协议（裸 TCP，一行一条，UTF-8）

```
连接 127.0.0.1:47831 → 发一句文本 → 关连接（发完就关，不等回执）
```

| 发什么 | 效果 |
| --- | --- |
| `/ping` | 回一行 `pong`（探活用） |
| `/stop` | 掐掉正在念的，并清空队列 |
| `/silent on` / `/silent off` | 只合成不出声 / 恢复出声（不带参数就是翻转） |
| `/quit` | 进程退出 |
| 其它任意文本 | 当成一句话念出来 |

这个协议跟插件里 `net.createConnection(...).end(text)` 那一行严格对齐：
一行文本就是一句话，没有 HTTP、没有 JSON、没有请求头。

## 后端（默认 Windows 自带语音，零依赖、不联网）

| `--backend` | 要什么 | 适合 |
| --- | --- | --- |
| `sapi`（默认） | 什么都不用装，Windows 自带 SAPI5 | 装了就能听见；中文音色看系统语言包 |
| `edge` | `pip install edge-tts`，需要联网 | 想听更自然的中文（`zh-CN-XiaoxiaoNeural` 之类） |
| `cmd` | 你自己的合成器 | piper / sherpa-onnx / 自建服务 / 系统的 `say`、`espeak-ng` |

`--cmd "<命令>"` 的约定：**文本从 stdin 进去**。

- 命令往 stdout 吐音频字节 → 这里接过来播放（配合 `--cmd-format` / `--cmd-rate`）；
- 命令自己负责出声（stdout 空）→ 这里把它跑完就算说完。

不依赖任何模型文件、参考音、绝对路径。播放器在 PATH 里找（ffplay / mpv / afplay / aplay）。

## 用法

```sh
python tts-daemon.py                          # 起服务（默认 127.0.0.1:47831，SAPI 中文音色）
python tts-daemon.py --once '你好呀'           # 念一句就退出，不起服务
python tts-daemon.py --once '你好呀' --out a.wav   # 只落盘不出声（录样例）
python tts-daemon.py --backend edge --voice zh-CN-XiaoxiaoNeural
python tts-daemon.py --cmd 'piper -m zh_CN-huayan-medium.onnx --output-raw' --cmd-rate 22050
```

清洗：念的是给人听的，先去掉只有眼睛需要的壳（`**`、反引号、`#`、列表符、链接、
括号里的动作描述），代码块整块跳过。真正的「口语化」由写这句话的人负责，不在这里改写。
"""

from __future__ import annotations

import argparse
import base64
import os
import queue
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time

HOST = "127.0.0.1"
DEFAULT_PORT = 47831
MAX_REQUEST = 4 * 1024 * 1024      # 一次最多收 4 MB，防着谁往这儿灌一整本书
SOCKET_TIMEOUT = 5.0               # 客户端不关连接时的兜底：收够这么久就当说完了
HERE = os.path.dirname(os.path.abspath(__file__))


# ─────────────────────────── 文本清洗 ───────────────────────────


def clean(text: str) -> str:
    """把能念的字留下，把只有眼睛才需要的壳去掉。"""
    t = text
    t = re.sub(r"```.*?```", "，代码略，", t, flags=re.S)        # 代码块整块跳过
    t = re.sub(r"`[^`]*`", lambda m: m.group(0).strip("`"), t)   # 行内代码去反引号
    t = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", t)                   # 图片
    t = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", t)               # 链接留字
    t = re.sub(r"https?://\S+", "，链接，", t)                    # 裸链接别念
    t = re.sub(r"^\s{0,3}#{1,6}\s*", "", t, flags=re.M)          # 标题
    t = re.sub(r"^\s{0,3}[-*+]\s+", "", t, flags=re.M)           # 列表符
    t = re.sub(r"^\s{0,3}>\s?", "", t, flags=re.M)               # 引用
    t = t.replace("**", "").replace("__", "").replace("*", "")
    t = re.sub(r"[（(][^）)]*[）)]", "，", t)                     # 括号里的动作描述
    t = re.sub(r"[—–]{2,}", "，", t)
    t = re.sub(r"\.{3,}|…+", "，", t)
    t = re.sub(r"\s*\n+\s*", "，", t)
    t = re.sub(r"，{2,}", "，", t)
    t = re.sub(r"[ \t]+", " ", t)
    t = t.strip(" ，,。")
    if t and t[-1] not in "。！？!?":
        t += "。"
    return t


# ─────────────────────────── 播放 ───────────────────────────


def find_player():
    """在 PATH 里找一个能播音频的播放器。找不到就返回 None（只合成不播）。"""
    for name in ("ffplay", "mpv", "afplay", "aplay"):
        path = shutil.which(name)
        if path:
            return path, name
    return None


class Player:
    """边收边播：音频字节一到就往播放器嘴里灌，不等整段合成完。

    判据都在 `report()` 那一行里：只报「收了多少字节」是假绿灯——播放器没起来、
    中途被掐、解码失败，字节照样在收，耳朵里却一个音都没有。
    """

    def __init__(self, fmt, rate, volume, player, silent=False, keep_path=None,
                 on_first=None):
        self.fmt = fmt              # mp3 / wav / s16le
        self.rate = rate            # 只有裸 PCM 才用得上
        self.volume = volume
        self.player = player        # (path, kind) 或 None
        self.silent = silent
        self.keep_path = keep_path  # 旁证：音频另存一份，事后能对长度
        self.on_first = on_first    # 第一个音频字节到达时的回调（量延迟用）
        self.proc = None
        self.bytes_seen = 0
        self.write_fail = 0
        self.err = None
        self.stopped = False
        self.t_first = None
        self.ff_err_path = None     # ffplay 的 stderr 落这儿：它起不来时唯一的线索
        self.ff_err = None
        self._keep = open(keep_path, "wb") if keep_path else None
        self._buf = []              # 没有能流式读 stdin 的播放器时，先攒着最后播

    # —— 内部 ——

    def _spawn(self):
        if self.silent or not self.player:
            return
        path, kind = self.player
        if kind == "ffplay":
            cmd = [path, "-hide_banner", "-loglevel", "error", "-nodisp", "-autoexit"]
            if self.volume is not None:
                cmd += ["-volume", str(self.volume)]
            if self.fmt == "s16le":
                cmd += ["-f", "s16le", "-ar", str(self.rate), "-ch_layout", "mono"]
            elif self.fmt == "wav":
                cmd += ["-f", "wav"]
            else:
                cmd += ["-f", "mp3"]
            cmd += ["-i", "pipe:0"]
            fd, self.ff_err_path = tempfile.mkstemp(prefix="pao-tts-ffplayer-", suffix=".log")
            err = os.fdopen(fd, "wb")
            self.proc = subprocess.Popen(
                cmd, stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL, stderr=err,
            )
            err.close()
        elif kind == "mpv":
            self.proc = subprocess.Popen(
                [path, "--no-video", "--really-quiet", "-"],
                stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        else:
            self.proc = None        # afplay / aplay 只吃文件，攒完再放
        self.t_first = time.time()
        # 播放器起来的那一刻单独记一行：合成快不等于听得见，
        # 「第一个音从喇叭出来」= 这一行的时间，不是 [first] 那一行。
        log("[play] ms=%d" % int(self.t_first * 1000))

    def feed(self, data: bytes):
        if self.stopped or not data:
            return
        first = self.bytes_seen == 0
        self.bytes_seen += len(data)
        if self._keep:
            self._keep.write(data)
        if first and self.on_first:
            try:
                self.on_first(len(data))
            except Exception:
                pass
        if self.silent or not self.player:
            return
        if self.proc is None:
            self._spawn()
        if self.proc is not None and self.proc.stdin is not None:
            try:
                self.proc.stdin.write(data)
                self.proc.stdin.flush()
            except OSError as e:
                self.write_fail += 1
                if self.write_fail == 1:
                    log("[daemon] 写播放器失败：%r" % (e,))
        else:
            self._buf.append(data)

    def finish(self):
        if self.proc is not None:
            try:
                self.proc.stdin.close()
            except Exception:
                pass
            code = None
            try:
                code = self.proc.wait(timeout=120)
            except Exception:
                try:
                    self.proc.kill()
                except Exception:
                    pass
            self.proc = None
            if code not in (0, None):
                self.ff_err = "播放器退出码 %s：%s" % (code, self._read_ff_err())
        elif self._buf and self.player and not self.silent:
            self._play_buffered()
        if self._keep:
            self._keep.close()
            self._keep = None
        self._buf = []

    def _read_ff_err(self):
        if not self.ff_err_path:
            return "-"
        try:
            with open(self.ff_err_path, "r", encoding="utf-8", errors="replace") as f:
                s = f.read().strip()
            return s[-200:] if s else "播放器没有输出"
        except OSError:
            return "-"
        finally:
            try:
                os.unlink(self.ff_err_path)
            except OSError:
                pass

    def _play_buffered(self):
        """afplay / aplay 这条路：先落临时文件，再交给播放器。"""
        path, kind = self.player
        suffix = ".mp3" if self.fmt == "mp3" else (".wav" if self.fmt == "wav" else ".pcm")
        fd, tmp = tempfile.mkstemp(prefix="pao-tts-", suffix=suffix)
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(b"".join(self._buf))
            if kind == "afplay":
                subprocess.run([path, tmp], check=False,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            else:                   # aplay 吃裸 PCM
                cmd = [path, "-q"]
                if self.fmt == "s16le":
                    cmd += ["-f", "S16_LE", "-r", str(self.rate), "-c", "1"]
                cmd.append(tmp)
                subprocess.run(cmd, check=False,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        finally:
            try:
                os.unlink(tmp)
            except OSError:
                pass

    def kill(self):
        """掐断：置 stopped 挡住后续数据，再关掉正在放的进程。

        只关进程不置标志的话，合成那边还在继续送数据，下一块一到看见 proc 是 None
        就又开一个播放器接着放——等于没停，只咯噔一下。
        """
        self.stopped = True
        if self.proc is not None:
            try:
                self.proc.stdin.close()
            except Exception:
                pass
            try:
                self.proc.kill()
            except Exception:
                pass
            self.proc = None

    def report(self):
        flags = []
        if self.write_fail:
            flags.append("写播放器失败 %d 次" % self.write_fail)
        if self.ff_err:
            flags.append(self.ff_err)
        if self.err:
            flags.append("合成报错 %r" % (self.err,))
        if self.stopped:
            flags.append("被 /stop 掐断")
        return flags


# ─────────────────────────── 后端 ───────────────────────────


class SapiBackend:
    """Windows 自带语音（SAPI5），走一个常驻的 PowerShell 工。

    `sapi-worker.ps1` 只在启动时付一次 powershell 的启动钱，之后一句话只付合成钱。
    进出都用 base64 走管道：Windows 上管道默认是系统代码页，直接塞 UTF-8 中文
    会变成问号——那种「合成成功但一个字也听不见」的安静失败最难查。
    """

    name = "sapi"
    fmt = "wav"

    def __init__(self, voice="", rate=0):
        if sys.platform != "win32":
            raise SystemExit(
                "sapi 后端只有 Windows 有。换个后端：\n"
                "  --backend edge（需要 pip install edge-tts）\n"
                "  --cmd '<系统的 TTS 命令>'（比如 macOS 的 say、Linux 的 espeak-ng）"
            )
        script = os.path.join(HERE, "sapi-worker.ps1")
        if not os.path.isfile(script):
            raise SystemExit("找不到 %s —— sapi 后端需要它跟 tts-daemon.py 放在同一目录" % script)
        env = dict(os.environ)
        if voice:
            env["SAPI_VOICE"] = voice
        if rate:
            env["SAPI_RATE"] = str(rate)
        creation = 0
        if sys.platform == "win32":
            creation = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        self.proc = subprocess.Popen(
            ["powershell.exe", "-NoProfile", "-NonInteractive",
             "-ExecutionPolicy", "Bypass", "-File", script],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            env=env, creationflags=creation,
        )
        self.voice = voice or "（系统默认中文音色）"
        self._reader = self.proc.stdout
        ready = self._read_line(timeout=20)
        if not ready.startswith("READY"):
            err = self.proc.stderr.read().decode("utf-8", "replace")[:300]
            raise SystemExit("SAPI 工没起来：%r %s" % (ready, err))
        self.voice = ready[6:].strip() or self.voice

    def _read_line(self, timeout=None):
        import selectors
        line = bytearray()
        deadline = time.time() + (timeout or 30)
        while not line.endswith(b"\n"):
            if time.time() > deadline:
                break
            ch = self._reader.read(1)
            if not ch:
                break
            line += ch
        return line.decode("ascii", "replace").strip()

    def synth(self, text, player):
        payload = base64.b64encode(text.encode("utf-8"))
        try:
            self.proc.stdin.write(payload + b"\n")
            self.proc.stdin.flush()
        except OSError as e:
            player.err = "写 SAPI 工失败：%r" % (e,)
            return
        head = self._read_line(timeout=60)
        if not head or head.startswith("ERR"):
            player.err = head or "SAPI 工没回长度行"
            return
        try:
            want = int(head)
        except ValueError:
            player.err = "SAPI 工回了个看不懂的头：%r" % (head,)
            return
        left = want
        while left > 0 and not player.stopped:
            chunk = self._reader.read(min(65536, left))
            if not chunk:
                player.err = "SAPI 工中途断了（还差 %d 字节）" % left
                break
            left -= len(chunk)
            player.feed(chunk)

    def close(self):
        try:
            self.proc.stdin.write(b"QUIT\n")
            self.proc.stdin.flush()
        except Exception:
            pass
        try:
            self.proc.wait(timeout=5)
        except Exception:
            try:
                self.proc.kill()
            except Exception:
                pass


class EdgeBackend:
    """edge-tts：联网、免费、不用 API key，中文比系统音色自然。

    它的 `stream()` 边合成边吐音频块，所以播放器能立刻开工——
    「第一句很快出声」的后一半功劳在这一层（前一半在插件那边边生成边切句）。
    """

    name = "edge"
    fmt = "mp3"

    def __init__(self, voice="zh-CN-XiaoxiaoNeural", speed=1.0):
        try:
            import edge_tts  # noqa: F401
        except ImportError:
            raise SystemExit(
                "没装 edge-tts。装一个：pip install edge-tts\n"
                "不想装就用默认的 sapi 后端（Windows 自带语音），或者 --cmd 接自己的合成器。"
            )
        self.voice = voice
        pct = int(round((float(speed) - 1.0) * 100))
        self.rate = "%+d%%" % pct if pct else "+0%"

    def synth(self, text, player):
        import asyncio

        import edge_tts

        async def run():
            comm = edge_tts.Communicate(text, self.voice, rate=self.rate)
            async for chunk in comm.stream():
                if player.stopped:
                    return
                if chunk.get("type") == "audio" and chunk.get("data"):
                    player.feed(chunk["data"])

        try:
            asyncio.run(run())
        except Exception as e:                  # 断网、被限流、音色名写错都落这儿
            player.err = str(e)

    def close(self):
        pass


class CmdBackend:
    """把文本从 stdin 喂给你自己的合成器；它往 stdout 吐音频，这里接过来播。

    stdout 一个字节都不吐也没关系——说明那个命令自己负责出声（`say`、`espeak-ng` 之类），
    这里把它当「跑完就算说完」。
    """

    name = "cmd"

    def __init__(self, cmd, out_format="s16le", out_rate=22050):
        self.cmd = cmd
        self.fmt = out_format
        self.rate = out_rate

    def synth(self, text, player):
        creation = getattr(subprocess, "CREATE_NO_WINDOW", 0) if sys.platform == "win32" else 0
        try:
            proc = subprocess.Popen(
                self.cmd, shell=True, stdin=subprocess.PIPE,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=creation,
            )
        except Exception as e:
            player.err = str(e)
            return
        try:
            proc.stdin.write(text.encode("utf-8"))
            proc.stdin.close()
        except OSError:
            pass
        while True:
            if player.stopped:
                try:
                    proc.kill()
                except Exception:
                    pass
                return
            chunk = proc.stdout.read(16384)
            if not chunk:
                break
            player.feed(chunk)
        err = proc.stderr.read()
        code = proc.wait()
        proc.stdout.close()
        proc.stderr.close()
        if code != 0:
            player.err = "命令退出码 %s：%s" % (
                code, err.decode("utf-8", "replace").strip()[-200:])

    def close(self):
        pass


# ─────────────────────────── 服务 ───────────────────────────


class Daemon:
    def __init__(self, backend, volume, silent=False, out_path=None, player_hint=None):
        self.backend = backend
        self.volume = volume
        self.silent = silent
        self.out_path = out_path       # 给了就只落盘、不播放（录样例用）
        self.q = queue.Queue()
        self.current = None
        self.lock = threading.Lock()
        self.player = None if out_path else player_hint
        self.stats = {"spoken": 0, "bytes": 0, "dropped": 0}
        self.started_at = time.time()

    # —— 队列 ——

    def say(self, text, force_silent=None):
        text = clean(text)
        if len(text) <= 1:
            self.stats["dropped"] += 1
            return False
        self.q.put((text, self.silent if force_silent is None else force_silent))
        return True

    def stop(self):
        with self.lock:
            if self.current:
                self.current.kill()
        while not self.q.empty():
            try:
                self.q.get_nowait()
                self.stats["dropped"] += 1
            except queue.Empty:
                break

    def worker(self):
        while True:
            item = self.q.get()
            try:
                self._speak_one(*item)
            finally:
                self.q.task_done()

    def _speak_one(self, text, silent):
        fmt = self.backend.fmt
        rate = getattr(self.backend, "rate", None) if fmt == "s16le" else None
        t_audio = []

        def on_first(nbytes):
            t_audio.append((time.time(), nbytes))
            log("[first] ms=%d bytes=%d" % (int(t_audio[0][0] * 1000), nbytes))

        pl = Player(fmt, rate or 22050, self.volume, self.player,
                    silent=silent, keep_path=self.out_path, on_first=on_first)
        with self.lock:
            self.current = pl
        t0 = time.time()
        self.backend.synth(text, pl)
        # 「首块」= 第一个音频字节到手的时间。不播放时（--out / --silent）播放器根本没起，
        # t_first 是空的，就退回 on_first 记的那个时刻——别把它报成 -1，那看着像没合成。
        if pl.t_first:
            first = (pl.t_first - t0) * 1000
        elif t_audio:
            first = (t_audio[0][0] - t0) * 1000
        else:
            first = -1
        pl.finish()
        with self.lock:
            self.current = None
        self.stats["spoken"] += 1
        self.stats["bytes"] += pl.bytes_seen
        head = " ".join(text.split())[:18]
        log("[daemon] %s「%s%s」%s %d 字节，首块 %.0fms，总 %.2fs%s%s" % (
            time.strftime("%H:%M:%S"), head, "…" if len(text) > 18 else "",
            "静音合成" if silent else "念完",
            pl.bytes_seen, first, time.time() - t0,
            ("（" + "；".join(pl.report()) + "）") if pl.report() else "，无异常",
            ("，落盘 " + self.out_path) if self.out_path else "",
        ))
        log("[done] ms=%d bytes=%d" % (int(time.time() * 1000), pl.bytes_seen))

    # —— 连接处理 ——

    def serve(self, port):
        threading.Thread(target=self.worker, daemon=True).start()
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            srv.bind((HOST, port))
        except OSError as e:
            log("[daemon] 端口 %d 起不来：%s（换个 --port，或先关掉占着它的进程）" % (port, e))
            raise SystemExit(3)
        srv.listen(16)
        log("[daemon] 就绪 tcp://%s:%d（后端 %s，音色 %s）" % (
            HOST, port, self.backend.name, getattr(self.backend, "voice", "-")))
        while True:
            conn, _ = srv.accept()
            threading.Thread(target=self.handle, args=(conn,), daemon=True).start()

    def handle(self, conn):
        try:
            conn.settimeout(SOCKET_TIMEOUT)
            data = b""
            while len(data) < MAX_REQUEST:
                try:
                    chunk = conn.recv(65536)
                except socket.timeout:
                    break
                if not chunk:
                    break
                data += chunk
            line = data.decode("utf-8", "replace").strip()
            if not line:
                return
            # 时间戳带 epoch 毫秒：test-latency.mjs 靠它算「第一段文字到达 → 这里收到」的差值
            log("[req] ms=%d %s %d 字：%s" % (int(time.time() * 1000), time.strftime("%H:%M:%S"),
                                              len(line), " ".join(line.split())[:12]))
            low = line.lower()
            if low == "/ping":
                try:
                    conn.sendall(b"pong\n")
                except OSError:
                    pass
                return
            if low == "/stop":
                self.stop()
                return
            if low.startswith("/silent"):
                parts = low.split()
                if len(parts) > 1:
                    self.silent = parts[1] in ("on", "1", "true", "yes")
                else:
                    self.silent = not self.silent
                log("[daemon] silent=%s" % self.silent)
                return
            if low == "/quit":
                log("[daemon] /quit")
                os._exit(0)
            self.say(line)
        except Exception as e:                  # 一个连接出错不能带崩整个服务
            log("[daemon] 处理连接出错：%r" % (e,))
        finally:
            try:
                conn.close()
            except Exception:
                pass


# ─────────────────────────── 入口 ───────────────────────────

_LOG_FH = None


def log(msg):
    line = str(msg)
    print(line, flush=True)
    if _LOG_FH:
        try:
            _LOG_FH.write(line + "\n")
            _LOG_FH.flush()
        except Exception:
            pass


def main(argv=None):
    ap = argparse.ArgumentParser(
        description="常驻嗓子：收一句文本就合成 + 播放（裸 TCP 一行一条）",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    ap.add_argument("--port", type=int, default=DEFAULT_PORT, help="监听端口，默认 47831")
    ap.add_argument("--backend", choices=["sapi", "edge", "cmd"], default=None,
                    help="合成后端，默认 sapi（Windows 自带语音）；给了 --cmd 就自动变 cmd")
    ap.add_argument("--voice", default="",
                    help="音色名：sapi 用系统音色名（留空=第一个中文音色），edge 用 zh-CN-XiaoxiaoNeural 这类")
    ap.add_argument("--speed", type=float, default=1.0,
                    help="语速倍率，1.0 原速。edge 换算成百分比，sapi 换算成 -10..10 的档")
    ap.add_argument("--rate", type=int, default=None,
                    help="sapi 的 Rate（-10..10），给了就压过 --speed")
    ap.add_argument("--volume", type=int, default=60, help="ffplay 音量 0-100，默认 60")
    ap.add_argument("--cmd", default=None,
                    help='换自己的合成器：文本从 stdin 进，音频字节从 stdout 出。例：--cmd "espeak-ng -v cmn"')
    ap.add_argument("--cmd-format", default="s16le", choices=["s16le", "wav", "mp3"],
                    help="--cmd 吐出来的音频格式，默认 s16le（裸 PCM）")
    ap.add_argument("--cmd-rate", type=int, default=22050,
                    help="--cmd 吐 s16le 时的采样率，默认 22050")
    ap.add_argument("--silent", action="store_true", help="只合成不出声")
    ap.add_argument("--out", default=None,
                    help="把合成结果存到这个文件（不播放）。配合 --once 录样例用")
    ap.add_argument("--once", default=None,
                    help="只合成这一句然后退出，不起服务（自检 / 录样例）")
    ap.add_argument("--log", default=None, help="日志另存一份到这个文件")
    a = ap.parse_args(argv)

    global _LOG_FH
    try:                                     # Windows 控制台默认 cp936，中文会炸
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    if a.log:
        os.makedirs(os.path.dirname(os.path.abspath(a.log)) or ".", exist_ok=True)
        _LOG_FH = open(a.log, "a", encoding="utf-8", buffering=1)

    backend_name = a.backend or ("cmd" if a.cmd else "sapi")
    if backend_name == "cmd":
        if not a.cmd:
            raise SystemExit('--backend cmd 需要同时给 --cmd "<命令>"')
        backend = CmdBackend(a.cmd, a.cmd_format, a.cmd_rate)
    elif backend_name == "edge":
        backend = EdgeBackend(a.voice or "zh-CN-XiaoxiaoNeural", a.speed)
    else:
        sapi_rate = a.rate
        if sapi_rate is None:
            sapi_rate = int(round((float(a.speed) - 1.0) * 10))
        backend = SapiBackend(a.voice, sapi_rate)

    player = None
    if not a.out and not a.silent:
        player = find_player()
        if not player:
            log("[daemon] 找不到播放器（ffplay / mpv / afplay / aplay 都没有），这次只合成不出声")
            log("[daemon] 装一个：winget install Gyan.FFmpeg ／ brew install ffmpeg ／ apt install ffmpeg")

    d = Daemon(backend, a.volume, silent=a.silent, out_path=a.out, player_hint=player)

    if a.once:
        if not d.say(a.once, force_silent=bool(a.out) or a.silent):
            log("[daemon] 这句清洗完太短，没念")
            return 1
        threading.Thread(target=d.worker, daemon=True).start()
        d.q.join()
        try:
            backend.close()
        except Exception:
            pass
        return 0

    try:
        d.serve(a.port)
    except KeyboardInterrupt:
        log("\n[daemon] 收工")
    finally:
        try:
            backend.close()
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
