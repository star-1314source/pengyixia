"""Vokie 转写 → 念头池 的小桥。

原理：Vokie 说完整理好的文字时会先放进剪贴板（随后模拟 Ctrl+V 粘贴，
有些应用会再把剪贴板还原）。这里用 Windows 剪贴板监听（WM_CLIPBOARDUPDATE）
抓住那一瞬间的新文字，直接 POST 给本机念头池服务的 /api/idea，成为池子里的一颗粒子。

不依赖焦点窗口，也不要求 voice.html 开着。
用法：python vokie_bridge.py                     （默认发给 http://127.0.0.1:8791/api/idea）
      python vokie_bridge.py --api http://127.0.0.1:9000/api/idea
      python vokie_bridge.py --once              （只测一次当前剪贴板）
日志默认写到本项目 data/bridge.log，可用 --log 或环境变量 PENGYIXIA_BRIDGE_LOG 指定。
"""
import argparse
import ctypes
import ctypes.wintypes as wt
import json
import os
import sys
import time
import urllib.request

ROOT = os.path.dirname(os.path.abspath(__file__))
API = os.environ.get("PENGYIXIA_API") or "http://127.0.0.1:8791/api/idea"
LOG = os.environ.get("PENGYIXIA_BRIDGE_LOG") or os.path.join(ROOT, "data", "bridge.log")
WM_CLIPBOARDUPDATE = 0x031D

user32 = ctypes.windll.user32
kernel32 = ctypes.windll.kernel32
user32.OpenClipboard.argtypes = [wt.HWND]
user32.OpenClipboard.restype = wt.BOOL
user32.GetClipboardData.argtypes = [wt.UINT]
user32.GetClipboardData.restype = wt.HANDLE
user32.CloseClipboard.restype = wt.BOOL
user32.GetClipboardSequenceNumber.restype = wt.DWORD
kernel32.GlobalLock.argtypes = [wt.HANDLE]
kernel32.GlobalLock.restype = ctypes.c_void_p
kernel32.GlobalUnlock.argtypes = [wt.HANDLE]
user32.SetWindowLongPtrW.restype = ctypes.c_void_p
user32.SetWindowLongPtrW.argtypes = [wt.HWND, ctypes.c_int, ctypes.c_void_p]
user32.CallWindowProcW.restype = ctypes.c_ssize_t
user32.CallWindowProcW.argtypes = [ctypes.c_void_p, wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]

WNDPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM)


class WNDCLASSW(ctypes.Structure):
    _fields_ = [
        ("style", wt.UINT),
        ("lpfnWndProc", WNDPROC),
        ("cbClsExtra", ctypes.c_int),
        ("cbWndExtra", ctypes.c_int),
        ("hInstance", wt.HINSTANCE),
        ("hIcon", wt.HANDLE),
        ("hCursor", wt.HANDLE),
        ("hbrBackground", wt.HANDLE),
        ("lpszMenuName", wt.LPCWSTR),
        ("lpszClassName", wt.LPCWSTR),
    ]


user32.RegisterClassW.argtypes = [ctypes.POINTER(WNDCLASSW)]
user32.RegisterClassW.restype = ctypes.c_ushort
user32.CreateWindowExW.restype = wt.HWND
user32.CreateWindowExW.argtypes = [wt.DWORD, wt.LPCWSTR, wt.LPCWSTR, wt.DWORD, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.HWND, wt.HANDLE, wt.HINSTANCE, wt.HANDLE]
user32.AddClipboardFormatListener.argtypes = [wt.HWND]
user32.DefWindowProcW.restype = ctypes.c_ssize_t
user32.DefWindowProcW.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]


def log(msg):
    line = time.strftime("%H:%M:%S ") + msg
    print(line, flush=True)
    try:
        os.makedirs(os.path.dirname(LOG), exist_ok=True)
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def read_clipboard():
    for _ in range(5):
        if not user32.OpenClipboard(None):
            time.sleep(0.01)
            continue
        try:
            h = user32.GetClipboardData(13)  # CF_UNICODETEXT
            if not h:
                return ""
            kernel32.GlobalLock.restype = ctypes.c_void_p
            p = kernel32.GlobalLock(h)
            try:
                return ctypes.wstring_at(p) if p else ""
            finally:
                kernel32.GlobalUnlock(h)
        finally:
            user32.CloseClipboard()
    return ""


def post_idea(text):
    data = json.dumps({"text": text}, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(API, data=data, headers={"Content-Type": "application/json"}, method="POST")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(req, timeout=8) as r:
        j = json.loads(r.read().decode("utf-8"))
    return j


class Bridge:
    def __init__(self):
        self.last_seq = user32.GetClipboardSequenceNumber()
        self.seen = {self._norm(read_clipboard())}
        self.seen.discard("")

    @staticmethod
    def _norm(s):
        return " ".join((s or "").split())

    def on_clip(self):
        seq = user32.GetClipboardSequenceNumber()
        if seq == self.last_seq:
            return
        self.last_seq = seq
        time.sleep(0.03)  # 等写入方 CloseClipboard
        text = self._norm(read_clipboard())
        if len(text) < 2 or len(text) > 300:
            return
        # 还原旧剪贴板 / 重复内容不重复投喂
        if text in self.seen:
            return
        self.seen.add(text)
        if len(self.seen) > 200:
            self.seen = set(list(self.seen)[-80:])
        try:
            j = post_idea(text)
            log(f"进池了: {j.get('title')} ({j.get('kind')} 完善{j.get('maturity')}) ← {text[:40]}")
        except Exception as e:  # noqa: BLE001
            log(f"没丢进去: {e} ← {text[:40]}")

    def run(self):
        hinst = kernel32.GetModuleHandleW(None)
        wc = WNDCLASSW()
        self._proc_ref = WNDPROC(lambda h, m, w, l: self._proc(h, m, w, l))
        wc.lpfnWndProc = self._proc_ref
        wc.hInstance = hinst
        wc.lpszClassName = "VokiePoolBridge"
        if not user32.RegisterClassW(ctypes.byref(wc)):
            raise ctypes.WinError()
        hwnd = user32.CreateWindowExW(0, wc.lpszClassName, "bridge", 0, 0, 0, 0, 0, None, None, hinst, None)
        if not hwnd:
            raise ctypes.WinError()
        if not user32.AddClipboardFormatListener(hwnd):
            raise ctypes.WinError()
        log("剪贴板桥已就绪：Vokie 转写出的文字会自动进念头池")
        msg = wt.MSG()
        while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))

    def _proc(self, hwnd, msg, wparam, lparam):
        try:
            if msg == WM_CLIPBOARDUPDATE:
                log("收到剪贴板更新")
                self.on_clip()
                return 0
        except Exception as e:  # noqa: BLE001
            log(f"处理剪贴板更新出错: {e!r}")
            return 0
        return user32.DefWindowProcW(hwnd, msg, wparam, lparam)


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Vokie 整理好的文字（剪贴板）→ 碰一下念头池")
    ap.add_argument("--api", default=API, help="入池接口地址（默认 %(default)s）")
    ap.add_argument("--log", default=LOG, help="日志文件路径（默认 %(default)s）")
    ap.add_argument("--once", action="store_true", help="只把当前剪贴板内容发一次后退出")
    args = ap.parse_args()
    API, LOG = args.api, args.log
    if args.once:
        t = " ".join(read_clipboard().split())
        print("剪贴板:", t[:80] or "(空)")
        if len(t) >= 2:
            print(json.dumps(post_idea(t), ensure_ascii=False))
        sys.exit(0)
    Bridge().run()
