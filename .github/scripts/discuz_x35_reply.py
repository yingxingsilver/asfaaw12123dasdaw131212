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

        self.auto_password_hash = as_bool(env("DISCUZ_AUTO_PASSWORD_HASH", "false"), False)

        self.loginfield = env("DISCUZ_LOGINFIELD", "username") or "username"
        self.questionid = env("DISCUZ_QUESTIONID", "0") or "0"
        self.answer = env("DISCUZ_ANSWER", "") or ""
        self.cookietime = env("DISCUZ_COOKIE_TIME", "2592000") or "2592000"

        self.timeout = int(env("DISCUZ_TIMEOUT", "25") or "25")
        self.captcha_attempts = int(env("DISCUZ_CAPTCHA_ATTEMPTS", "8") or "8")
        self.max_length = int(env("DISCUZ_MAX_LENGTH", "1800") or "1800")

        self.dry_run = as_bool(env("DISCUZ_DRY_RUN", "false"), False)
        self.debug_traceback = as_bool(env("DISCUZ_DEBUG_TRACEBACK", "false"), False)

        self.version_file = env("DISCUZ_VERSION_FILE", "stv.js") or "stv.js"
        self.skip_marker = (env("DISCUZ_SKIP_MARKER", "[skip discuz]") or "").lower()

        self.session = requests.Session()
        self.session.headers.update(
            {
                "User-Agent": (
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                    "AppleWebKit/537.36 (KHTML, like Gecko) "
                    "Chrome/124.0.0.0 Safari/537.36"
                ),
                "Accept": (
                    "text/html,application/xhtml+xml,application/xml;q=0.9,"
                    "image/avif,image/webp,*/*;q=0.8"
                ),
                "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
            }
        )

        self._ocr = None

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

                content_type = resp.headers.get("Content-Type", "").lower()
                if any(x in content_type for x in ("text/", "application/json", "application/xml", "javascript")):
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

    def first_match(self, patterns, text):
        for pattern in patterns:
            match = re.search(pattern, text, re.I)
            if match:
                return match.group(1)
        return None

    def extract_loginhash(self, html):
        patterns = [
            r"loginhash=([A-Za-z0-9_-]+)",
            r'id="main_message_([^"]+)"',
            r'id="main_messaqge_([^"]+)"',
        ]
        return self.first_match(patterns, html)

    def extract_formhash(self, html):
        patterns = [
            r'<input[^>]+name=[\x22\x27]formhash[\x22\x27][^>]+value=[\x22\x27]([^\x22\x27]+)[\x22\x27]',
            r'<input[^>]+value=[\x22\x27]([^\x22\x27]+)[\x22\x27][^>]+name=[\x22\x27]formhash[\x22\x27]',
        ]
        return self.first_match(patterns, html)

    def extract_seccodehash(self, html, strict=False):
        patterns = [
            r'<input[^>]+name=[\x22\x27]seccodehash[\x22\x27][^>]+value=[\x22\x27]([^\x22\x27]+)[\x22\x27]',
            r'<input[^>]+value=[\x22\x27]([^\x22\x27]+)[\x22\x27][^>]+name=[\x22\x27]seccodehash[\x22\x27]',
            r"seccodehash\s*=\s*[\x22\x27]([^\x22\x27]+)[\x22\x27]",
        ]

        if not strict:
            patterns.append(r"idhash=([A-Za-z0-9_-]+)")

        return self.first_match(patterns, html)

    @property
    def ocr(self):
        if self._ocr is None:
            try:
                import ddddocr
            except ImportError as exc:
                raise RuntimeError(
                    "未安装 ddddocr，无法识别验证码。请检查 .github/requirements.txt 和 pip 安装步骤。"
                ) from exc

            self._ocr = ddddocr.DdddOcr(show_ad=False)

        return self._ocr

    def solve_captcha(self, idhash, modid, referer):
        if not idhash:
            return None

        for attempt in range(1, self.captcha_attempts + 1):
            rnd = str(random.random())

            update_url = self.url(
                f"misc.php?mod=seccode&action=update"
                f"&idhash={idhash}&{rnd}&modid={modid}"
            )

            update_resp = self.http("GET", update_url, headers={"Referer": referer})

            update = self.first_match(
                [
                    r"update=([^&]+)&idhash=",
                    r'"update":"([^"]+)"',
                    r"update=([^&\"\\']+)",
                ],
                update_resp.text,
            ) or str(int(time.time() * 1000))

            image_url = self.url(
                f"misc.php?mod=seccode&update={update}&idhash={idhash}"
            )

            image_resp = self.http(
                "GET",
                image_url,
                headers={
                    "Referer": referer,
                    "Accept": "image/webp,image/apng,image/*,*/*;q=0.8",
                },
            )

            try:
                code = self.ocr.classification(image_resp.content)
                code = str(code or "").strip()
            except Exception as exc:
                self.warning(f"第 {attempt} 次验证码识别异常：{exc}")
                time.sleep(0.3)
                continue

            if not code:
                self.warning(f"第 {attempt} 次验证码识别结果为空")
                time.sleep(0.3)
                continue

            check_url = self.url(
                f"misc.php?mod=seccode&action=check&inajax=1"
                f"&modid={modid}&idhash={idhash}&secverify={quote(code, safe='')}"
            )

            check_resp = self.http("GET", check_url, headers={"Referer": referer})

            if "succeed" in check_resp.text:
                self.info(f"验证码识别成功，第 {attempt} 次")
                return code

            self.info(f"第 {attempt} 次验证码校验未通过：{code}")
            time.sleep(0.3)

        return None

    def hashed_password(self, formhash, mode=None):
        mode = (mode or self.password_hash).lower()

        if mode == "md5":
            return hashlib.md5(self.password.encode("utf-8")).hexdigest()

        if mode == "md5_formhash":
            return hashlib.md5((self.password + formhash).encode("utf-8")).hexdigest()

        return self.password

    def try_login(self, loginhash, formhash, seccodehash, seccode, password_hash_mode=None):
        login_page_url = self.url("member.php?mod=logging&action=login")

        data = {
            "formhash": formhash,
            "referer": self.base + "/",
            "loginfield": self.loginfield,
            "username": self.username,
            "password": self.hashed_password(formhash, password_hash_mode),
            "questionid": self.questionid,
            "answer": self.answer,
            "cookietime": self.cookietime,
        }

        if seccode and seccodehash:
            data.update(
                {
                    "seccodehash": seccodehash,
                    "seccodemodid": "member::logging",
                    "seccodeverify": seccode,
                }
            )

        login_url = self.url(
            f"member.php?mod=logging&action=login"
            f"&loginsubmit=yes&loginhash={loginhash}&inajax=1"
        )

        resp = self.http(
            "POST",
            login_url,
            data=data,
            headers={
                "Referer": login_page_url,
                "X-Requested-With": "XMLHttpRequest",
            },
        )

        return resp

    def login(self):
        login_page_url = self.url("member.php?mod=logging&action=login")

        self.info("打开 Discuz 登录页")
        html = self.http("GET", login_page_url, headers={"Referer": self.base + "/"}).text

        loginhash = self.extract_loginhash(html) or "L0000"
        formhash = self.extract_formhash(html)

        if not formhash:
            raise RuntimeError(
                "登录页未找到 formhash。可能原因：论坛 WAF/Cloudflare 拦截、页面结构变化、GitHub Runner IP 被封。"
            )

        seccodehash = self.extract_seccodehash(html, strict=False)

        modes = [self.password_hash]
        if self.auto_password_hash:
            for mode in ("plain", "md5_formhash", "md5"):
                if mode not in modes:
                    modes.append(mode)

        last_snippet = ""
        discovered_seccodehash = seccodehash

        for mode in modes:
            current_seccodehash = discovered_seccodehash
            code = None

            if current_seccodehash:
                self.info(f"检测到登录验证码，idhash={current_seccodehash}")
                code = self.solve_captcha(
                    idhash=current_seccodehash,
                    modid="member::logging",
                    referer=login_page_url,
                )

                if not code:
                    raise RuntimeError(
                        "登录验证码识别失败。建议给机器人账号关闭登录验证码，或使用自建 Runner/白名单 IP。"
                    )

            resp = self.try_login(
                loginhash=loginhash,
                formhash=formhash,
                seccodehash=current_seccodehash,
                seccode=code,
                password_hash_mode=mode,
            )

            last_snippet = resp.text[:300]

            if "succeed" in resp.text:
                self.info(f"Discuz 登录成功，password_hash={mode}")
                return

            self.warning(f"Discuz 登录失败，password_hash={mode}，响应片段：{last_snippet}")

            if not current_seccodehash and ("seccode" in resp.text.lower() or "验证码" in resp.text):
                discovered_seccodehash = self.extract_seccodehash(resp.text, strict=False)

                if discovered_seccodehash:
                    self.info(f"从登录失败响应中发现验证码 idhash={discovered_seccodehash}")
                    code = self.solve_captcha(
                        idhash=discovered_seccodehash,
                        modid="member::logging",
                        referer=login_page_url,
                    )

                    if code:
                        resp2 = self.try_login(
                            loginhash=loginhash,
                            formhash=formhash,
                            seccodehash=discovered_seccodehash,
                            seccode=code,
                            password_hash_mode=mode,
                        )

                        last_snippet = resp2.text[:300]

                        if "succeed" in resp2.text:
                            self.info(f"Discuz 登录成功，password_hash={mode}")
                            return

                        self.warning(f"补充验证码后仍登录失败，password_hash={mode}，响应片段：{last_snippet}")

        raise RuntimeError(
            "Discuz 登录失败。请检查账号密码、DISCUZ_PASSWORD_HASH、密保问题、验证码设置、论坛 IP 风控。"
            f" 最后响应片段：{last_snippet}"
        )

    def get_thread_page(self):
        thread_url = self.url(f"forum.php?mod=viewthread&tid={self.tid}")

        resp = self.http(
            "GET",
            thread_url,
            headers={
                "Referer": self.url("forum.php"),
            },
        )

        if "member.php?mod=logging&action=login" in str(resp.url):
            raise RuntimeError("访问目标帖子时被重定向到登录页，登录状态无效。")

        return thread_url, resp.text

    def get_formhash(self, html=None):
        if html:
            formhash = self.extract_formhash(html)
            if formhash:
                return formhash

        home_html = self.http(
            "GET",
            self.url("forum.php"),
            headers={"Referer": self.base + "/"},
        ).text

        formhash = self.extract_formhash(home_html)
        if formhash:
            return formhash

        raise RuntimeError("未找到 formhash。可能原因：未登录、无回复权限、帖子不存在、页面结构变化。")

    def find_version_file(self):
        workspace = Path(os.getenv("GITHUB_WORKSPACE") or ".").resolve()

        candidates = [
            workspace / self.version_file,
            Path(__file__).resolve().parents[2] / self.version_file,
            Path.cwd() / self.version_file,
        ]

        for path in candidates:
            if path.exists():
                return path

        return None

    def read_version(self):
        path = self.find_version_file()

        if not path:
            self.warning(f"未找到版本文件：{self.version_file}，使用 Commit SHA 作为版本。")
            return (os.getenv("GITHUB_SHA") or "unknown")[:7]

        text = path.read_text(encoding="utf-8", errors="ignore")

        patterns = [
            r"//\s*@version\s+([^\s\r\n]+)",
            r"/\*\s*@version\s+([^\s*]+)",
            r'"version"\s*:\s*"([^"]+)"',
            r"'version'\s*:\s*'([^']+)'",
            r"version\s*=\s*[\x22\x27]([^\x22\x27]+)",
            r"VERSION\s*=\s*[\x22\x27]([^\x22\x27]+)",
        ]

        version = self.first_match(patterns, text)

        if version:
            return version.strip()

        self.warning(f"{path} 中未找到 @version，使用 Commit SHA 作为版本。")
        return (os.getenv("GITHUB_SHA") or "unknown")[:7]

    def sanitize_ubb(self, text):
        if not text:
            return ""

        text = str(text).replace("\r\n", "\n").replace("\r", "\n")

        text = "".join(ch for ch in text if ch in "\n\t" or ord(ch) >= 32)

        replace_map = {
            "<": "＜",
            ">": "＞",
            "&": "＆",
            '"': "”",
            "'": "’",
            "\\": "＼",
            "[": "［",
            "]": "］",
        }

        text = "".join(replace_map.get(ch, ch) for ch in text)
        text = re.sub(r"\n{3,}", "\n\n", text).strip()

        return text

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
                message = (commits[0].get("message") or "").strip()
                if message:
                    return self.sanitize_ubb(message)

            lines = []

            for commit in commits:
                if not isinstance(commit, dict):
                    continue

                message = (commit.get("message") or "").strip()
                commit_id = (commit.get("id") or "")[:7]

                if not message:
                    continue

                first_line = message.splitlines()[0].strip()
                if first_line:
                    lines.append(f"- {self.sanitize_ubb(first_line)} ({commit_id})")

            if lines:
                return "\n".join(lines)

        commit_message = (os.getenv("COMMIT_MESSAGE") or "").strip()
        if commit_message:
            return self.sanitize_ubb(commit_message)

        return "无提交说明"

    def get_commit_url(self):
        url = (os.getenv("COMMIT_URL") or "").strip()
        if url:
            return url

        server = (os.getenv("GITHUB_SERVER_URL") or "https://github.com").strip().rstrip("/")
        repo = (os.getenv("GITHUB_REPOSITORY") or "").strip()
        sha = (os.getenv("GITHUB_SHA") or "").strip()

        if repo and sha:
            return f"{server}/{repo}/commit/{sha}"

        run_id = (os.getenv("GITHUB_RUN_ID") or "").strip()
        if repo and run_id:
            return f"{server}/{repo}/actions/runs/{run_id}"

        return "https://github.com"

    def build_message(self):
        version = self.read_version()
        beijing_time = datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d %H:%M:%S")
        changes = self.get_changes()
        commit_url = self.get_commit_url()

        overhead = (
            f"更新日志：{version}\n"
            f"更新时间：{beijing_time}\n"
            f"更新内容：\n"
            f"\n"
            f"永久链接：[url={commit_url}]Github[/url]"
        )

        available = self.max_length - len(overhead)

        if available < 50:
            changes = ""
        elif len(changes) > available:
            changes = changes[:available].rstrip() + "\n..."

        message = (
            f"更新日志：{version}\n"
            f"更新时间：{beijing_time}\n"
            f"更新内容：\n"
            f"{changes}\n"
            f"永久链接：[url={commit_url}]Github[/url]"
        )

        if len(message) > self.max_length:
            message = message[: self.max_length - 3].rstrip() + "..."

        return message

    def should_skip(self):
        commit_message = (os.getenv("COMMIT_MESSAGE") or "").lower()

        if self.skip_marker and self.skip_marker in commit_message:
            self.info(f"提交信息包含跳过标记 {self.skip_marker}，本次不回帖。")
            return True

        return False

    def reply(self, message):
        thread_url, thread_html = self.get_thread_page()

        formhash = self.get_formhash(thread_html)

        data = {
            "message": message.encode(self.charset, errors="ignore"),
            "posttime": str(int(time.time())),
            "formhash": formhash,
            "usesig": "0",
            "subject": "",
            "file": "",
        }

        seccodehash = self.extract_seccodehash(thread_html, strict=True)

        if seccodehash:
            self.info(f"检测到回帖验证码，idhash={seccodehash}")

            code = self.solve_captcha(
                idhash=seccodehash,
                modid="forum::reply",
                referer=thread_url,
            )

            if not code:
                raise RuntimeError(
                    "回帖验证码识别失败。建议给机器人账号关闭回帖验证码，或使用自建 Runner/白名单 IP。"
                )

            data.update(
                {
                    "seccodehash": seccodehash,
                    "seccodemodid": "forum::reply",
                    "seccodeverify": code,
                }
            )

        post_url = self.url(
            f"forum.php?mod=post&action=reply"
            f"&tid={self.tid}&extra=&replysubmit=yes"
            f"&infloat=yes&handlekey=fastpost&inajax=1"
        )

        resp = self.http(
            "POST",
            post_url,
            data=data,
            headers={
                "Referer": thread_url,
                "X-Requested-With": "XMLHttpRequest",
            },
        )

        if "succeed" in resp.text:
            link = self.first_match(
                [
                    r"succeedhandle_\w+\([\x27\x22]([^\x27\x22]+)[\x27\x22]",
                    r'"location":"([^"]+)"',
                ],
                resp.text,
            )

            success_url = self.absolute(link) if link else thread_url
            self.info(f"回帖成功：{success_url}")
            return success_url

        snippet = resp.text[:500]
        raise RuntimeError(f"回帖失败：{snippet}")

    def run(self):
        if self.should_skip():
            return

        self.info(f"目标论坛：{self.base}")
        self.info(f"目标帖子：tid={self.tid}")
        self.info(f"Dry Run：{self.dry_run}")
        self.info(f"字符集：{self.charset}")
        self.info(f"密码模式：{self.password_hash}")
        self.info(f"自动尝试密码模式：{self.auto_password_hash}")

        self.login()

        if self.dry_run:
            self.info("DISCUZ_DRY_RUN=true，已登录成功，但未执行回帖。")
            return

        message = self.build_message()

        self.info("即将发送内容预览：")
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

        debug = False
        if client:
            debug = client.debug_traceback
        else:
            debug = as_bool(env("DISCUZ_DEBUG_TRACEBACK", "false"), False)

        log.error(f"执行失败：{msg}", exc_info=debug)
        sys.exit(1)


if __name__ == "__main__":
    main()
