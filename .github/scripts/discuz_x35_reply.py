#!/usr/bin/env python3
# -*- coding: utf-8 -*-

import os
import re
import sys
import json
import time
import random
import hashlib
import logging
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlparse, quote

import requests

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    stream=sys.stdout,
)
log = logging.getLogger("discuz-x35-auto-reply")

TRUE_VALUES = {"1", "true", "yes", "y", "on"}


def env(name, default=None, required=False):
    value = os.getenv(name, default)
    if required and (value is None or str(value).strip() == ""):
        log.error(f"缺少必需环境变量：{name}")
        sys.exit(2)
    return value


def as_bool(value, default=False):
    if value is None:
        return default
    return str(value).strip().lower() in TRUE_VALUES


class DiscuzX35AutoReply:
    def __init__(self):
        self.root, self.prefix, self.base = self.normalize_base()

        self.username = env("DISCUZ_USERNAME", required=True)
        self.password = env("DISCUZ_PASSWORD", required=True)
        self.tid = env("DISCUZ_TID", "512").strip()

        if not self.tid.isdigit():
            raise ValueError("DISCUZ_TID 必须是数字，例如 512")

        self.charset = (env("DISCUZ_CHARSET", "utf-8") or "utf-8").lower()
        if self.charset not in {"utf-8", "gbk", "gb2312"}:
            self.charset = "utf-8"

        self.password_hash = (env("DISCUZ_PASSWORD_HASH", "plain") or "plain").lower()
        if self.password_hash not in {"plain", "md5", "md5_formhash"}:
            self.password_hash = "plain"

        self.loginfield = env("DISCUZ_LOGINFIELD", "username") or "username"
        self.questionid = env("DISCUZ_QUESTIONID", "0") or "0"
        self.answer = env("DISCUZ_ANSWER", "") or ""
        self.cookietime = env("DISCUZ_COOKIE_TIME", "2592000") or "2592000"

        # 关键：fallback idhash，适配 bbs.xiaoxiaoshuo8.com
        self.default_seccode_idhash = env("DISCUZ_SECCODE_IDHASH", "cSA") or "cSA"

        self.timeout = int(env("DISCUZ_TIMEOUT", "25") or "25")
        self.captcha_attempts = int(env("DISCUZ_CAPTCHA_ATTEMPTS", "12") or "12")
        self.max_length = int(env("DISCUZ_MAX_LENGTH", "1800") or "1800")

        self.dry_run = as_bool(env("DISCUZ_DRY_RUN", "false"), False)
        self.debug_traceback = as_bool(env("DISCUZ_DEBUG_TRACEBACK", "false"), False)

        self.version_file = env("DISCUZ_VERSION_FILE", "stv.js") or "stv.js"
        self.skip_marker = (env("DISCUZ_SKIP_MARKER", "[skip discuz]") or "").lower()

        self.session = requests.Session()
        self.session.headers.update({
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/124.0.0.0 Safari/537.36"
            ),
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        })

        self._ocr = None

    # ---------- 基础工具 ----------

    def normalize_base(self):
        scheme = (env("DISCUZ_SCHEME", "https") or "https").strip().rstrip("/")
        raw_host = (env("DISCUZ_HOST", "bbs.xiaoxiaoshuo8.com") or "").strip()

        if "://" in raw_host:
            parsed = urlparse(raw_host)
            scheme = parsed.scheme or scheme
            host = parsed.netloc or parsed.path
        else:
            host = raw_host

        host = host.split("/")[0].lower()
        if not host:
            raise ValueError("无法解析 DISCUZ_HOST")

        base_path = (env("DISCUZ_BASE_PATH", "") or "").strip()
        if base_path and not base_path.startswith("/"):
            base_path = "/" + base_path
        base_path = base_path.rstrip("/")

        root = f"{scheme}://{host}"
        base = f"{root}{base_path}"
        return root, base_path, base

    def url(self, path):
        return f"{self.root}{self.prefix}/{str(path).lstrip('/')}"

    def absolute(self, value):
        value = str(value or "").strip()
        if not value:
            return self.base + "/"
        if value.startswith(("http://", "https://")):
            return value
        return self.url(value)

    def mask(self, text):
        text = str(text)
        for secret in (self.password, self.answer):
            if secret and len(secret) > 2:
                text = text.replace(secret, "***SECRET***")
        try:
            for cookie in self.session.cookies:
                if cookie.value and len(str(cookie.value)) > 6:
                    text = text.replace(str(cookie.value), "***COOKIE***")
        except Exception:
            pass
        return text

    def info(self, msg):
        log.info(self.mask(msg))

    def warning(self, msg):
        log.warning(self.mask(msg))

    def error(self, msg):
        log.error(self.mask(msg))

    def http(self, method, url, **kwargs):
        kwargs.setdefault("timeout", self.timeout)
        kwargs.setdefault("allow_redirects", True)

        last_exc = None
        for attempt in range(1, 4):
            try:
                resp = self.session.request(method, url, **kwargs)
                ct = resp.headers.get("Content-Type", "").lower()
                if any(x in ct for x in ("text/", "application/json", "application/xml")):
                    if resp.encoding is None or resp.encoding.lower() == "iso-8859-1":
                        resp.encoding = self.charset
                if resp.status_code >= 400:
                    self.warning(f"HTTP {resp.status_code} {url}")
                return resp
            except requests.RequestException as exc:
                last_exc = exc
                self.warning(f"请求失败({attempt}/3) {url}: {exc}")
                time.sleep(attempt)

        raise RuntimeError(f"请求多次失败：{url}") from last_exc

    @property
    def ocr(self):
        if self._ocr is None:
            try:
                import ddddocr
                self._ocr = ddddocr.DdddOcr(show_ad=False)
            except ImportError as exc:
                raise RuntimeError("未安装 ddddocr") from exc
        return self._ocr

    # ---------- Token 提取 ----------

    def extract_formhash(self, html):
        patterns = [
            r'<input[^>]+type=["\']hidden["\'][^>]+name=["\']formhash["\'][^>]+value=["\']([^"\']+)["\']',
            r'<input[^>]+name=["\']formhash["\'][^>]+value=["\']([^"\']+)["\']',
            r'<input[^>]+value=["\']([^"\']+)["\'][^>]+name=["\']formhash["\']',
        ]
        for p in patterns:
            m = re.search(p, html, re.I)
            if m:
                return m.group(1)
        return None

    def extract_loginhash(self, html):
        patterns = [
            r'<div\s+id=["\']main_messaqge_([^"\']+)["\']',   # 兼容 login.py 里的拼写
            r'<div\s+id=["\']main_message_([^"\']+)["\']',
            r'loginhash=([A-Za-z0-9_-]+)',
            r"var\s+loginhash\s*=\s*['\"]([^'\"]+)['\"]",
        ]
        for p in patterns:
            m = re.search(p, html, re.I)
            if m:
                return m.group(1)
        return "L0000"

    def extract_seccodehash(self, html):
        """
        覆盖 Discuz X3.5 静态 input + 动态 JS 两种情况。
        """
        patterns = [
            # 静态 hidden input
            r'<input[^>]+name=["\']seccodehash["\'][^>]+value=["\']([^"\']+)["\']',
            r'<input[^>]+value=["\']([^"\']+)["\'][^>]+name=["\']seccodehash["\']',
            # JS 动态挂载：showseccode('cSA', 'member::logging')
            r"showseccode\s*\(\s*['\"]([^'\"]+)['\"]",
            # JS 变量：var seccodehash = 'xxx'
            r"seccodehash\s*[:=]\s*['\"]([^'\"]+)['\"]",
            # DOM id：id="seccode_cSA"
            r'id=["\']seccode_([A-Za-z0-9_-]+)["\']',
            # 图片 src：misc.php?mod=seccode&...&idhash=cSA
            r'idhash=([A-Za-z0-9_-]+)',
        ]
        for p in patterns:
            m = re.search(p, html, re.I)
            if m:
                return m.group(1)
        return None

    # ---------- 验证码 ----------

    def solve_captcha(self, idhash, modid, referer):
        if not idhash:
            return None

        self.info(f"开始识别验证码，idhash={idhash}, modid={modid}")

        for attempt in range(1, self.captcha_attempts + 1):
            rnd = str(random.random())

            update_url = self.url(
                f"misc.php?mod=seccode&action=update"
                f"&idhash={idhash}&{rnd}&modid={modid}"
            )
            update_resp = self.http("GET", update_url, headers={"Referer": referer})

            m = re.search(r"update=([^&]+)&idhash=", update_resp.text)
            update_val = m.group(1) if m else str(int(time.time() * 1000))

            image_url = self.url(
                f"misc.php?mod=seccode&update={update_val}&idhash={idhash}"
            )
            img_resp = self.http("GET", image_url, headers={
                "Referer": referer,
                "Accept": "image/webp,image/apng,image/*,*/*;q=0.8",
            })

            if len(img_resp.content) < 100:
                self.warning(f"第 {attempt} 次验证码图片异常（过小），可能 idhash 无效")
                time.sleep(0.4)
                continue

            try:
                code = (self.ocr.classification(img_resp.content) or "").strip()
            except Exception as exc:
                self.warning(f"第 {attempt} 次 OCR 异常：{exc}")
                time.sleep(0.3)
                continue

            if not code:
                self.warning(f"第 {attempt} 次 OCR 结果为空")
                time.sleep(0.3)
                continue

            check_url = self.url(
                f"misc.php?mod=seccode&action=check&inajax=1"
                f"&modid={modid}&idhash={idhash}&secverify={quote(code, safe='')}"
            )
            check_resp = self.http("GET", check_url, headers={"Referer": referer})

            if "succeed" in check_resp.text:
                self.info(f"✅ 验证码校验通过（第 {attempt} 次）：{code}")
                return code

            self.info(f"第 {attempt} 次验证码校验未通过：{code}")
            time.sleep(0.4)

        return None

    # ---------- 登录 ----------

    def hashed_password(self, formhash, mode=None):
        mode = (mode or self.password_hash).lower()
        if mode == "md5":
            return hashlib.md5(self.password.encode("utf-8")).hexdigest()
        if mode == "md5_formhash":
            return hashlib.md5((self.password + formhash).encode("utf-8")).hexdigest()
        return self.password

    def do_login_request(self, loginhash, formhash, seccodehash=None, seccode=None,
                         password_mode=None):
        login_page_url = self.url("member.php?mod=logging&action=login")

        data = {
            "formhash": formhash,
            "referer": self.base + "/",
            "loginfield": self.loginfield,
            "username": self.username,
            "password": self.hashed_password(formhash, password_mode),
            "questionid": self.questionid,
            "answer": self.answer,
            "cookietime": self.cookietime,
        }

        if seccode and seccodehash:
            data["seccodehash"] = seccodehash
            data["seccodemodid"] = "member::logging"
            data["seccodeverify"] = seccode

        login_url = self.url(
            f"member.php?mod=logging&action=login"
            f"&loginsubmit=yes&loginhash={loginhash}&inajax=1"
        )

        return self.http(
            "POST",
            login_url,
            data=data,
            headers={
                "Referer": login_page_url,
                "X-Requested-With": "XMLHttpRequest",
            },
        )

    def fetch_login_tokens(self):
        login_page_url = self.url("member.php?mod=logging&action=login")
        html = self.http("GET", login_page_url, headers={"Referer": self.base + "/"}).text

        formhash = self.extract_formhash(html)
        if not formhash:
            raise RuntimeError(
                "登录页未找到 formhash。可能被 WAF/Cloudflare 拦截，或页面结构变化。"
            )

        loginhash = self.extract_loginhash(html)
        seccodehash = self.extract_seccodehash(html)

        return login_page_url, html, formhash, loginhash, seccodehash

    def login(self):
        login_page_url, html, formhash, loginhash, seccodehash = self.fetch_login_tokens()

        self.info(
            f"登录页 token -> formhash={formhash}, loginhash={loginhash}, "
            f"seccodehash={seccodehash}"
        )

        # ---- 第一段：先尝试无验证码登录（兼容不需要验证码的站点）----
        resp = self.do_login_request(loginhash, formhash)
        if "succeed" in resp.text:
            self.info("🎉 无验证码登录成功")
            return

        first_err = resp.text[:300]
        self.warning(f"无验证码登录失败：{first_err}")

        need_captcha = (
            "验证码" in resp.text
            or "seccode" in resp.text.lower()
            or "填写错误" in resp.text
        )

        if not need_captcha:
            # 不是验证码问题，可能是密码 hash 模式不对，尝试 md5_formhash
            self.info("疑似密码传输模式问题，尝试 md5_formhash...")
            resp2 = self.do_login_request(loginhash, formhash, password_mode="md5_formhash")
            if "succeed" in resp2.text:
                self.info("🎉 md5_formhash 模式登录成功")
                return
            raise RuntimeError(
                f"登录失败（非验证码问题）：{resp2.text[:300]}"
            )

        # ---- 第二段：走验证码流程 ----
        # 优先用页面提取到的 idhash；提取不到则 fallback 到默认值（cSA）
        effective_idhash = seccodehash or self.default_seccode_idhash
        if not seccodehash:
            self.warning(
                f"登录页未提取到 seccodehash，fallback 到默认 idhash={effective_idhash}"
            )

        code = self.solve_captcha(effective_idhash, "member::logging", login_page_url)
        if not code:
            raise RuntimeError(
                "验证码识别连续失败。建议：①给机器人账号关闭登录验证码；"
                "②或调整 DISCUZ_SECCODE_IDHASH；③或改用自建 Runner。"
            )

        # 验证码识别过程中 formhash 可能已刷新，重新拉一次登录页
        _, _, formhash2, loginhash2, _ = self.fetch_login_tokens()

        resp3 = self.do_login_request(
            loginhash2, formhash2,
            seccodehash=effective_idhash, seccode=code,
        )
        if "succeed" in resp3.text:
            self.info("🎉 带验证码登录成功")
            return

        # 最后兜底：试试 md5_formhash + 验证码
        self.info("带验证码仍失败，尝试 md5_formhash + 验证码...")
        resp4 = self.do_login_request(
            loginhash2, formhash2,
            seccodehash=effective_idhash, seccode=code,
            password_mode="md5_formhash",
        )
        if "succeed" in resp4.text:
            self.info("🎉 md5_formhash + 验证码登录成功")
            return

        raise RuntimeError(
            f"登录最终失败：{resp4.text[:300]}"
        )

    # ---------- 回帖 ----------

    def get_thread_page(self):
        thread_url = self.url(f"forum.php?mod=viewthread&tid={self.tid}")
        resp = self.http("GET", thread_url, headers={"Referer": self.url("forum.php")})
        if "member.php?mod=logging" in str(resp.url):
            raise RuntimeError("访问目标帖子被重定向到登录页，Session 失效。")
        return thread_url, resp.text

    def get_reply_formhash(self, thread_html):
        fh = self.extract_formhash(thread_html)
        if fh:
            return fh
        # 兜底：从 forum.php 首页拿
        home_html = self.http(
            "GET", self.url("forum.php"),
            headers={"Referer": self.base + "/"},
        ).text
        fh = self.extract_formhash(home_html)
        if fh:
            return fh
        raise RuntimeError("未找到回帖 formhash，可能无回复权限或帖子不存在。")

    def reply(self, message):
        thread_url, thread_html = self.get_thread_page()
        formhash = self.get_reply_formhash(thread_html)

        data = {
            "file": "",
            "message": message.encode(self.charset, errors="ignore"),
            "posttime": str(int(time.time())),
            "formhash": formhash,
            "usesig": "0",
            "subject": "",
        }

        # 回帖区如果也有验证码
        seccodehash = self.extract_seccodehash(thread_html)
        if seccodehash:
            self.info(f"检测到回帖验证码 idhash={seccodehash}")
            code = self.solve_captcha(seccodehash, "forum::reply", thread_url)
            if not code:
                raise RuntimeError("回帖验证码识别失败，建议关闭机器人回帖验证码。")
            data.update({
                "seccodehash": seccodehash,
                "seccodemodid": "forum::reply",
                "seccodeverify": code,
            })

        post_url = self.url(
            f"forum.php?mod=post&action=reply"
            f"&tid={self.tid}&extra=&replysubmit=yes"
            f"&infloat=yes&handlekey=fastpost&inajax=1"
        )

        resp = self.http(
            "POST", post_url, data=data,
            headers={"Referer": thread_url, "X-Requested-With": "XMLHttpRequest"},
        )

        if "succeed" in resp.text:
            m = re.search(r"succeedhandle_\w+\(['\"]([^'\"]+)['\"]", resp.text)
            link = self.absolute(m.group(1)) if m else thread_url
            self.info(f"✅ 回帖成功：{link}")
            return link

        raise RuntimeError(f"回帖失败：{resp.text[:500]}")

    # ---------- 内容构造 ----------

    def find_version_file(self):
        workspace = Path(os.getenv("GITHUB_WORKSPACE") or ".").resolve()
        for p in (workspace / self.version_file,
                  Path(__file__).resolve().parents[2] / self.version_file,
                  Path.cwd() / self.version_file):
            if p.exists():
                return p
        return None

    def read_version(self):
        path = self.find_version_file()
        if not path:
            self.warning(f"未找到 {self.version_file}，使用 commit SHA 作为版本。")
            return (os.getenv("GITHUB_SHA") or "unknown")[:7]

        text = path.read_text(encoding="utf-8", errors="ignore")
        patterns = [
            r"//\s*@version\s+([^\s\r\n]+)",
            r"/\*\s*@version\s+([^\s*]+)",
            r'"version"\s*:\s*"([^"]+)"',
            r"VERSION\s*=\s*['\"]([^'\"]+)['\"]",
        ]
        for p in patterns:
            m = re.search(p, text)
            if m:
                return m.group(1).strip()

        self.warning(f"{path.name} 未找到 @version，使用 commit SHA。")
        return (os.getenv("GITHUB_SHA") or "unknown")[:7]

    def sanitize_ubb(self, text, limit=1200):
        if not text:
            return "无提交说明"
        text = text.replace("\r\n", "\n").replace("\r", "\n")
        text = "".join(ch for ch in text if ch in "\n\t" or ord(ch) >= 32)
        replace_map = {
            "<": "＜", ">": "＞", "&": "＆",
            '"': "”", "'": "’", "\\": "＼",
            "[": "［", "]": "］",
        }
        text = "".join(replace_map.get(ch, ch) for ch in text)
        text = re.sub(r"\n{3,}", "\n\n", text).strip()
        if len(text) > limit:
            text = text[:limit].rstrip() + "..."
        return text or "无提交说明"

    def get_changes(self):
        commits_raw = os.getenv("COMMITS_JSON", "") or ""
        commits = []
        if commits_raw and commits_raw not in {"null", "[]", '""'}:
            try:
                loaded = json.loads(commits_raw)
                if isinstance(loaded, list):
                    commits = loaded
            except Exception:
                commits = []

        if commits:
            if len(commits) == 1:
                msg = (commits[0].get("message") or "").strip()
                if msg:
                    return self.sanitize_ubb(msg)
            lines = []
            for c in commits:
                if not isinstance(c, dict):
                    continue
                msg = (c.get("message") or "").strip()
                sha = (c.get("id") or "")[:7]
                if msg:
                    first = msg.splitlines()[0].strip()
                    if first:
                        lines.append(f"- {self.sanitize_ubb(first, 200)} ({sha})")
            if lines:
                return "\n".join(lines)

        single = (os.getenv("COMMIT_MESSAGE") or "").strip()
        if single:
            return self.sanitize_ubb(single)
        return "无提交说明"

    def get_commit_url(self):
        url = (os.getenv("COMMIT_URL") or "").strip()
        if url:
            return url
        server = (os.getenv("GITHUB_SERVER_URL") or "https://github.com").rstrip("/")
        repo = (os.getenv("GITHUB_REPOSITORY") or "").strip()
        sha = (os.getenv("GITHUB_SHA") or "").strip()
        if repo and sha:
            return f"{server}/{repo}/commit/{sha}"
        run_id = (os.getenv("GITHUB_RUN_ID") or "").strip()
        if repo and run_id:
            return f"{server}/{repo}/actions/runs/{run_id}"
        return server

    def build_message(self):
        version = self.read_version()
        now_str = datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d %H:%M:%S")
        changes = self.get_changes()
        commit_url = self.get_commit_url()

        body = (
            f"更新日志：{version}\n"
            f"更新时间：{now_str}\n"
            f"更新内容：\n"
            f"{changes}\n"
            f"永久链接：[url={commit_url}]Github[/url]"
        )
        if len(body) > self.max_length:
            body = body[: self.max_length - 3].rstrip() + "..."
        return body

    def should_skip(self):
        msg = (os.getenv("COMMIT_MESSAGE") or "").lower()
        if self.skip_marker and self.skip_marker in msg:
            self.info(f"commit 包含 {self.skip_marker}，跳过回帖。")
            return True
        return False

    # ---------- 主流程 ----------

    def run(self):
        if self.should_skip():
            return

        self.info(f"目标论坛：{self.base}")
        self.info(f"目标帖子：tid={self.tid}")
        self.info(f"字符集：{self.charset} | 密码模式：{self.password_hash}")
        self.info(f"Dry Run：{self.dry_run}")

        self.login()

        if self.dry_run:
            self.info("DISCUZ_DRY_RUN=true，登录成功，跳过回帖。")
            return

        message = self.build_message()
        self.info("即将发送内容：")
        self.info(self.mask(message))

        self.reply(message)


def main():
    client = None
    try:
        client = DiscuzX35AutoReply()
        client.run()
    except Exception as exc:
        msg = str(exc)
        if client:
            msg = client.mask(msg)
        debug = client.debug_traceback if client else as_bool(
            env("DISCUZ_DEBUG_TRACEBACK", "false"), False
        )
        log.error(f"执行失败：{msg}", exc_info=debug)
        sys.exit(1)


if __name__ == "__main__":
    main()
