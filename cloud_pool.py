#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""cloud_pool.py — 「碰一下」念头池的云端引擎（纯标准库，无第三方依赖）。

背景（见 README）：前端的物理层在 app.js 里、由浏览器每一帧计算。为了让
AI Passport 这类 240x320、三颗按键的小设备也能看到「念头在池子里漂、撞上、
合上」，把物理层和判断队列搬到服务端：

  - 世界坐标固定 1000 x 1000 的环形（torus）平面，与屏幕无关；
  - 不需要常驻进程：每次有请求进来时按流逝的时间「补算」物理（lazy tick），
    所以放学生机、函数计算都行；
  - 模型判断仍然只在服务端做：key 留在服务器，设备只拿压缩过的 JSON；
  - 状态落盘到 data/pool_state.json，重启不丢池子。

供 server.py 调用：Pool(path, judge=None)。judge 为 None 时走演示启发式。
"""
import json
import math
import os
import random
import re
import threading
import time
from collections import deque
from pathlib import Path

# ---------------- 物理常数（与 app.js 同源，单位换算成 1000x1000 世界） ----------------
W = 1000.0
H = 1000.0
HALF_W = W / 2.0
HALF_H = H / 2.0
WSCALE = 1000.0 / 760.0          # app.js 的像素尺寸 → 世界单位（约 1.316）
STEP_DT = 1.0 / 30.0             # 30Hz 步进足够（速度 ~95 单位/秒，每步 3 单位，不穿模）
MAX_CATCHUP_S = 30.0             # 单次请求最多补算 30 秒，防卡死
KEY_HZ = 6.0                     # 实时模式关键帧率：每 166.7ms 记一帧（设备端插值到 60fps）
FRAME_EVERY_STEPS = int(round((1.0 / KEY_HZ) / STEP_DT))   # = 5 个物理步一帧，帧间隔严格 166.7ms
RING_S = 90.0                    # 关键帧环形缓冲保留时长（秒）
MAX_CHUNK = 120                  # /api/stream 单次最多返回帧数
STREAM_BUDGET_B = 6400           # 单次响应帧数据上限（字节估算），防粒子多时超过设备缓冲/截断线
CONTACT_MIN = 2.4 * WSCALE       # 触发判断的最小接近速度（对应 app.js 的 2.4）
PAIR_RETRY_S = 90.0              # 没合上的配对 90 秒后可重判
TEMP_DEFAULT = 55.0
DIFF_DEFAULT = 68.0
SIZE_DEFAULT = 2.15        # 粒子放大两档（屏上直径约 30px，圆内放得下两字简称）

CAT_KEYS = ("method", "creative", "guess", "reason", "req")
CAT_ID = {k: i for i, k in enumerate(CAT_KEYS)}
KIND_CODE = {"idea": 0, "fragment": 1, "merged": 2}
REL_LIST = ("同构", "互补", "冲突", "替代", "量变")
REL_CODE = {r: i for i, r in enumerate(REL_LIST)}


def clamp(v, a, b):
    return min(b, max(a, v))


def strip(s):
    return re.sub(r"\s+", " ", str(s or "")).strip()


def base_for_kind(kind):
    if kind == "fragment":
        return 37.0 * WSCALE
    if kind == "merged":
        return 23.5 * WSCALE
    return 29.0 * WSCALE


# ---------------- 本地启发式（演示模式 / 分类猜测；移植自 app.js） ----------------

def guess_kind(text):
    s = strip(text)
    if re.match(r"^(每次|每当|如果|要是|也许|或许|有点|突然|忽然|为什么|怎么|能不能|是不是|要不要|记得|想到|想起)", s):
        return "fragment"
    if re.search(r"[?？…]$", s) and len(s) < 32:
        return "fragment"
    if len(s) < 14:
        return "fragment"
    return "idea"


def first_clause(text, n):
    t = strip(text)
    parts = [x.strip() for x in re.split(r"[，。；;、：:,！？!?\n]", t) if x.strip()]
    first = parts[0] if parts else t
    return first[:n]


def guess_maturity(text):
    s = strip(text)
    m = 4 if len(s) >= 90 else 3 if len(s) >= 50 else 2 if len(s) >= 24 else 1
    if re.search(r"[→：:]|比如|因为|所以|步骤|先.+再", s) and m < 4:
        m += 1
    return clamp(m, 1, 4)


def guess_frag_cat(text):
    s = strip(text)
    if re.search(r"必须|不能|不要|只能|一定|至少|最多|绝不|底线|约束|原则|非得|得先|就该|应该|要求|禁止|严禁", s):
        return "req"
    if re.search(r"要是|如果|假如|万一|也许|或许|说不定|会不会|是不是就能|能不能|猜想|可能|估计", s):
        return "guess"
    if re.search(r"办法|方法|步骤|流程|机制|实现|做法|用[^，。；]{0,10}(来|去|把)|先[^，。；]{0,12}再|通过|借助|按[^，。；]{0,8}(排|分|记|走|推|放)|算法|策略", s):
        return "method"
    if re.search(r"每次|每当|总是|都会|发现|注意|看到|现象|规律|通常|因为|所以|之所以|源于|想到|卡在|卡住|堵|纠结|难在|却|但是|可惜|问题|不知道|不会|没法|拖延|麻烦", s):
        return "reason"
    return "creative"


STOP_BG = set("""一个 这个 那个 可以 就是 不是 什么 如果 然后 因为 所以 自己 我们 他们 没有 已经
还是 或者 一下 有点 每次 时候 东西 这样 那样 这些 那些 比较 其实 可能 应该 需要 不要 不能 不会 只是
但是 而且 不过 的话 它们 两边 一边 另一边""".split())


def tokens_of(text):
    s = str(text or "").lower()
    out = set()
    for m in re.finditer(r"[\u4e00-\u9fff]+", s):
        w = m.group(0)
        if len(w) == 1:
            out.add(w)
            continue
        for i in range(len(w) - 1):
            bg = w[i:i + 2]
            if bg not in STOP_BG:
                out.add(bg)
    for m in re.finditer(r"[a-z][a-z0-9-]+", s):
        out.add(m.group(0))
    return out


def describe(p):
    return "「%s」：%s" % (p["title"], p["text"])


def demo_judge(a, b):
    ta = tokens_of(describe(a))
    tb = tokens_of(describe(b))
    shared = [x for x in ta if x in tb]
    if not shared:
        return {"link": False, "score": 18, "relation": "无", "bridge": "", "label": ""}
    jac = len(shared) / max(1, len(ta) + len(tb) - len(shared))
    if jac > 0.55:
        return {"link": False, "score": 28, "relation": "无", "bridge": "", "label": ""}
    rel = REL_LIST[(ord(shared[0][0]) + len(shared)) % len(REL_LIST)]
    s = shared[0].upper() if re.fullmatch(r"[a-z0-9-]+", shared[0]) else shared[0]
    label = ("%s×%s" % (a["title"][:4], b["title"][:4]))[:10]
    score = round(clamp(58 + len(shared) * 4 + (0.55 - jac) * 46, 50, 92))
    bridge = ("它们都绕不开「%s」：一边是「%s」，另一边是「%s」——把这两半并起来，也许能补出一个新的方向。"
              % (s, a["title"][:10], b["title"][:10]))
    return {"link": True, "score": score, "relation": rel, "bridge": bridge, "label": label}


def norm_result(raw):
    """把 judge 的返回规整成统一形状（同 server.py 的 _norm_result）。"""
    if not isinstance(raw, dict):
        return {"link": False, "score": 0, "relation": "无", "bridge": "", "label": ""}
    link = raw.get("link")
    if isinstance(link, str):
        link = link.strip().lower() in ("true", "1", "yes", "y")
    link = bool(link)
    relation = str(raw.get("relation") or "").strip()
    bridge = str(raw.get("bridge") or "").strip()
    label = str(raw.get("label") or "").strip()
    try:
        score = int(round(float(raw.get("score", 0))))
    except Exception:
        score = 0
    score = clamp(score, 0, 100)
    if not link or not bridge:
        return {"link": False, "score": min(score, 54), "relation": "无", "bridge": "", "label": ""}
    if relation not in REL_LIST:
        relation = "互补"
    return {"link": True, "score": score, "relation": relation, "bridge": bridge[:120], "label": label[:12]}


def pair_key(a_id, b_id):
    return a_id + "|" + b_id if a_id < b_id else b_id + "|" + a_id


# ---------------- 引擎 ----------------

class Pool:
    def __init__(self, path, judge=None, now=None):
        self.path = Path(path)
        self.judge = judge              # callable({"kind","maturity","desc"}, {...}) -> dict | None
        self.lock = threading.RLock()
        self.particles = []
        self.pairs = {}
        self.temp = TEMP_DEFAULT
        self.diff = DIFF_DEFAULT
        self.size_scale = SIZE_DEFAULT
        self.seq = 1
        self.bumps = 0
        self.merges = 0
        self.recent = []
        self._queue = []
        self._worker = None
        self._last_tick = time.time() if now is None else now
        self._last_save = 0.0
        # 实时模式：后台线程按 30Hz 推进物理，按 6Hz 把关键帧写进环形缓冲，
        # 设备延迟几秒接入、一次拉一段，自己插值播放（见 start_realtime / stream）。
        self.frames = deque(maxlen=int(RING_S * KEY_HZ) + 8)
        self._rt_thread = None
        self._rt_stop = None
        self._realtime = False
        self._num_seq = 0
        self._last_frame_ms = 0
        self._frame_tick = 0
        self.fx_events = deque(maxlen=600)   # (结束时刻ms, 紧凑事件列表)：冲击波环/闪白
        self.hitstop_until = 0.0             # 帧顿截止（epoch 秒）：期间不推物理、帧照记
        self._load()

    # ---------- 持久化 ----------

    def _load(self):
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except Exception:
            return
        if not isinstance(raw, dict):
            return
        self.seq = int(raw.get("seq") or 1)
        self.temp = float(raw.get("temp", TEMP_DEFAULT))
        self.diff = float(raw.get("diff", DIFF_DEFAULT))
        self.size_scale = float(raw.get("size", SIZE_DEFAULT))
        self.bumps = int(raw.get("bumps") or 0)
        self.merges = int(raw.get("merges") or 0)
        self.pairs = raw.get("pairs") if isinstance(raw.get("pairs"), dict) else {}
        self.recent = raw.get("recent") if isinstance(raw.get("recent"), list) else []
        parts = raw.get("particles")
        if isinstance(parts, list):
            for p in parts:
                q = _norm_particle(p)
                if q:
                    q["num"] = self._next_num()
                    self.particles.append(q)

    def save(self):
        with self.lock:
            self._save_locked()

    def _save_locked(self):
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            data = {
                "v": 1, "seq": self.seq, "temp": self.temp, "diff": self.diff, "size": self.size_scale,
                "bumps": self.bumps, "merges": self.merges, "pairs": self.pairs,
                "recent": self.recent[-12:],
                "particles": [self._ser(p) for p in self.particles],
                "saved_at": int(time.time()),
            }
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
            os.replace(str(tmp), str(self.path))
            self._last_save = time.time()
        except Exception:
            pass

    @staticmethod
    def _ser(p):
        o = {
            "id": p["id"], "kind": p["kind"], "title": p["title"], "text": p.get("text") or "",
            "maturity": p["maturity"],
            "x": round(p["x"], 1), "y": round(p["y"], 1),
            "vx": round(p["vx"], 1), "vy": round(p["vy"], 1),
            "base_v": round(p.get("base_v") or 0, 1), "born_at": p.get("born_at") or 0,
        }
        if p["kind"] == "fragment":
            o["cat"] = p.get("cat") or "creative"
        if p["kind"] == "merged":
            o["relation"] = p.get("relation") or ""
            o["bridge"] = p.get("bridge") or ""
            o["parents"] = p.get("parents") or []
        return o

    # ---------- 基础量 ----------

    def temp_mult(self):
        return 0.12 + clamp(self.temp, 0, 100) / 100.0 * 4.4

    def density(self):
        return clamp(math.sqrt(10.0 / max(10.0, len(self.particles))), 0.65, 1.0)

    def _radius(self, p, dens):
        m = max(1, int(p.get("maturity") or 1))
        k = p["kind"]
        if k == "fragment":
            base = 12.0 + m * 3.1      # 碎片：小而轻，做层次的低档
        elif k == "merged":
            base = 25.0 + m * 6.1      # 合并体：明显更大，做层次的高档
        else:
            base = 16.0 + m * 5.0      # 成品想法：中等
        r = base * WSCALE * dens * self.size_scale
        cap = 42.0 * (self.size_scale or 1.0)   # 合并体半径封顶，不随合并次数一直长大
        if k == "merged" and r > cap:
            r = cap
        return r

    def _new_id(self):
        self.seq += 1
        base36 = "0123456789abcdefghijklmnopqrstuvwxyz"

        def b36(n):
            s = ""
            while True:
                s = base36[n % 36] + s
                n //= 36
                if n == 0:
                    return s
        return "p" + b36(self.seq) + "".join(random.choice(base36) for _ in range(3))

    def _next_num(self):
        """稳定的短数字编号：帧里用它对上同一颗粒子做插值（id 字符串太长）。"""
        self._num_seq += 1
        return self._num_seq

    def _get(self, pid):
        for p in self.particles:
            if p["id"] == pid:
                return p
        return None

    # ---------- 物理 ----------

    def _drift(self, p):
        ang = random.random() * math.tau
        v = (p.get("base_v") or base_for_kind(p["kind"])) * self.temp_mult()
        return math.cos(ang) * v, math.sin(ang) * v

    def _step(self, dt):
        ps = self.particles
        n = len(ps)
        if n == 0:
            return
        tm = self.temp_mult()
        dens = self.density()
        for p in ps:
            p["r"] = self._radius(p, dens)
            vx, vy = p["vx"], p["vy"]
            sp = math.hypot(vx, vy)
            base = (p.get("base_v") or base_for_kind(p["kind"])) * tm
            if sp > 1e-4:
                k = 1.3 if sp > base else 0.4
                f = (base + (sp - base) * math.exp(-k * dt)) / sp
                vx *= f
                vy *= f
            else:
                vx, vy = self._drift(p)
            p["vx"] = vx
            p["vy"] = vy
            p["x"] = (p["x"] + vx * dt) % W
            p["y"] = (p["y"] + vy * dt) % H

        for i in range(n):
            a = ps[i]
            ra = a["r"]
            for j in range(i + 1, n):
                b = ps[j]
                rb = b["r"]
                dx = b["x"] - a["x"]
                dy = b["y"] - a["y"]
                if dx > HALF_W:
                    dx -= W
                elif dx < -HALF_W:
                    dx += W
                if dy > HALF_H:
                    dy -= H
                elif dy < -HALF_H:
                    dy += H
                min_d = ra + rb
                d2 = dx * dx + dy * dy
                if d2 >= min_d * min_d:
                    continue
                d = math.sqrt(d2)
                if d < 1e-4:
                    dx, dy, d = 1.0, 0.0, 1.0
                nx, ny = dx / d, dy / d
                ma = ra * ra
                mb = rb * rb
                inva, invb = 1.0 / ma, 1.0 / mb
                invs = inva + invb
                overlap = min_d - d
                a["x"] = (a["x"] - nx * overlap * (inva / invs)) % W
                a["y"] = (a["y"] - ny * overlap * (inva / invs)) % H
                b["x"] = (b["x"] + nx * overlap * (invb / invs)) % W
                b["y"] = (b["y"] + ny * overlap * (invb / invs)) % H
                rel_n = (b["vx"] - a["vx"]) * nx + (b["vy"] - a["vy"]) * ny
                if rel_n < 0:
                    e = 0.92
                    jimp = -(1 + e) * rel_n / invs
                    a["vx"] -= jimp * nx * inva
                    a["vy"] -= jimp * ny * inva
                    b["vx"] += jimp * nx * invb
                    b["vy"] += jimp * ny * invb
                    if -rel_n >= CONTACT_MIN:
                        self._on_contact(a, b, -rel_n)

    # ---------- 碰撞特效（复刻 app.js）：冲击波环 / 闪白 / 帧顿 ----------

    def _add_ring(self, x, y, r0, r1, dur, col, width, alpha):
        t_ms = int(time.time() * 1000)
        payload = [0, t_ms, int(round(x)), int(round(y)), int(round(r0)), int(round(r1)),
                   int(dur), col, int(round(width * 10)), int(round(alpha * 100))]
        self.fx_events.append((t_ms + dur, payload))

    def _add_flash(self, alpha, min_gap=0.0):
        now = time.time()
        if min_gap and now - getattr(self, "_last_flash", 0.0) < min_gap:
            return
        self._last_flash = now
        t_ms = int(now * 1000)
        dur = int(alpha / 2.4 * 1000)     # 原版：flashAlpha 按 2.4/s 衰减
        self.fx_events.append((t_ms + dur, [1, t_ms, int(round(alpha * 100)), dur]))

    def _impact_fx(self, x, y, strength, big=False):
        """一次接触/合并的视觉冲击：两道扩散环 + 帧顿。

        整屏闪白（_add_flash）已停用：240×320 小屏上整屏蒙白太糊，只留环和帧顿。
        """
        s = clamp(strength, 0.15, 1.4)
        self._add_ring(x, y, 3 * WSCALE, (16 + 36 * s) * WSCALE, 380, 0, 1.5 + 0.8 * s, 0.5 + 0.35 * s)
        self._add_ring(x, y, 2 * WSCALE, (8 + 20 * s) * WSCALE, 250, 1, 1.2, 0.5)
        if big:
            self.hitstop_until = max(self.hitstop_until, time.time() + 0.150)
        else:
            self.hitstop_until = max(self.hitstop_until, time.time() + (38 + 66 * min(1.0, s)) / 1000.0)

    def _on_contact(self, a, b, approach):
        self.bumps += 1
        ma, mb = a["r"] * a["r"], b["r"] * b["r"]
        t = mb / (ma + mb)
        dx = b["x"] - a["x"]
        dy = b["y"] - a["y"]
        if dx > HALF_W:
            dx -= W
        elif dx < -HALF_W:
            dx += W
        if dy > HALF_H:
            dy -= H
        elif dy < -HALF_H:
            dy += H
        self._impact_fx((a["x"] + dx * t) % W, (a["y"] + dy * t) % H, approach / (24.0 * WSCALE), False)
        if len(self._queue) >= 4:
            return
        if a.get("pending") or b.get("pending"):
            return
        now = time.time()
        if now < (a.get("cool_until") or 0) or now < (b.get("cool_until") or 0):
            return
        key = pair_key(a["id"], b["id"])
        if self._pair_judged(key):
            return
        a["pending"] = b["pending"] = True
        a["cool_until"] = b["cool_until"] = now + 6.0
        self._queue.append((a["id"], b["id"], key))
        self._ensure_worker()

    def _pair_judged(self, key):
        v = self.pairs.get(key)
        if v == 1:
            return True
        try:
            at = float(v)
        except Exception:
            return False
        if at >= 0:
            return False
        return (time.time() + at) < PAIR_RETRY_S

    def tick(self):
        with self.lock:
            if self._realtime:
                return
            now = time.time()
            dt = now - self._last_tick
            self._last_tick = now
            if dt <= 0 or not self.particles:
                return
            steps = int(min(dt, MAX_CATCHUP_S) / STEP_DT)
            for _ in range(steps):
                self._step(STEP_DT)
            if steps and (now - self._last_save) > 4.0:
                self._save_locked()

    # ---------- 实时模式：持续推进物理 + 关键帧环形缓冲 ----------

    def start_realtime(self):
        """后台线程按 30Hz 一直跑物理，按 6Hz 记关键帧进环形缓冲（保留 RING_S 秒）。

        这样池子在云端是真·实时在动，不依赖谁来访；设备晚几秒接入也能拿到
        一整段已经发生的帧，回放时用它们插值 → 设备端只需要偶尔拉一小段数据。
        """
        with self.lock:
            if self._rt_thread is not None:
                return
            self._realtime = True
            self._rt_stop = threading.Event()
            self._last_tick = time.time()
            self._record_frame_locked(force=True)
            t = threading.Thread(target=self._rt_loop, name="pyx-realtime", daemon=True)
            self._rt_thread = t
            t.start()

    def stop_realtime(self):
        ev = self._rt_stop
        if ev is not None:
            ev.set()

    def _rt_loop(self):
        ev = self._rt_stop
        next_at = time.monotonic() + STEP_DT
        while not ev.is_set():
            wait = next_at - time.monotonic()
            if wait > 0:
                ev.wait(min(wait, 0.25))
                if ev.is_set():
                    break
            now = time.monotonic()
            steps = 0
            while steps < 3 and now >= next_at:
                next_at += STEP_DT
                steps += 1
            if steps == 0:  # 被系统挂起了较久：重新对齐，别积累欠账
                steps = 1
                next_at = now + STEP_DT
            with self.lock:
                # 帧顿（hit-stop）：短时间不推物理，但帧照记（位置不变 → 设备端看到定格）
                frozen = time.time() * 1000.0 < self.hitstop_until
                if not frozen:
                    for _ in range(steps):
                        if self.particles:
                            self._step(STEP_DT)
                self._last_tick = time.time()
                self._frame_tick += steps
                if self._frame_tick >= FRAME_EVERY_STEPS:
                    self._frame_tick %= FRAME_EVERY_STEPS
                    self._record_frame_locked(force=True)
                if (time.time() - self._last_save) > 4.0:
                    self._save_locked()

    def _frame_node(self, p):
        """关键帧里的一颗粒子：[编号, x, y, r, kind, cat]。

        编号是会话内自增小整数（用它对上相邻两帧里的同一颗粒子做插值）。
        """
        r = p.get("r") or self._radius(p, self.density())
        return [
            p.get("num") or 0,
            int(round(p["x"])), int(round(p["y"])), int(round(r)),
            KIND_CODE.get(p["kind"], 0),
            CAT_ID.get(p.get("cat") or "creative", 9) if p["kind"] == "fragment" else 9,
        ]

    def _record_frame_locked(self, force=False):
        now_ms = int(time.time() * 1000)
        self._last_frame_ms = now_ms
        self.frames.append([now_ms, [self._frame_node(p) for p in self.particles]])

    @staticmethod
    def _short_name(p):
        """粒子圆里显示的简称：碎片取前 2 字，念头/合并体取前 6 字。"""
        t = (p.get("title") or "").strip()
        if p.get("kind") == "fragment":
            return "".join(list(t)[:2])
        return "".join(list(t)[:6])

    def stream(self, after=None, behind=None, count=36):
        """设备用的延迟流：

        - 首次连接带 behind=毫秒：返回“最新帧往前 behind 毫秒”结束的最后 count 帧，
          设备从这批帧的第一帧开始按真实时间播放 → 天然延迟 behind 播放。
        - 之后带 after=上一批最后一帧的 t：返回 t 之后的后续帧（最多 count 帧）。
        - 每批顶层顺带 recent（最近合上的创意，含 id 供 /api/node 查详情）
          与 names（粒子编号 → 简称，画在圆里）。
        """
        count = max(1, min(int(count), MAX_CHUNK))
        with self.lock:
            frames = list(self.frames)
            recent = [[m["id"], m["label"], REL_CODE.get(m.get("relation") or "", 9),
                       int(m.get("maturity") or 1)]
                      for m in self.recent[-8:]]
            names = [[p.get("num") or 0, self._short_name(p)] for p in self.particles]
            meta = {"hz": KEY_HZ, "m": self.merges, "n": len(self.particles),
                    "recent": recent, "names": names}
            if not frames:
                meta.update({"frames": [], "oldest": 0, "latest": 0})
                return meta
            oldest, latest = frames[0][0], frames[-1][0]
            if after is not None:
                try:
                    after_ms = int(after)
                except Exception:
                    after_ms = 0
                pick = [f for f in frames if f[0] > after_ms][:count]
            else:
                try:
                    b = int(behind) if behind is not None else 4000
                except Exception:
                    b = 4000
                cutoff = latest - max(0, min(b, int(RING_S * 1000)))
                older = [f for f in frames if f[0] <= cutoff]
                pick = (older or frames)[-count:]
            pick = self._trim_to_budget(pick, keep_last=(after is None))
            lo_t = min(after_ms, latest) if after is not None else (pick[0][0] if pick else latest)
            fx = [p for end_t, p in self.fx_events if end_t >= lo_t][-40:]
            meta.update({"frames": pick, "oldest": oldest, "latest": latest, "fx": fx})
            return meta

    @staticmethod
    def _trim_to_budget(frames, keep_last=True):
        """按 JSON 字节预算裁剪帧数：after 续拉保留最早的（顺序往前），首拉保留最新的。"""
        if not frames:
            return frames
        total = 0
        kept = []
        it = reversed(frames) if keep_last else iter(frames)
        for f in it:
            size = len(json.dumps(f, ensure_ascii=False, separators=(",", ":"))) + 1
            if kept and total + size > STREAM_BUDGET_B:
                break
            kept.append(f)
            total += size
        if keep_last:
            kept.reverse()
        return kept

    # ---------- 判断队列（串行，后台线程） ----------

    def _ensure_worker(self):
        if self._worker is None:
            t = threading.Thread(target=self._worker_loop, name="pyx-judge", daemon=True)
            self._worker = t
            t.start()

    def _worker_loop(self):
        while True:
            with self.lock:
                if not self._queue:
                    self._worker = None
                    return
                a_id, b_id, key = self._queue[0]
            time.sleep(0.45)
            with self.lock:
                self._queue.pop(0)
                a = self._get(a_id)
                b = self._get(b_id)
                if a:
                    a["pending"] = False
                if b:
                    b["pending"] = False
                if not a or not b:
                    continue
                snap_a = {"kind": a["kind"], "maturity": a["maturity"], "desc": describe(a)}
                snap_b = {"kind": b["kind"], "maturity": b["maturity"], "desc": describe(b)}
                judge = self.judge
            res = None
            if judge is not None:
                try:
                    res = judge(snap_a, snap_b)
                except Exception:
                    res = None
            if res is None:
                res = demo_judge(a, b)
            r = norm_result(res)
            with self.lock:
                a = self._get(a_id)
                b = self._get(b_id)
                if not a or not b:
                    continue
                passed = bool(r["link"] and r["score"] >= self.diff)
                self.pairs[key] = 1 if passed else -time.time()
                if passed:
                    self._merge(a, b, r)
                self._save_locked()

    def _merge(self, a, b, res):
        ra = a.get("r") or self._radius(a, self.density())
        rb = b.get("r") or self._radius(b, self.density())
        ma, mb = ra * ra, rb * rb
        t = mb / (ma + mb)
        dx = b["x"] - a["x"]
        dy = b["y"] - a["y"]
        if dx > HALF_W:
            dx -= W
        elif dx < -HALF_W:
            dx += W
        if dy > HALF_H:
            dy -= H
        elif dy < -HALF_H:
            dy += H
        mx = (a["x"] + dx * t) % W
        my = (a["y"] + dy * t) % H
        maturity = max(1, max(int(a["maturity"]), int(b["maturity"])) + 1)
        label = strip(res.get("label") or "")[:10]
        fallback = ("%s×%s" % (a["title"][:3], b["title"][:3]))[:10]
        pvx = a["vx"] * ma + b["vx"] * mb
        pvy = a["vy"] * ma + b["vy"] * mb
        ang = math.atan2(pvy, pvx) if math.hypot(pvx, pvy) > 0.01 else random.random() * math.tau
        base_v = base_for_kind("merged")
        merged = {
            "id": self._new_id(), "num": self._next_num(), "kind": "merged", "title": label or fallback, "text": "",
            "maturity": maturity, "relation": res.get("relation") or "", "bridge": res.get("bridge") or "",
            "x": mx, "y": my,
            "vx": math.cos(ang) * base_v, "vy": math.sin(ang) * base_v,
            "base_v": base_v, "born_at": int(time.time()),
            "parents": [],
        }
        r_m = self._radius(merged, self.density())
        for par, pr in ((a, ra), (b, rb)):
            px = par["x"] - mx
            py = par["y"] - my
            if px > HALF_W:
                px -= W
            elif px < -HALF_W:
                px += W
            if py > HALF_H:
                py -= H
            elif py < -HALF_H:
                py += H
            merged["parents"].append({
                "title": par["title"], "kind": par["kind"], "cat": par.get("cat") or "",
                "maturity": par["maturity"],
                "ang": round(math.degrees(math.atan2(py, px)) % 360, 1),
                "dist": round(r_m + pr + 6.0, 1),
            })
        self._impact_fx(mx, my, 1.3, True)
        self._add_ring(mx, my, min(r_m, 30 * WSCALE), r_m + 46 * WSCALE, 620, 1, 1.6, 0.55)
        self.particles = [p for p in self.particles if p is not a and p is not b]
        self.particles.append(merged)
        self.merges += 1
        self.recent.append({
            "id": merged["id"], "label": merged["title"], "relation": merged["relation"],
            "bridge": merged["bridge"], "t": int(time.time()),
            "maturity": merged.get("maturity") or 1,
            "a": a["title"][:10], "b": b["title"][:10],
        })
        self.recent = self.recent[-12:]

    # ---------- 对外的写操作 ----------

    def add(self, text, kind=None, cat=None, title=None, maturity=None):
        text = strip(text)[:300]
        if len(text) < 2:
            raise ValueError("text too short")
        with self.lock:
            self.tick()
            k = kind if kind in ("idea", "fragment") else guess_kind(text)
            p = {
                "id": self._new_id(), "num": self._next_num(), "kind": k,
                "title": strip(title)[:24] or (text[:2] if k == "fragment" else first_clause(text, 10)) or "未命名",
                "text": text,
                "maturity": int(maturity) if maturity else (1 if k == "fragment" else guess_maturity(text)),
                "x": random.random() * W, "y": random.random() * H,
                "vx": 0.0, "vy": 0.0, "base_v": base_for_kind(k), "born_at": int(time.time()),
            }
            p["maturity"] = max(1, p["maturity"])
            if k == "fragment":
                p["cat"] = cat if cat in CAT_ID else guess_frag_cat(text)
            p["vx"], p["vy"] = self._drift(p)
            self.particles.append(p)
            self._save_locked()
            return {"id": p["id"], "kind": p["kind"], "cat": p.get("cat") or "", "title": p["title"],
                    "maturity": p["maturity"]}

    def poke(self):
        """催一催：给池里每颗粒子换一个方向、速度略加，让它们快点再撞上。"""
        with self.lock:
            self.tick()
            for p in self.particles:
                ang = random.random() * math.tau
                v = (p.get("base_v") or base_for_kind(p["kind"])) * self.temp_mult() * 1.35
                p["vx"] = math.cos(ang) * v
                p["vy"] = math.sin(ang) * v
            self._save_locked()
            return {"ok": True, "n": len(self.particles)}

    # ---------- 对外的读接口 ----------

    def device_payload(self):
        """给设备用的压缩状态：位置/半径取整，标签只带 id，详情另查 /api/node。"""
        self.tick()
        with self.lock:
            nodes = []
            bridges = []
            for i, p in enumerate(self.particles):
                c = 9
                if p["kind"] == "fragment":
                    c = CAT_ID.get(p.get("cat") or "creative", 9)
                elif p["kind"] == "merged":
                    c = 9
                # [x, y, r, kind, cat, id, vx, vy]：带速度，设备端可在两次拉取之间
                # 自己按 vx/vy 外推画 20~30fps 的平滑运动，不用每秒都连网
                nodes.append([int(round(p["x"])), int(round(p["y"])), int(round(p.get("r") or 0)),
                              KIND_CODE.get(p["kind"], 0), c, p["id"],
                              int(round(p.get("vx") or 0)), int(round(p.get("vy") or 0))])
                if p["kind"] == "merged" and p.get("parents"):
                    legs = []
                    for par in p["parents"]:
                        pc = CAT_ID.get(par.get("cat") or "", 9) if par.get("kind") == "fragment" else 9
                        legs.append([int(round(par.get("ang") or 0)) % 360, int(round(par.get("dist") or 0)), pc])
                    bridges.append([i, legs])
            recent = [[m["id"], m["label"], REL_CODE.get(m.get("relation") or "", 9), m["t"]]
                      for m in self.recent[-8:]]
            return {
                "t": int(time.time()), "n": len(self.particles), "m": self.merges,
                "nodes": nodes, "bridges": bridges, "recent": recent,
            }

    def node(self, pid):
        self.tick()
        with self.lock:
            p = self._get(pid)
            if not p:
                return None
            o = {
                "id": p["id"], "kind": p["kind"], "title": p["title"], "text": p.get("text") or "",
                "maturity": p["maturity"], "t": p.get("born_at") or 0,
            }
            if p["kind"] == "fragment":
                o["cat"] = p.get("cat") or "creative"
            if p["kind"] == "merged":
                o["relation"] = p.get("relation") or ""
                o["bridge"] = p.get("bridge") or ""
                o["parents"] = [{"title": x.get("title") or "", "kind": x.get("kind") or "",
                                 "cat": x.get("cat") or ""} for x in (p.get("parents") or [])]
            return o

    def full_state(self):
        self.tick()
        with self.lock:
            return {
                "temp": self.temp, "diff": self.diff, "size": self.size_scale,
                "bumps": self.bumps, "merges": self.merges, "count": len(self.particles),
                "particles": [self._ser(p) for p in self.particles],
                "recent": self.recent[-12:],
            }


def _norm_particle(raw):
    if not isinstance(raw, dict):
        return None
    kind = raw.get("kind") if raw.get("kind") in ("idea", "fragment", "merged") else "idea"
    text = strip(raw.get("text") or "")
    title = strip(raw.get("title") or "") or ("合上的想法" if kind == "merged" else text[:2] or "未命名")
    try:
        maturity = max(1, int(raw.get("maturity") or 1))
    except Exception:
        maturity = 1
    p = {
        "id": str(raw.get("id") or ""), "kind": kind, "title": title,
        "text": "" if kind == "merged" else text, "maturity": maturity,
        "x": float(raw.get("x") or 0) % W, "y": float(raw.get("y") or 0) % H,
        "vx": float(raw.get("vx") or 0), "vy": float(raw.get("vy") or 0),
        "base_v": float(raw.get("base_v") or 0), "born_at": int(raw.get("born_at") or 0),
    }
    if not p["id"]:
        return None
    if kind == "fragment":
        c = str(raw.get("cat") or "")
        p["cat"] = c if c in CAT_ID else guess_frag_cat(text)
    if kind == "merged":
        p["relation"] = strip(raw.get("relation") or "")
        p["bridge"] = strip(raw.get("bridge") or "")
        p["parents"] = raw.get("parents") if isinstance(raw.get("parents"), list) else []
    return p
