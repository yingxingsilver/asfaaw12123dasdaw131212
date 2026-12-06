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

        # 默认 plain，但在 login 逻辑里会自动检测是否需要 md5_formhash
        self.password_hash = (env("DISCUZ_PASSWORD_HASH", "plain") or "plain").lower()
        
        self.loginfield = env("DISCUZ_LOGINFIELD", "username") or "username"
        self.questionid = env("DISCUZ_QUESTIONID", "0") or "0"
        self.answer = env("DISCUZ_ANSWER", "") or ""
        self.cookietime = env("DISCUZ_COOKIE_TIME", "2592000") or "2592000"

        self.timeout = int(env("DISCUZ_TIMEOUT", "25") or "25")
        self.captcha_attempts = int(env("DISCUZ_CAPTCHA_ATTEMPTS", "10") or "10") # 增加重试次数
        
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
                
                # 强制设置编码，防止 GBK/UTF-8 混淆
                content_type = resp.headers.get("Content-Type", "").lower()
                if any(x in content_type for x in ("text/", "application/json")):
                     if resp.encoding is None or resp.encoding.lower() == 'iso-8859-1':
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

    def extract_tokens(self, html):
        """从登录页 HTML 中提取关键 Token"""
        
        # 1. Formhash
        formhash_match = re.search(r'name=["\']formhash["\'][^>]*value=["\']([^"\']+)["\']', html, re.I)
        if not formhash_match:
             # 备用正则，应对某些模板顺序不同
             formhash_match = re.search(r'value=["\']([^"\']+)["\'][^>]*name=["\']formhash["\']', html, re.I)
        
        if not formhash_match:
            raise RuntimeError("未在登录页找到 formhash，可能被 WAF 拦截或页面结构变更")
        formhash = formhash_match.group(1)

        # 2. Loginhash (通常在 URL 或 hidden input 中)
        loginhash_match = re.search(r'loginhash=([A-Za-z0-9_-]+)', html)
        if not loginhash_match:
             # 有时是在 JS 变量里 var loginhash = '...'
             loginhash_match = re.search(r"var\s+loginhash\s*=\s*['\"]([^'\"]+)['\"]", html)
        
        loginhash = loginhash_match.group(1) if loginhash_match else "L0000"

        # 3. Seccodehash (验证码 ID)
        seccode_match = re.search(r'name=["\']seccodehash["\'][^>]*value=["\']([^"\']+)["\']', html, re.I)
        if not seccode_match:
            seccode_match = re.search(r'idhash=([A-Za-z0-9_-]+)', html) # 兼容旧版写法
            
        seccodehash = seccode_match.group(1) if seccode_match else None

        return formhash, loginhash, seccodehash

    def solve_captcha(self, idhash, modid, referer):
        if not idhash:
            return None

        self.info(f"开始识别验证码，IDHash: {idhash}")

        for attempt in range(1, self.captcha_attempts + 1):
            rnd = str(random.random())
            
            # Step 1: Update Code (刷新计数器)
            update_url = self.url(
                f"misc.php?mod=seccode&action=update&idhash={idhash}&{rnd}&modid={modid}"
            )
            update_resp = self.http("GET", update_url, headers={"Referer": referer})
            
            # Extract new update param
            update_val_match = re.search(r"update=([^&]+)&idhash=", update_resp.text)
            update_val = update_val_match.group(1) if update_val_match else str(int(time.time()*1000))

            # Step 2: Get Image
            image_url = self.url(f"misc.php?mod=seccode&update={update_val}&idhash={idhash}")
            img_resp = self.http("GET", image_url, headers={
                "Referer": referer,
                "Accept": "image/webp,image/apng,image/*,*/*;q=0.8"
            })

            # Step 3: OCR
            try:
                code = self.ocr.classification(img_resp.content).strip()
                self.info(f"第 {attempt} 次 OCR 结果: '{code}'")
            except Exception as e:
                self.warning(f"OCR 异常: {e}")
                continue

            if not code:
                continue

            # Step 4: Verify Code
            check_url = self.url(
                f"misc.php?mod=seccode&action=check&inajax=1&modid={modid}&idhash={idhash}&secverify={quote(code)}"
            )
            check_resp = self.http("GET", check_url, headers={"Referer": referer})

            if "succeed" in check_resp.text:
                self.info("✅ 验证码校验通过！")
                return code
            else:
                self.warning(f"❌ 验证码校验失败 (Server said: {check_resp.text[:50]}...)")
                time.sleep(0.5)

        return None

    def login(self):
        login_page_url = self.url("member.php?mod=logging&action=login")
        
        self.info("正在访问登录页...")
        html = self.http("GET", login_page_url, headers={"Referer": self.base+"/"}).text
        
        formhash, loginhash, seccodehash = self.extract_tokens(html)
        self.info(f"提取成功 -> Formhash: {formhash}, Loginhash: {loginhash}, SecCodeHash: {seccodehash}")

        seccode = None
        
        # 【关键修改】如果检测到 seccodehash，直接去识别，不再盲猜无验证码模式
        if seccodehash:
            seccode = self.solve_captcha(seccodehash, "member::logging", login_page_url)
            if not seccode:
                raise RuntimeError("验证码识别连续失败，放弃登录。请检查账号是否被风控或更换 IP。")
        else:
            self.info("未检测到验证码 ID，尝试直接登录...")

        # 构造登录数据
        password_final = self.password
        
        # 简单的自适应：如果是 X3.5 且没指定 hash mode，通常用 plain，但如果失败可以后续加重试逻辑
        # 这里为了稳妥，我们先用 plain，因为大多数现代 DZ 前端都是 HTTPS 明文传或者 MD5(Formhash+Pass)
        # 鉴于你的报错是 "抱歉，验证码填写错误"，说明密码大概率是对的，只是缺了码。
        
        data = {
            "formhash": formhash,
            "referer": self.base + "/",
            "loginfield": self.loginfield,
            "username": self.username,
            "password": password_final, 
            "questionid": self.questionid,
            "answer": self.answer,
            "cookietime": self.cookietime,
        }

        if seccode and seccodehash:
            data["seccodehash"] = seccodehash
            data["seccodemodid"] = "member::logging"
            data["seccodeverify"] = seccode

        login_api_url = self.url(
            f"member.php?mod=logging&action=login&loginsubmit=yes&loginhash={loginhash}&inajax=1"
        )

        self.info("提交登录请求...")
        resp = self.http(
            "POST",
            login_api_url,
            data=data,
            headers={
                "Referer": login_page_url,
                "X-Requested-With": "XMLHttpRequest",
            },
        )

        if "succeed" in resp.text:
            self.info("🎉 登录成功！")
            return
        
        # 详细错误输出
        err_msg = resp.text
        if "抱歉" in err_msg or "error" in err_msg.lower():
             self.error(f"登录被拒：{err_msg[:200]}")
             # 如果是密码错误，可以尝试切换 hash 模式重试一次（可选高级功能）
             if "密码" in err_msg or "incorrect" in err_msg.lower():
                 self.warning("疑似密码错误，尝试 MD5(Formhash+Password) 模式...")
                 data["password"] = hashlib.md5((self.password + formhash).encode()).hexdigest()
                 resp_retry = self.http("POST", login_api_url, data=data, headers={"Referer": login_page_url})
                 if "succeed" in resp_retry.text:
                     self.info("MD5 模式下登录成功！")
                     return
                 else:
                     self.error(f"MD5 模式也失败：{resp_retry.text[:100]}")
                     
        raise RuntimeError(f"登录最终失败：{err_msg[:300]}")

    # ... (其余 reply_to_thread, build_message 等代码保持不变，参考上一轮对话的完整代码) ...
    
    def get_thread_page(self):
        thread_url = self.url(f"forum.php?mod=viewthread&tid={self.tid}")
        resp = self.http("GET", thread_url, headers={"Referer": self.url("forum.php")})
        if "member.php?mod=logging" in str(resp.url):
             raise RuntimeError("回帖时被踢回登录页，Session 失效")
        return thread_url, resp.text

    def find_formhash(self, html):
        match = re.search(r'name=["\']formhash["\'][^>]*value=["\']([^"\']+)["\']', html, re.I)
        if not match:
            raise RuntimeError("帖子页未找到 formhash")
        return match.group(1)

    def read_version(self):
        workspace = Path(os.getenv("GITHUB_WORKSPACE") or ".").resolve()
        file_path = workspace / self.version_file
        if not file_path.exists():
            return "Unknown"
        
        text = file_path.read_text(encoding="utf-8", errors="ignore")
        match = re.search(r"@version\s+([\d\.]+)", text)
        return match.group(1) if match else "Unknown"

    def sanitize_ubb(self, text):
        if not text: return ""
        replacements = {'<': '＜', '>': '＞', '&': '＆', '"': '”', "'": '’', '\\': '＼', '[': '［', ']': '］'}
        for k, v in replacements.items():
            text = text.replace(k, v)
        return text.strip()

    def build_message(self):
        version = self.read_version()
        now_str = datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d %H:%M:%S")
        
        # 获取 Commit Info
        commits_json = os.getenv("COMMITS_JSON", "[]")
        commit_list = []
        try:
            commit_list = json.loads(commits_json)
        except:
            pass
            
        changes_lines = []
        if commit_list:
            for c in commit_list:
                msg = c.get("message", "").splitlines()[0].strip()
                sha_short = c.get("id", "")[:7]
                if msg:
                    changes_lines.append(f"- {msg} ({sha_short})")
        else:
            single_msg = os.getenv("COMMIT_MESSAGE", "").strip()
            if single_msg:
                changes_lines.append(single_msg)
                
        changes_text = "\n".join(changes_lines) if changes_lines else "无详细说明"
        changes_text = self.sanitize_ubb(changes_text)
        
        repo = os.getenv("GITHUB_REPOSITORY", "")
        sha = os.getenv("GITHUB_SHA", "")
        server = os.getenv("GITHUB_SERVER_URL", "https://github.com")
        commit_link = f"{server}/{repo}/commit/{sha}" if repo and sha else "#"

        body = (
            f"更新日志：{version}\n"
            f"更新时间：{now_str}\n"
            f"更新内容：\n{changes_text}\n"
            f"永久链接：[url={commit_link}]Github[/url]"
        )
        
        if len(body) > self.max_length:
            body = body[:self.max_length-3] + "..."
            
        return body

    def reply(self, message):
        thread_url, html = self.get_thread_page()
        formhash = self.find_formhash(html)
        
        # 检查回帖是否有独立验证码 (通常快速回复没有，除非设置了严格模式)
        seccode_match = re.search(r'name=["\']seccodehash["\'][^>]*value=["\']([^"\']+)["\']', html, re.I)
        seccode_data = {}
        if seccode_match:
             sh = seccode_match.group(1)
             sc = self.solve_captcha(sh, "forum::reply", thread_url)
             if sc:
                 seccode_data = {"seccodehash": sh, "seccodemodid": "forum::reply", "seccodeverify": sc}

        post_url = self.url(f"forum.php?mod=post&action=reply&tid={self.tid}&extra=&replysubmit=yes&infloat=yes&handlekey=fastpost&inajax=1")
        
        payload = {
            "message": message.encode(self.charset),
            "posttime": str(int(time.time())),
            "formhash": formhash,
            "usesig": "0",
            "subject": "",
            **seccode_data
        }
        
        resp = self.http("POST", post_url, data=payload, headers={"Referer": thread_url})
        
        if "succeed" in resp.text:
            self.info("✅ 回帖发送成功！")
        else:
            raise RuntimeError(f"回帖失败：{resp.text[:200]}")

    def run(self):
        if self.should_skip(): return
        
        self.info("--- Start Execution ---")
        self.login()
        
        if self.dry_run:
            self.info("DRY RUN enabled. Skipping reply.")
            return
            
        msg = self.build_message()
        self.info("Sending Reply...")
        self.reply(msg)

    def should_skip(self):
        marker = os.getenv("COMMIT_MESSAGE", "").lower()
        return self.skip_marker and self.skip_marker in marker

def main():
    try:
        client = DiscuzX35AutoReply()
        client.run()
    except Exception as e:
        log.error(f"FATAL ERROR: {e}", exc_info=True)
        sys.exit(1)

if __name__ == "__main__":
    main()
