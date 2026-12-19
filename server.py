#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""碰一下 (Peng Yi Xia) local server.

Serves app/ as static files and exposes /api/judge, a thin proxy to an
OpenAI-compatible chat endpoint (DeepSeek by default).  The API key never
reaches the browser.  ASCII-only logging so GBK consoles never choke.

Cloud pool (cloud_pool.py): the particle pool can also run server-side so a
small device (AI Passport: 240x320, three keys) can show what the pool has
merged.  Routes: GET /api/pool, GET /api/pool/full, GET /api/node?id=,
POST /api/idea, POST /api/poke.  State lives in data/pool_state.json.
"""
import argparse
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import cloud_pool

ROOT = Path(__file__).resolve().parent
APP_DIR = ROOT / "app"
POOL_FILE = ROOT / "data" / "pool_state.json"
DEFAULT_BASE = "https://api.deepseek.com/v1"
DEFAULT_MODEL = "deepseek-chat"

CFG = {"key": "", "base": DEFAULT_BASE, "model": DEFAULT_MODEL, "demo": True}
POOL = None
_GLYPH_CACHE = {}
_GLYPH_LOCK = threading.Lock()


def _glyph_bitmap(ch, cell=12):
    """把单个汉字渲染成 12x12 1bit 点阵（18 字节），行优先、每行高位在前。"""
    hit = _GLYPH_CACHE.get(ch)
    if hit is not None:
        return hit
    from PIL import Image, ImageDraw, ImageFont
    font = ImageFont.truetype(r"C:\Windows\Fonts\msyhbd.ttc", 12, index=0)
    img = Image.new("L", (cell, cell), 0)
    d = ImageDraw.Draw(img)
    d.text((cell / 2, cell / 2 - 0.5), ch, font=font, fill=255, anchor="mm")
    buf = bytearray((cell * cell + 7) // 8)
    for y in range(cell):
        for x in range(cell):
            if img.getpixel((x, y)) > 105:
                i = y * cell + x
                buf[i >> 3] |= 1 << (7 - (i & 7))
    b = bytes(buf)
    if len(_GLYPH_CACHE) < 4000:
        _GLYPH_CACHE[ch] = b
    return b
_IDEA_DEDUPE = {}      # 文本 -> (时间, 结果)：短时间内重复提交只收一颗

# ---- 演示补种（keep-alive）：池子被合得太稀时，按顺序补一颗备选念头进去 ----
# 想纯手工喂池子就把 POOL_MIN 设成 0（或删掉 main() 里的 feeder 线程）。
POOL_MIN = 16          # 少于这么多颗时开始补
POOL_FEED_EVERY = 5.0  # 每 5 秒最多补一颗
POOL_RESERVE = [
    ("idea", "错题回炉", 2, None, "把每道错题按遗忘曲线排进复习队列，每次只推一道，答对三次才放走。"),
    ("idea", "手写板批注", 2, None, "把课堂上写在讲义上的手写批注抽成文字，自动挂到对应小节的笔记里。"),
    ("idea", "课表提醒", 2, None, "用一块随身小屏显示下一节课和倒计时，走进教室自动切换成静音。"),
    ("idea", "慢动作球场", 2, None, "球场边手机开高帧慢动作，羽毛球过网的每一帧都能回看落点和拍面角度。"),
    ("fragment", None, 1, "reason", "代码写到一半去查资料，回来就忘了刚才想改哪一行"),
    ("fragment", None, 1, "req", "能离线打开的东西，别让它非得联网才能看"),
    ("fragment", None, 1, "req", "不确定的事实先标出来，别硬写成结论"),
    ("fragment", None, 1, "guess", "要是设备只当第二屏，所有重活都留在云端，板子是不是就不怕内存小了"),
    ("fragment", None, 1, "method", "先把输入丢进队列，处理不过来时就让它在池子里先漂着"),
    ("fragment", None, 1, "method", "每 15 秒才能发一包数据，那就在两包之间用速度自己外推"),
    ("fragment", None, 1, "creative", "把每门课的复习进度画成一排会发光的小格子"),
    ("fragment", None, 1, "reason", "一个问题想不明白，多半是卡在最开始那个词没定义清楚"),
    ("fragment", None, 1, "creative", "让两个相隔很远的笔记在脚注里悄悄相遇"),
    ("fragment", None, 1, "method", "先做最笨的版本跑起来，再一点一点换掉最慢的那块"),
    ("fragment", None, 1, "req", "模型判断放到服务端，密钥永远不落到小设备里"),
    ("fragment", None, 1, "guess", "也许把整段轨迹先录下来再回放，比每秒都联网更省电"),
]


def _pool_feeder(pool):
    """演示用：池子少于 POOL_MIN 颗时，每 POOL_FEED_EVERY 秒补一颗备选念头。"""
    idx = 0
    while True:
        time.sleep(POOL_FEED_EVERY)
        try:
            with pool.lock:
                n = len(pool.particles)
            if n >= POOL_MIN:
                continue
            kind, title, mat, cat, text = POOL_RESERVE[idx % len(POOL_RESERVE)]
            idx += 1
            pool.add(text, kind=kind, cat=cat, title=title,
                     maturity=2 if kind == "fragment" else mat)   # 碎片补种也按 2 起，尺寸和完整念头一致
        except Exception:
            pass


SYS_PROMPT = """你是「碰一下」念头池的语义判断层。池子里的两个念头 A 和 B 刚刚在物理空间里撞上，你要判断它们之间有没有一条值得合上的「桥」，并给这次结合打一个 0-100 的「结合分」score。

结合分 score 的含义（桥有多具体、合上能长出多少）：
- 85-100：共享结构清清楚楚，合起来直接长出一个新方向，甚至能动手去做
- 70-84：有一句具体说得通的桥，合上后值得继续想
- 55-69：能说出一条关系，但比较常见、或要补一点才成立
- 40-54：只是隐约沾边，桥需要硬凑（可给 link=false，或 link=true 但分数低）
- 0-39：没有桥，或者只是近义重复、空泛大词（如「学习」「想法」「产品」）

判断要敢于建立联系：池子最怕半天连不上一对——只要能在两句话之间说出一句具体的共享关系（哪怕跨领域、哪怕一边是点子一边是碎片），就应该给桥、给分，不要因为「不够完美」就判没有。只有下面这几种才给低分并 link=false：
- 两句只是同义重复，合起来等于什么都没长
- 共享的只是空泛大词，说不出具体结构
- 要绕两三道弯、硬凑才能说通

关系类型只能是：同构（同一个结构换了层皮）、互补（一边缺的正好在另一边）、冲突（互相顶住，需要改条件或二选一）、替代（一边能顶掉另一边的某环）、量变（同一件事的不同尺度）。

只输出一个 JSON 对象，不要输出任何别的内容：
{"score": 0, "link": false, "relation": "无", "bridge": "", "label": ""}
- score：0-100 的整数，表示结合分（不管 link 是 true 还是 false 都要给）
- link 为 true 时：relation 从上述五种里选一个；bridge 是一句中文人话（不超过 60 字），说清 A 和 B 共享的关系、合起来长出的方向；label 是合成后粒子的中文短名（2 到 10 个字）
- link 为 false 时：relation 固定为 "无"，bridge 与 label 都是空字符串，score 给 0-54 之间的数"""

SPLIT_PROMPT = """你是「碰一下」念头池的拆项目助手。用户会贴进来一个项目的介绍、想法草稿或立项说明，你要把它拆成 3 到 6 颗可以单独丢进池子的「碎片」，每颗都要归到下面五类之一：

- method 实现方法：具体怎么做——做法、机制或步骤（句式：用 [什么办法]，把 [什么] 做成 [什么]）
- creative 创意：想做的新东西、新玩法、新方向（句式：想做一个 [什么样的东西]，让人可以 [做到什么]）
- guess 猜想：还没验证的假设或预测（句式：要是 [条件成立]，会不会就能 [结果]）
- reason 想到这个的原因：为什么会冒出这个念头——看到的现象，或被什么卡住（句式：因为 [看到什么 / 卡在哪一步]，所以想到它）
- req 要求：必须 / 不能 / 至少 的硬规矩或底线（句式：做 [某件事] 时，必须 / 不能 / 至少 [一条硬规矩]）

拆分规则：
- 至少覆盖 3 个不同类别；尽量让 guess（猜想）和 reason（原因）各有一颗，它们是能长成项目种子的两块；creative 最多 1 颗
- 每颗碎片是 15–60 字的一句人话，能脱离原文单独成立、单独和别的碎片相撞
- 用原文里的事实，不要编造原文没有的信息；原文没明说的，用最保守的措辞写
- 不要把项目名、口号或总结当成碎片
- 数量 3–6 颗；内容不足就少拆几颗；底子里是同一个意思的句子不要重复收
- 直接说人话，不要花哨比喻，不要给碎片编号

只输出一个 JSON 对象，不要输出任何别的内容：
{"fragments":[{"cat":"method","text":"..."},{"cat":"reason","text":"..."}]}"""


def read_env_file(path):
    vals = {}
    try:
        for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            vals[k.strip()] = v.strip().strip('"').strip("'")
    except Exception:
        pass
    return vals


def load_cfg(force_demo=False):
    vals = {}
    local = ROOT / ".env"
    if local.exists():
        vals.update(read_env_file(local))
    env = os.environ

    def pick(*names, default=""):
        for n in names:
            if env.get(n):
                return env[n]
        for n in names:
            if vals.get(n):
                return vals[n]
        return default

    key = pick("PENGYIXIA_API_KEY", "DEEPSEEK_API_KEY")
    base = pick("PENGYIXIA_BASE_URL", "DEEPSEEK_BASE_URL", default=DEFAULT_BASE)
    model = pick("PENGYIXIA_MODEL", "DEEPSEEK_MODEL", default=DEFAULT_MODEL)
    demo = force_demo or env.get("PENGYIXIA_DEMO") == "1" or not key
    return {"key": key, "base": base, "model": model, "demo": demo}


def _norm_result(raw):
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
    score = max(0, min(100, score))
    allowed = ("同构", "互补", "冲突", "替代", "量变")
    if not link or not bridge:
        return {"link": False, "score": min(score, 54), "relation": "无", "bridge": "", "label": ""}
    if relation not in allowed:
        relation = "互补"
    return {"link": True, "score": score, "relation": relation, "bridge": bridge[:120], "label": label[:12]}


def _chat_json(messages, temperature, max_tokens):
    payload = {
        "model": CFG["model"],
        "messages": messages,
        "temperature": temperature,
        "max_tokens": max_tokens,
        "response_format": {"type": "json_object"},
    }
    req = urllib.request.Request(
        CFG["base"].rstrip("/") + "/chat/completions",
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + CFG["key"],
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=50) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    content = data["choices"][0]["message"]["content"] or ""
    start, end = content.find("{"), content.rfind("}")
    if start < 0 or end <= start:
        raise ValueError("model returned no JSON")
    return json.loads(content[start:end + 1])


def call_llm(a, b):
    kind_cn = {"fragment": "碎片", "idea": "点子", "merged": "合上的想法"}
    user = "A（%s，完善程度 %s 档，无上限）：%s\nB（%s，完善程度 %s 档，无上限）：%s" % (
        kind_cn.get(a.get("kind"), "想法"), a.get("maturity", "?"), a.get("desc") or a.get("text") or "",
        kind_cn.get(b.get("kind"), "想法"), b.get("maturity", "?"), b.get("desc") or b.get("text") or "",
    )
    raw = _chat_json([
        {"role": "system", "content": SYS_PROMPT},
        {"role": "user", "content": user},
    ], temperature=0.35, max_tokens=220)
    return _norm_result(raw)


SPLIT_CATS = ("method", "creative", "guess", "reason", "req")
SPLIT_CAT_CN = {
    "实现方法": "method", "方法": "method", "做法": "method",
    "创意": "creative", "想法": "creative",
    "猜想": "guess", "假设": "guess",
    "想到这个的原因": "reason", "想到的原因": "reason", "原因": "reason", "卡点": "reason", "观察": "reason",
    "要求": "req", "约束": "req",
    "直觉": "creative", "半句": "creative",
}


def _norm_fragments(raw):
    items = raw.get("fragments") if isinstance(raw, dict) else None
    if not isinstance(items, list):
        return []
    out = []
    seen = set()
    for it in items:
        if not isinstance(it, dict):
            continue
        cat = str(it.get("cat") or "").strip()
        cat = SPLIT_CAT_CN.get(cat, cat)
        if cat not in SPLIT_CATS:
            cat = ""
        text = " ".join(str(it.get("text") or "").split())[:120].strip()
        if len(text) < 4 or text in seen:
            continue
        seen.add(text)
        out.append({"cat": cat, "text": text})
        if len(out) >= 6:
            break
    return out


def call_split(text):
    raw = _chat_json([
        {"role": "system", "content": SPLIT_PROMPT},
        {"role": "user", "content": text[:4000]},
    ], temperature=0.5, max_tokens=800)
    frags = _norm_fragments(raw)
    if not frags:
        raise ValueError("model returned no fragments")
    return {"fragments": frags}


CLASSIFY_PROMPT = """你是「碰一下」念头池的入池分类器。用户刚写下一句话，在它落进池子之前，你要做两件事：
1. 判断它是「点子」还是「碎片」，碎片再归到下面五类之一；
2. 判断这句话表意够不够清楚——别人只看这一句，能不能明白它在说什么；不清楚的，出一道选择题，给 2-4 个候选说法让用户勾。

- idea 点子：一句已经成形、能单独拿出来推进的想法（说清了想做的事、方向或一个完整主张）
- fragment 碎片：还没成形的原料，需要和别的碎片相撞才能长出来

碎片五类：
- method 实现方法：具体怎么做——做法、机制或步骤（句式：用 [什么办法]，把 [什么] 做成 [什么]）
- creative 创意：想做的新东西、新玩法、新方向（句式：想做一个 [什么样的东西]，让人可以 [做到什么]）
- guess 猜想：还没验证的假设或预测（句式：要是 [条件成立]，会不会就能 [结果]）
- reason 想到这个的原因：为什么会冒出这个念头——看到的现象，或被什么卡住（句式：因为 [看到什么 / 卡在哪一步]，所以想到它）
- req 要求：必须 / 不能 / 至少 的硬规矩或底线（句式：做 [某件事] 时，必须 / 不能 / 至少 [一条硬规矩]）

分界：
- 只有说清了「要做什么、往哪走」的完整句子才算 idea；一条孤立的规矩、原则或底线（比如「不生成答案，只追问」）是 req 碎片，不是 idea；「想做一个……东西」但还没成形的愿望是 creative 碎片，不是 idea
- 问句、感慨、口号、孤零零的词，一般不是 idea

clear 的判断（只有真的模糊才算不清楚，别滥用）：
- clear=true：意思完整、能单独成立，哪怕句子很短。比如「不生成答案，只追问」「每次复习都从头翻讲义，却不知道哪里不会」
- clear=false：只有写的人自己知道在指什么，缺了关键信息。比如孤零零的名词或动词（「讲回去」「效率」）、模糊的指代（「这个好」「那个不行」）、只有情绪没有事（「好烦」「累了」）、几个词拼在一起看不出关系（「碎片 碰撞 链接」）

questions（只在 clear=false 时给，正好 1 道，2-4 个选项）：
- q：一句不超过 18 字的提问，比如「「讲回去」你想说的是？」
- opts：2-4 个互不相同的候选说法，每个选项三个字段：
  - label：勾选项短语，不超过 12 字（用户看到的按钮文字，要一眼能分辨）
  - text：按这个意思把原话补成一句 15-50 字、能单独成立的碎片；尽量沿用原话的字词，不编造原文没有的事实
  - cat：这条改写最符合的类别（method / creative / guess / reason / req）；如果按这个理解，原句就是一个成形的「点子」，填 idea

只输出一个 JSON 对象，不要输出任何别的内容：
{"kind":"fragment","cat":"reason","why":"不超过 20 字的理由","clear":false,"questions":[{"q":"...","opts":[{"label":"...","text":"...","cat":"reason"}]}]}
- kind 为 idea 时 cat 填 ""
- clear 为 true 时 questions 固定为 []"""


def _norm_classify(raw):
    kind = str(raw.get("kind") or "").strip().lower()
    if kind not in ("idea", "fragment"):
        kind = "fragment"
    cat = str(raw.get("cat") or "").strip()
    cat = SPLIT_CAT_CN.get(cat, cat)
    if kind == "idea":
        cat = ""
    elif cat not in SPLIT_CATS:
        cat = "creative"
    why = " ".join(str(raw.get("why") or "").split())[:30]
    clear = raw.get("clear")
    if isinstance(clear, str):
        clear = clear.strip().lower() in ("true", "1", "yes")
    clear = True if clear is None else bool(clear)
    question = None
    raw_qs = raw.get("questions")
    if not clear and isinstance(raw_qs, list):
        for q in raw_qs[:2]:
            if not isinstance(q, dict):
                continue
            qt = " ".join(str(q.get("q") or "").split())[:34]
            opts = []
            raw_opts = q.get("opts")
            for o in (raw_opts if isinstance(raw_opts, list) else []):
                if not isinstance(o, dict):
                    continue
                label = " ".join(str(o.get("label") or "").split())[:16]
                text = " ".join(str(o.get("text") or "").split())[:80]
                ocat = str(o.get("cat") or "").strip()
                ocat = SPLIT_CAT_CN.get(ocat, ocat)
                if ocat not in SPLIT_CATS and ocat != "idea":
                    ocat = ""
                if not label and not text:
                    continue
                opts.append({"label": label or text[:12], "text": text, "cat": ocat})
                if len(opts) >= 4:
                    break
            if qt and len(opts) >= 2:
                question = {"q": qt, "opts": opts}
                break
    if question is None:
        clear = True
    return {"kind": kind, "cat": cat, "why": why, "clear": clear, "questions": [question] if question else []}


def call_classify(text):
    raw = _chat_json([
        {"role": "system", "content": CLASSIFY_PROMPT},
        {"role": "user", "content": text[:600]},
    ], temperature=0.3, max_tokens=360)
    return _norm_classify(raw)


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(APP_DIR), **kwargs)

    def log_message(self, fmt, *args):
        try:
            msg = fmt % args
        except Exception:
            msg = str(fmt)
        sys.stderr.write("[pyx] " + msg.encode("ascii", "replace").decode("ascii") + "\n")
        sys.stderr.flush()

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def _json(self, code, obj):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        u = urlparse(self.path)
        if u.path == "/api/status":
            return self._json(200, {"mode": "demo" if CFG["demo"] else "live", "model": CFG["model"]})
        if u.path == "/api/pool":
            if POOL is None:
                return self._json(503, {"error": "pool not ready"})
            try:
                return self._json(200, POOL.device_payload())
            except Exception as exc:  # noqa: BLE001
                return self._json(500, {"error": "pool failed: " + str(exc)[:160]})
        if u.path == "/api/stream":
            if POOL is None:
                return self._json(503, {"error": "pool not ready"})
            try:
                q = parse_qs(u.query)
                after = q["after"][0] if "after" in q else None
                behind = q["behind"][0] if "behind" in q else None
                count = int((q.get("count") or ["36"])[0])
                return self._json(200, POOL.stream(after=after, behind=behind, count=count))
            except Exception as exc:  # noqa: BLE001
                return self._json(500, {"error": "stream failed: " + str(exc)[:160]})
        if u.path == "/api/pool/full":
            if POOL is None:
                return self._json(503, {"error": "pool not ready"})
            try:
                return self._json(200, POOL.full_state())
            except Exception as exc:  # noqa: BLE001
                return self._json(500, {"error": "pool failed: " + str(exc)[:160]})
        if u.path == "/api/glyphs":
            # 工牌没有中文字库：按需把 12x12 的点阵字模发给它（1bit，MSB 在前，行优先）
            try:
                chars = (parse_qs(u.query).get("chars") or [""])[0][:160]
                out = {}
                with _GLYPH_LOCK:
                    for ch in chars:
                        if ch.isspace() or ch in out:
                            continue
                        out[ch] = _glyph_bitmap(ch).hex()
                return self._json(200, {"w": 12, "h": 12, "g": out})
            except Exception as exc:  # noqa: BLE001
                return self._json(500, {"error": "glyphs failed: " + str(exc)[:120]})
        if u.path == "/api/node":
            if POOL is None:
                return self._json(503, {"error": "pool not ready"})
            pid = (parse_qs(u.query).get("id") or [""])[0]
            node = POOL.node(pid) if pid else None
            if node is None:
                return self._json(404, {"error": "no such node"})
            return self._json(200, node)
        return super().do_GET()

    def do_POST(self):
        path = urlparse(self.path).path
        if path in ("/api/idea", "/api/poke"):
            if POOL is None:
                return self._json(503, {"error": "pool not ready"})
            try:
                n = int(self.headers.get("Content-Length", "0") or 0)
                if n < 0 or n > 24000:
                    return self._json(400, {"error": "bad body"})
                body = json.loads(self.rfile.read(n).decode("utf-8")) if n else {}
                if path == "/api/idea":
                    # 同一句话 20 秒内重复送来（比如语音同时走了网页自动提交和剪贴板桥）只收一颗
                    _txt = " ".join(str(body.get("text") or "").split())
                    _hit = _IDEA_DEDUPE.get(_txt)
                    if _hit and time.time() - _hit[0] < 20:
                        result = _hit[1]
                    else:
                        result = POOL.add(str(body.get("text") or ""), kind=body.get("kind"),
                                          cat=body.get("cat"), title=body.get("title"),
                                          maturity=body.get("maturity"))
                        _IDEA_DEDUPE[_txt] = (time.time(), result)
                        if len(_IDEA_DEDUPE) > 100:
                            for _k in list(_IDEA_DEDUPE)[:50]:
                                _IDEA_DEDUPE.pop(_k, None)
                else:
                    result = POOL.poke()
                return self._json(200, result)
            except ValueError as exc:
                return self._json(400, {"error": str(exc)[:160]})
            except Exception as exc:  # noqa: BLE001
                return self._json(500, {"error": "pool failed: " + str(exc)[:160]})
        if path not in ("/api/judge", "/api/split", "/api/classify"):
            return self._json(404, {"error": "not found"})
        if CFG["demo"]:
            return self._json(200, {"demo": True})
        try:
            n = int(self.headers.get("Content-Length", "0") or 0)
            if n <= 0 or n > 24000:
                return self._json(400, {"error": "bad body"})
            body = json.loads(self.rfile.read(n).decode("utf-8"))
            if path == "/api/judge":
                result = call_llm(body.get("a") or {}, body.get("b") or {})
            elif path == "/api/split":
                result = call_split(str(body.get("text") or ""))
            else:
                result = call_classify(str(body.get("text") or ""))
            return self._json(200, result)
        except Exception as exc:  # noqa: BLE001
            name = {"/api/judge": "judge", "/api/split": "split", "/api/classify": "classify"}[path]
            return self._json(502, {"error": name + " failed: " + str(exc)[:160]})


def main():
    global CFG, POOL
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8791)
    ap.add_argument("--host", default="127.0.0.1",
                    help="bind address; use 0.0.0.0 so a device on the same Wi-Fi can reach /api/pool")
    ap.add_argument("--demo", action="store_true", help="force local heuristics for judge and split")
    ap.add_argument("--open", action="store_true", help="open the page in the default browser")
    args = ap.parse_args()
    CFG = load_cfg(force_demo=args.demo)
    POOL = cloud_pool.Pool(POOL_FILE, judge=None if CFG["demo"] else call_llm)
    POOL.start_realtime()          # 云端持续推进物理 + 记录关键帧流（/api/stream）
    if POOL_MIN > 0:
        threading.Thread(target=_pool_feeder, args=(POOL,), name="pyx-feeder", daemon=True).start()
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    mode = "demo" if CFG["demo"] else ("live/" + CFG["model"])
    print("[pyx] Peng Yi Xia listening on http://%s:%d  judge=%s  pool=%d particles" % (
        args.host, args.port, mode, len(POOL.particles)), flush=True)
    if args.open:
        import webbrowser
        threading.Timer(0.5, lambda: webbrowser.open("http://127.0.0.1:%d/" % args.port)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
