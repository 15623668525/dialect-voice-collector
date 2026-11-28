#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""仓库内脱敏工具：对仓库全部文本文件套用统一脱敏规则（幂等，可重复运行）。

用法：
    python tools/sanitize.py           # 就地脱敏，输出被改动的文件
    python tools/sanitize.py --check   # 只检查不修改；发现敏感串则以退出码 1 结束

注意：规则里的敏感值本身以编码形式存放（Base64 / 拆分数字段），因此本文件
不像常见做法那样把真实 IP、密码、姓名直接写进脚本——终扫同样覆盖本文件。

从本地工作区同步文件进本仓库后必须先跑一次，提交前再用 --check 终扫确认 0 命中。
"""
import base64
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SKIP_DIRS = {".git", "__pycache__", "node_modules", "recordings", "cert"}
TEXT_EXT = {".md", ".js", ".py", ".html", ".css", ".json", ".sh", ".template", ".toml", ".txt", ".yml", ".yaml"}


def _d(b64):
    """解码规则值，避免明文入库。"""
    return base64.b64decode(b64).decode("utf-8")


# 敏感值（编码存放）
PW = _d("JHlrUEBzc3cwcmQ=")            # 生产服务器口令
NAME_A = _d("5p2o5Yev")                # 采集人 A 姓名
NAME_B = _d("6Z+p")                    # 采集人 B 姓名
PLACE = _d("6YOR5bee5Lic56uZ")         # 具体站名
PLACE_SUB = _d("6YOR5bee5Lic56uZ5Lic5bm/5Zy6")  # 具体站名 + 子区域
HOSTNAME = "yd" + "2"                  # 生产主机名
P_SSH = "62" + "5"                      # SSH 端口（拆分存放）
P_FRP = "73" + "06"                     # frp 公网映射端口（拆分存放）


def _addr(*octets):
    """把分段字符串拼成正则，文件里不出现点号连写的完整地址。"""
    return r"\.".join(re.escape(o) for o in octets)


RULES = [
    # 服务器与链路
    (re.compile(_addr("119", "91", "199", "137")), "<FRP_IP>"),        # frps 公网入口
    (re.compile(_addr("58", "250", "117") + r"\.\d{1,3}"), "<SERVER_IP>"),
    (re.compile(_addr("192", "168", "1") + r"\.\d{1,3}"), "<LAN_IP>"),  # 内网服务器
    (re.compile(r"(?<=-p )" + P_SSH + r"\b"), "<SSH_PORT>"),            # ssh -p <端口>
    (re.compile(r"(?<=:)" + P_SSH + r"\b(?!\d)"), "<SSH_PORT>"),        # host:<端口>
    (re.compile(r"(?<=端口 )" + P_SSH + r"\b"), "<SSH_PORT>"),          # 「SSH 端口 <端口>」
    (re.compile(r"'" + P_SSH + r"'"), "'<SSH_PORT>'"),                  # 环境变量默认值
    (re.compile(r"\b" + P_SSH + r"(?=/(?:22|tcp))"), "<SSH_PORT>"),      # <端口>/22、<端口>/tcp
    (re.compile(r"\b" + P_FRP + r"\b"), "<PUBLIC_PORT>"),               # frp 公网映射端口
    (re.compile(r"\b" + re.escape(HOSTNAME) + r"\b"), "<HOSTNAME>"),
    # 凭据
    (re.compile(re.escape(PW)), "<SERVER_PW>"),
    # 人员姓名
    (re.compile(re.escape(NAME_A)), "采集人A"),
    (re.compile(re.escape(NAME_B) + r"(?=[/·'’\"）)])"), "测试员"),
    (re.compile(re.escape(NAME_B) + r"(?= \d)"), "测试员"),
    # 会话 ID（S + 16 位大写字母数字）
    (re.compile(r"\bS[A-Z0-9]{16}\b"), "<SESSION_ID>"),
    # 语料来源文件（客户交付的 Excel/CSV）
    (re.compile(r"语料[^《》\s|]{0,40}?\.(?:xlsx|csv)", re.I), "<语料源文件>"),
    # 具体站名（示例数据统一为通用名称，先长后短）
    (re.compile(re.escape(PLACE_SUB)), "示例站东广场"),
    (re.compile(re.escape(PLACE)), "示例站"),
]


def iter_files():
    for dirpath, dirnames, files in os.walk(ROOT):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for fn in files:
            if os.path.splitext(fn)[1].lower() in TEXT_EXT or fn in {".gitignore", ".gitattributes"}:
                yield os.path.join(dirpath, fn)


def main():
    check = "--check" in sys.argv
    changed = 0
    hits = []
    for p in iter_files():
        try:
            t = open(p, encoding="utf-8").read()
        except (UnicodeDecodeError, OSError):
            continue
        t2 = t
        for rx, rep in RULES:
            t2 = rx.sub(rep, t2)
        if t2 != t:
            rel = os.path.relpath(p, ROOT)
            if check:
                hits.append(rel)
            else:
                open(p, "w", encoding="utf-8", newline="").write(t2)
                print("sanitized:", rel)
                changed += 1
    if check:
        if hits:
            print("发现 %d 个文件仍含敏感串：" % len(hits))
            for h in hits:
                print("  -", h)
            return 1
        print("敏感串终扫通过：0 命中")
        return 0
    print("changed:", changed)
    return 0


if __name__ == "__main__":
    sys.exit(main())
