#!/usr/bin/env python3
"""
Folio: a local PDF bookshelf and reader that runs entirely on your Mac.

    python3 server.py           start the server, then open http://localhost:2665
    python3 server.py --open    start it and open your browser
    python3 server.py --help    all options

Books you add are copied into the library folder
(~/Library/Application Support/Folio on macOS). Your original files are never
touched. Needs only Python 3.9 or newer; no extra packages.
"""

from __future__ import annotations

import argparse
import errno
import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

APP_NAME = "Folio"
APP_ID = "folio"
VERSION = "1.1.0"
DEFAULT_PORT = 2665  # spells B-O-O-K on a phone keypad

MAX_UPLOAD_BYTES = 4 * 1024 ** 3
MAX_COVER_BYTES = 8 * 1024 ** 2
MAX_JSON_BYTES = 2 * 1024 ** 2
CHUNK = 256 * 1024

HERE = Path(__file__).resolve().parent
STATIC_DIR = (HERE / "static").resolve()

ID_RE = re.compile(r"[a-f0-9]{12}")

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".ico": "image/x-icon",
    ".wasm": "application/wasm",
    ".bcmap": "application/octet-stream",
    ".pfb": "application/octet-stream",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".icc": "application/vnd.iccprofile",
    ".txt": "text/plain; charset=utf-8",
}

COVER_TYPES = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp"}

LAYOUTS = {"auto", "single", "spread", "scroll", "text"}
READER_THEMES = {"paper", "sepia", "night"}
APPEARANCES = {"auto", "light", "dark"}
SORTS = {"recent", "added", "title", "author", "progress"}

DEFAULT_PREFS = {
    "appearance": "auto",
    "readerTheme": "paper",
    "sort": "recent",
    "textSize": None,
    "phoneReaderTheme": None,
}

DEVICE_COOKIE = "folio_device"
DEVICE_COOKIE_AGE = 400 * 24 * 3600  # browsers cap cookie lifetimes at 400 days
PAIR_WINDOW = 15 * 60
PAIR_TRIES_PER_DEVICE = 8
PAIR_TRIES_TOTAL = 30

DEFAULT_SETTINGS = {"layout": "auto", "zoom": "fit", "coverAlone": True}

CSP = (
    "default-src 'self'; "
    "script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob:; "
    "font-src 'self' data: blob:; "
    "connect-src 'self'; "
    "worker-src 'self' blob:; "
    "object-src 'none'; "
    "base-uri 'self'; "
    "form-action 'none'; "
    "frame-ancestors 'none'"
)

QUIET = False


def log(message: str) -> None:
    if not QUIET:
        stamp = time.strftime("%H:%M:%S")
        print(f"[{stamp}] {message}", file=sys.stderr, flush=True)


def now_ms() -> int:
    return int(time.time() * 1000)


def default_data_dir() -> Path:
    env = os.environ.get("FOLIO_DATA")
    if env:
        return Path(env).expanduser()
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / APP_NAME
    xdg = os.environ.get("XDG_DATA_HOME")
    base = Path(xdg).expanduser() if xdg else Path.home() / ".local" / "share"
    return base / APP_ID


class ApiError(Exception):
    def __init__(self, status: int, message: str, **extra):
        super().__init__(message)
        self.status = int(status)
        self.message = message
        self.extra = extra


# ---------------------------------------------------------------------------
# Value cleaning
# ---------------------------------------------------------------------------

_JUNK_TAGS = re.compile(
    r"[\(\[\{][^\)\]\}]*(z-?lib|libgen|ebook|pdfdrive|www\.|\.com|\.org|\.net|epub|retail)[^\)\]\}]*[\)\]\}]",
    re.IGNORECASE,
)


def normalize_settings(raw) -> dict:
    """Lenient: used when loading the library file."""
    settings = dict(DEFAULT_SETTINGS)
    if isinstance(raw, dict):
        if raw.get("layout") in LAYOUTS:
            settings["layout"] = raw["layout"]
        zoom = raw.get("zoom")
        if zoom in ("fit", "width") or (isinstance(zoom, (int, float)) and not isinstance(zoom, bool) and 0.1 <= zoom <= 10):
            settings["zoom"] = zoom
        if isinstance(raw.get("coverAlone"), bool):
            settings["coverAlone"] = raw["coverAlone"]
    return settings


def merge_settings(current: dict, value) -> dict:
    """Strict: used for updates from the app."""
    if not isinstance(value, dict):
        raise ApiError(400, "Settings must be an object.")
    settings = dict(current)
    if "layout" in value:
        if value["layout"] not in LAYOUTS:
            raise ApiError(400, "Unknown layout.")
        settings["layout"] = value["layout"]
    if "zoom" in value:
        zoom = value["zoom"]
        settings["zoom"] = zoom if zoom in ("fit", "width") else round(as_float(zoom, 0.1, 10), 3)
    if "coverAlone" in value:
        settings["coverAlone"] = bool(value["coverAlone"])
    return settings


def title_from_filename(name: str) -> str:
    stem = Path(name or "").stem or "Untitled"
    stem = _JUNK_TAGS.sub(" ", stem)
    stem = stem.replace("_", " ")
    if " " not in stem and stem.count(".") >= 2:
        stem = stem.replace(".", " ")
    stem = re.sub(r"\s+", " ", stem).strip(" -.")
    return stem[:300] or "Untitled"


def clean_text(value, limit: int) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ApiError(400, "Expected text.")
    value = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", value)
    value = re.sub(r"\s+", " ", value).strip()
    return value[:limit]


def as_int(value, lo: int, hi: int) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ApiError(400, "Expected a number.")
    if value != value:  # NaN
        raise ApiError(400, "Expected a number.")
    return int(max(lo, min(hi, int(value))))


def as_float(value, lo: float, hi: float) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ApiError(400, "Expected a number.")
    value = float(value)
    if value != value or value in (float("inf"), float("-inf")):
        raise ApiError(400, "Expected a number.")
    return max(lo, min(hi, value))


def new_pair_code() -> str:
    return f"{secrets.randbelow(10 ** 8):08d}"


def device_name(user_agent: str) -> str:
    ua = user_agent or ""
    if "iPhone" in ua:
        kind = "iPhone"
    elif "iPad" in ua:
        kind = "iPad"
    elif "Android" in ua:
        kind = "Android phone" if "Mobile" in ua else "Android tablet"
    elif "Macintosh" in ua:
        kind = "Mac or iPad"
    elif "Windows" in ua:
        kind = "Windows PC"
    elif "Linux" in ua:
        kind = "Linux computer"
    else:
        kind = "Device"
    for marker, browser in (("EdgiOS", "Edge"), ("Edg/", "Edge"), ("CriOS", "Chrome"), ("FxiOS", "Firefox"),
                            ("Firefox/", "Firefox"), ("Chrome/", "Chrome"), ("Safari/", "Safari")):
        if marker in ua:
            return f"{kind}, {browser}"
    return kind


def network_addresses():
    """IPv4 addresses other devices can use to reach this computer, best first."""
    found = []
    for cmd in (["/sbin/ifconfig"], ["ifconfig"]):
        try:
            out = subprocess.run(cmd, capture_output=True, text=True, timeout=3).stdout
            found = re.findall(r"\binet (?:addr:)?(\d+\.\d+\.\d+\.\d+)", out)
            break
        except (OSError, subprocess.SubprocessError):
            continue
    if not found:
        try:
            out = subprocess.run(["ip", "-4", "-o", "addr"], capture_output=True, text=True, timeout=3).stdout
            found = re.findall(r"\binet (\d+\.\d+\.\d+\.\d+)", out)
        except (OSError, subprocess.SubprocessError):
            pass
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("192.0.2.1", 9))  # picks the main interface; no packets are sent
            found.insert(0, s.getsockname()[0])
    except OSError:
        pass
    tailscale = ipaddress.ip_network("100.64.0.0/10")
    results, seen = [], set()
    for ip in found:
        if ip in seen:
            continue
        seen.add(ip)
        addr = ipaddress.ip_address(ip)
        if addr.is_loopback or addr.is_link_local or addr.is_unspecified:
            continue
        if addr in tailscale:
            results.append({"ip": ip, "kind": "tailscale", "label": "Tailscale, works away from home"})
        elif addr.is_private:
            results.append({"ip": ip, "kind": "lan", "label": "Same Wi-Fi as this Mac"})
    results.sort(key=lambda a: 0 if a["kind"] == "lan" else 1)
    return results


def sniff_image(data: bytes):
    if data[:3] == b"\xff\xd8\xff":
        return ".jpg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return ".png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    return None


# ---------------------------------------------------------------------------
# Library storage
# ---------------------------------------------------------------------------


class Library:
    """Books on disk plus a small JSON index. All mutations go through the lock."""

    def __init__(self, root: Path):
        self.root = root
        self.books_dir = root / "books"
        self.covers_dir = root / "covers"
        self.db_path = root / "library.json"
        self.lock = threading.RLock()
        for folder in (self.root, self.books_dir, self.covers_dir):
            folder.mkdir(parents=True, exist_ok=True)
        for partial in self.books_dir.glob(".upload-*.part"):
            try:
                partial.unlink()
            except OSError:
                pass
        self._needs_save = False
        self.data = self._load()
        if self._recover_orphans() or self._needs_save:
            self.save()

    # -- persistence --------------------------------------------------------

    def _load(self) -> dict:
        raw = None
        if self.db_path.exists():
            try:
                with open(self.db_path, "r", encoding="utf-8") as fh:
                    raw = json.load(fh)
            except (OSError, ValueError) as exc:
                backup = self.db_path.with_name(f"library.unreadable-{int(time.time())}.json")
                try:
                    shutil.copy2(self.db_path, backup)
                except OSError:
                    pass
                log(f"Couldn't read library.json ({exc}). Saved a copy as {backup.name} and rebuilt the index.")
        if not isinstance(raw, dict):
            raw = {}
        books = {}
        stored = raw.get("books")
        if isinstance(stored, dict):
            for book_id, rec in stored.items():
                if isinstance(rec, dict) and ID_RE.fullmatch(str(book_id)):
                    books[book_id] = self._normalize(book_id, rec)
        prefs = dict(DEFAULT_PREFS)
        stored_prefs = raw.get("prefs")
        if isinstance(stored_prefs, dict):
            for key in DEFAULT_PREFS:
                if key in stored_prefs:
                    try:
                        prefs.update(self._clean_prefs({key: stored_prefs[key]}))
                    except ApiError:
                        pass
        phone = {"enabled": False, "keepAwake": True, "code": "", "devices": []}
        stored_phone = raw.get("phone")
        if isinstance(stored_phone, dict):
            phone["enabled"] = stored_phone.get("enabled") is True
            phone["keepAwake"] = stored_phone.get("keepAwake") is not False
            code = stored_phone.get("code")
            if isinstance(code, str) and re.fullmatch(r"\d{8}", code):
                phone["code"] = code
            for dev in stored_phone.get("devices") or []:
                if isinstance(dev, dict) and isinstance(dev.get("hash"), str) and isinstance(dev.get("id"), str):
                    phone["devices"].append({
                        "id": dev["id"][:32],
                        "hash": dev["hash"][:128],
                        "name": str(dev.get("name") or "Device")[:80],
                        "createdAt": dev.get("createdAt") if isinstance(dev.get("createdAt"), int) else now_ms(),
                        "lastSeen": dev.get("lastSeen") if isinstance(dev.get("lastSeen"), int) else 0,
                    })
        if not phone["code"]:
            phone["code"] = new_pair_code()
            self._needs_save = True
        return {"version": 1, "books": books, "prefs": prefs, "phone": phone}

    def save(self) -> None:
        with self.lock:
            tmp = self.db_path.with_name("library.json.tmp")
            payload = json.dumps(self.data, ensure_ascii=False, indent=1)
            with open(tmp, "w", encoding="utf-8") as fh:
                fh.write(payload)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp, self.db_path)

    def _recover_orphans(self) -> bool:
        """Re-add PDFs found in the books folder that the index doesn't know about."""
        added = False
        for pdf in sorted(self.books_dir.glob("*.pdf")):
            book_id = pdf.stem
            if not ID_RE.fullmatch(book_id) or book_id in self.data["books"]:
                continue
            rec = self._normalize(book_id, {
                "title": "Recovered book",
                "fileName": pdf.name,
                "size": pdf.stat().st_size,
                "addedAt": int(pdf.stat().st_mtime * 1000),
                "needsMeta": True,
            })
            for ext in COVER_TYPES.values():
                if (self.covers_dir / f"{book_id}{ext}").exists():
                    rec.update(hasCover=True, coverExt=ext, coverVersion=1)
                    break
            self.data["books"][book_id] = rec
            added = True
            log(f"Recovered {pdf.name} into the library index.")
        return added

    @staticmethod
    def _normalize(book_id: str, rec: dict) -> dict:
        def pick(key, kind, default):
            value = rec.get(key, default)
            if isinstance(value, bool) or not isinstance(value, kind):
                return default
            return value

        bookmarks = []
        if isinstance(rec.get("bookmarks"), list):
            for bm in rec["bookmarks"][:1000]:
                if isinstance(bm, dict) and isinstance(bm.get("page"), int) and not isinstance(bm.get("page"), bool):
                    bookmarks.append({
                        "page": max(1, bm["page"]),
                        "createdAt": bm.get("createdAt") if isinstance(bm.get("createdAt"), int) else 0,
                        "note": bm.get("note")[:500] if isinstance(bm.get("note"), str) else "",
                    })
        page_size = rec.get("pageSize")
        if not (isinstance(page_size, list) and len(page_size) == 2 and all(isinstance(v, (int, float)) for v in page_size)):
            page_size = None
        out = {
            "id": book_id,
            "title": pick("title", str, "Untitled") or "Untitled",
            "author": pick("author", str, ""),
            "fileName": pick("fileName", str, ""),
            "size": pick("size", int, 0),
            "sha256": pick("sha256", str, ""),
            "addedAt": pick("addedAt", int, now_ms()),
            "lastOpenedAt": rec.get("lastOpenedAt") if isinstance(rec.get("lastOpenedAt"), int) else None,
            "pages": pick("pages", int, 0),
            "page": max(1, pick("page", int, 1)),
            "maxPage": max(1, pick("maxPage", int, 1)),
            "pageUpdatedAt": pick("pageUpdatedAt", int, 0),
            "finished": rec.get("finished") is True,
            "finishedAt": rec.get("finishedAt") if isinstance(rec.get("finishedAt"), int) else None,
            "aspect": float(rec["aspect"]) if isinstance(rec.get("aspect"), (int, float)) and not isinstance(rec.get("aspect"), bool) else 0.667,
            "pageSize": page_size,
            "bodyPt": float(rec["bodyPt"]) if isinstance(rec.get("bodyPt"), (int, float)) and not isinstance(rec.get("bodyPt"), bool) else None,
            "hasCover": rec.get("hasCover") is True,
            "coverExt": rec.get("coverExt") if rec.get("coverExt") in COVER_TYPES.values() else None,
            "coverVersion": pick("coverVersion", int, 0),
            "needsMeta": rec.get("needsMeta") is not False,
            "chapter": pick("chapter", str, ""),
            "readSeconds": max(0, pick("readSeconds", int, 0)),
            "pagesRead": max(0, pick("pagesRead", int, 0)),
            "bookmarks": bookmarks,
            "settings": normalize_settings(rec.get("settings")),
            # Phones get their own layout per book, so reading in text view on a phone doesn't
            # change how the book opens on your Mac.
            "phoneSettings": normalize_settings(rec.get("phoneSettings")),
        }
        if out["hasCover"] and not out["coverExt"]:
            out["hasCover"] = False
        return out

    # -- queries --------------------------------------------------------------

    def pdf_path(self, book_id: str) -> Path:
        return self.books_dir / f"{book_id}.pdf"

    def cover_path(self, rec: dict):
        if rec.get("hasCover") and rec.get("coverExt"):
            return self.covers_dir / f"{rec['id']}{rec['coverExt']}"
        return None

    def get(self, book_id: str) -> dict:
        rec = self.data["books"].get(book_id)
        if rec is None:
            raise ApiError(404, "That book isn't on your shelf.")
        return rec

    def public(self, rec: dict) -> dict:
        out = dict(rec)
        out.pop("sha256", None)
        pages = rec["pages"]
        if rec["finished"]:
            progress = 1.0
        elif pages > 1:
            progress = (min(rec["page"], pages) - 1) / (pages - 1)
        else:
            progress = 0.0
        out["progress"] = round(progress, 4)
        out["fileUrl"] = f"/api/books/{rec['id']}/file"
        out["coverUrl"] = f"/api/books/{rec['id']}/cover?v={rec['coverVersion']}" if rec["hasCover"] else None
        out["missing"] = not self.pdf_path(rec["id"]).exists()
        return out

    def stats(self) -> dict:
        seconds = sum(b["readSeconds"] for b in self.data["books"].values() if b["pagesRead"] >= 3)
        pages = sum(b["pagesRead"] for b in self.data["books"].values() if b["pagesRead"] >= 3)
        return {"secondsPerPage": round(seconds / pages, 1) if pages >= 10 and seconds > 0 else None}

    def snapshot(self) -> dict:
        with self.lock:
            return {
                "books": [self.public(b) for b in self.data["books"].values()],
                "prefs": dict(self.data["prefs"]),
                "stats": self.stats(),
                "libraryPath": str(self.root),
                "version": VERSION,
            }

    # -- mutations ------------------------------------------------------------

    def add_upload(self, stream, length: int, file_name: str):
        book_id = secrets.token_hex(6)
        tmp = self.books_dir / f".upload-{book_id}.part"
        digest = hashlib.sha256()
        head = b""
        remaining = length
        try:
            with open(tmp, "wb") as fh:
                while remaining > 0:
                    chunk = stream.read(min(CHUNK, remaining))
                    if not chunk:
                        break
                    if len(head) < 1024:
                        head += chunk[: 1024 - len(head)]
                    digest.update(chunk)
                    fh.write(chunk)
                    remaining -= len(chunk)
            if remaining:
                raise ApiError(400, "The upload was interrupted before the whole file arrived.")
            if b"%PDF-" not in head:
                raise ApiError(415, "That file isn't a PDF.")
            sha = digest.hexdigest()
            with self.lock:
                for rec in self.data["books"].values():
                    if rec["sha256"] == sha and self.pdf_path(rec["id"]).exists():
                        return rec, True
                os.replace(tmp, self.pdf_path(book_id))
                rec = self._normalize(book_id, {
                    "title": title_from_filename(file_name),
                    "fileName": Path(file_name).name[:300] if file_name else f"{book_id}.pdf",
                    "size": length,
                    "sha256": sha,
                    "addedAt": now_ms(),
                    "needsMeta": True,
                })
                self.data["books"][book_id] = rec
                self.save()
                return rec, False
        finally:
            if tmp.exists():
                try:
                    tmp.unlink()
                except OSError:
                    pass

    def update(self, book_id: str, patch) -> dict:
        if not isinstance(patch, dict):
            raise ApiError(400, "Expected a JSON object.")
        with self.lock:
            rec = self.get(book_id)
            for key, value in patch.items():
                if key == "title":
                    title = clean_text(value, 300)
                    if not title:
                        raise ApiError(400, "A book needs a title.")
                    rec["title"] = title
                elif key == "author":
                    rec["author"] = clean_text(value, 300)
                elif key == "pages":
                    rec["pages"] = as_int(value, 1, 1_000_000)
                elif key == "page":
                    rec["page"] = as_int(value, 1, 1_000_000)
                    rec["pageUpdatedAt"] = now_ms()
                elif key == "opened":
                    if value:
                        rec["lastOpenedAt"] = now_ms()
                elif key == "finished":
                    rec["finished"] = bool(value)
                    rec["finishedAt"] = now_ms() if value else None
                elif key == "reset":
                    if value:
                        rec.update(page=1, maxPage=1, finished=False, finishedAt=None, chapter="", pageUpdatedAt=now_ms())
                elif key == "aspect":
                    rec["aspect"] = round(as_float(value, 0.2, 5.0), 4)
                elif key == "pageSize":
                    if not (isinstance(value, list) and len(value) == 2):
                        raise ApiError(400, "pageSize must be [width, height].")
                    rec["pageSize"] = [round(as_float(v, 1, 50000), 2) for v in value]
                elif key == "bodyPt":
                    rec["bodyPt"] = None if value is None else round(as_float(value, 3, 96), 2)
                elif key == "needsMeta":
                    rec["needsMeta"] = bool(value)
                elif key == "chapter":
                    rec["chapter"] = clean_text(value, 300)
                elif key == "addReadSeconds":
                    rec["readSeconds"] += as_int(value, 0, 3600)
                elif key == "addPagesRead":
                    rec["pagesRead"] += as_int(value, 0, 50)
                elif key == "bookmarks":
                    if not isinstance(value, list) or len(value) > 1000:
                        raise ApiError(400, "Bookmarks must be a list.")
                    marks, seen = [], set()
                    for bm in value:
                        if not isinstance(bm, dict):
                            raise ApiError(400, "Each bookmark must be an object.")
                        page = as_int(bm.get("page"), 1, 1_000_000)
                        if page in seen:
                            continue
                        seen.add(page)
                        created = bm.get("createdAt")
                        marks.append({
                            "page": page,
                            "createdAt": created if isinstance(created, int) and not isinstance(created, bool) else now_ms(),
                            "note": clean_text(bm.get("note"), 500),
                        })
                    rec["bookmarks"] = sorted(marks, key=lambda m: m["page"])
                elif key in ("settings", "phoneSettings"):
                    rec[key] = merge_settings(rec[key], value)
                # Unknown keys are ignored so older servers tolerate newer clients.
            if rec["pages"]:
                rec["page"] = min(rec["page"], rec["pages"])
            rec["maxPage"] = max(rec["maxPage"], rec["page"])
            if rec["pages"]:
                rec["maxPage"] = min(rec["maxPage"], rec["pages"])
            self.save()
            return rec

    def set_cover(self, book_id: str, data: bytes) -> dict:
        ext = sniff_image(data)
        if not ext:
            raise ApiError(415, "Covers must be JPEG, PNG or WebP images.")
        with self.lock:
            rec = self.get(book_id)
            target = self.covers_dir / f"{book_id}{ext}"
            tmp = self.covers_dir / f".{book_id}{ext}.tmp"
            with open(tmp, "wb") as fh:
                fh.write(data)
            os.replace(tmp, target)
            for other in COVER_TYPES.values():
                if other != ext:
                    stale = self.covers_dir / f"{book_id}{other}"
                    if stale.exists():
                        stale.unlink()
            rec.update(hasCover=True, coverExt=ext, coverVersion=rec["coverVersion"] + 1)
            self.save()
            return rec

    def delete(self, book_id: str) -> None:
        with self.lock:
            rec = self.get(book_id)
            for path in [self.pdf_path(book_id)] + [self.covers_dir / f"{book_id}{e}" for e in COVER_TYPES.values()]:
                try:
                    path.unlink()
                except FileNotFoundError:
                    pass
            del self.data["books"][rec["id"]]
            self.save()

    @staticmethod
    def _clean_prefs(patch: dict) -> dict:
        out = {}
        if "appearance" in patch:
            if patch["appearance"] not in APPEARANCES:
                raise ApiError(400, "Unknown appearance.")
            out["appearance"] = patch["appearance"]
        if "readerTheme" in patch:
            if patch["readerTheme"] not in READER_THEMES:
                raise ApiError(400, "Unknown reader theme.")
            out["readerTheme"] = patch["readerTheme"]
        if "phoneReaderTheme" in patch:
            if patch["phoneReaderTheme"] is not None and patch["phoneReaderTheme"] not in READER_THEMES:
                raise ApiError(400, "Unknown reader theme.")
            out["phoneReaderTheme"] = patch["phoneReaderTheme"]
        if "sort" in patch:
            if patch["sort"] not in SORTS:
                raise ApiError(400, "Unknown sort order.")
            out["sort"] = patch["sort"]
        if "textSize" in patch:
            size = patch["textSize"]
            out["textSize"] = None if size is None else as_int(size, 12, 40)
        return out

    def update_prefs(self, patch) -> dict:
        if not isinstance(patch, dict):
            raise ApiError(400, "Expected a JSON object.")
        with self.lock:
            self.data["prefs"].update(self._clean_prefs(patch))
            self.save()
            return dict(self.data["prefs"])

    # -- phone pairing ----------------------------------------------------------

    @property
    def phone(self) -> dict:
        return self.data["phone"]

    def new_code(self) -> str:
        with self.lock:
            self.phone["code"] = new_pair_code()
            self.save()
            return self.phone["code"]

    def add_device(self, name: str) -> str:
        token = secrets.token_urlsafe(32)
        with self.lock:
            self.phone["devices"].append({
                "id": secrets.token_hex(6),
                "hash": hashlib.sha256(token.encode()).hexdigest(),
                "name": name[:80],
                "createdAt": now_ms(),
                "lastSeen": now_ms(),
            })
            self.phone["devices"] = self.phone["devices"][-20:]
            self.save()
        return token

    def find_device(self, token: str):
        if not token:
            return None
        digest = hashlib.sha256(token.encode()).hexdigest()
        with self.lock:
            for dev in self.phone["devices"]:
                if hmac.compare_digest(dev["hash"], digest):
                    if now_ms() - dev["lastSeen"] > 10 * 60 * 1000:
                        dev["lastSeen"] = now_ms()
                        self.save()
                    return dev
        return None

    def forget_devices(self, device_id=None) -> None:
        with self.lock:
            if device_id:
                self.phone["devices"] = [d for d in self.phone["devices"] if d["id"] != device_id]
            else:
                self.phone["devices"] = []
            self.save()


# ---------------------------------------------------------------------------
# HTTP
# ---------------------------------------------------------------------------

BOOK = r"(?P<id>[a-f0-9]{12})"
ROUTES = [
    ("GET", re.compile(r"/api/health"), "health"),
    ("GET", re.compile(r"/api/library"), "library"),
    ("POST", re.compile(r"/api/books"), "upload"),
    ("GET", re.compile(rf"/api/books/{BOOK}/file"), "book_file"),
    ("HEAD", re.compile(rf"/api/books/{BOOK}/file"), "book_file"),
    ("GET", re.compile(rf"/api/books/{BOOK}"), "get_book"),
    ("PATCH", re.compile(rf"/api/books/{BOOK}"), "patch_book"),
    ("DELETE", re.compile(rf"/api/books/{BOOK}"), "delete_book"),
    ("GET", re.compile(rf"/api/books/{BOOK}/cover"), "book_cover"),
    ("HEAD", re.compile(rf"/api/books/{BOOK}/cover"), "book_cover"),
    ("PUT", re.compile(rf"/api/books/{BOOK}/cover"), "put_cover"),
    ("PATCH", re.compile(r"/api/prefs"), "patch_prefs"),
    ("POST", re.compile(r"/api/reveal"), "reveal"),
    ("POST", re.compile(r"/api/shutdown"), "shutdown"),
    ("GET", re.compile(r"/api/phone"), "phone"),
    ("PATCH", re.compile(r"/api/phone"), "patch_phone"),
    ("POST", re.compile(r"/api/pair"), "pair"),
]

LOOPBACK_NAMES = {"localhost", "127.0.0.1", "[::1]", "::1"}
# Only the Mac running Folio may change these.
LOCAL_ONLY = {"reveal", "shutdown", "phone", "patch_phone"}
# Reachable from other devices before they're paired.
OPEN_ROUTES = {"health", "pair"}


class Handler(BaseHTTPRequestHandler):
    server_version = f"{APP_NAME}/{VERSION}"
    protocol_version = "HTTP/1.1"

    # The ThreadingHTTPServer instances share these via the class attribute set in main().
    library: Library = None  # type: ignore[assignment]
    app = None

    def log_message(self, fmt, *args):  # noqa: N802 (stdlib name)
        if self.app and self.app.verbose:
            log(f"{self.address_string()} {fmt % args}")

    # -- method entry points ------------------------------------------------

    def do_GET(self):  # noqa: N802
        self._dispatch("GET")

    def do_HEAD(self):  # noqa: N802
        self._dispatch("HEAD")

    def do_POST(self):  # noqa: N802
        self._dispatch("POST")

    def do_PUT(self):  # noqa: N802
        self._dispatch("PUT")

    def do_PATCH(self):  # noqa: N802
        self._dispatch("PATCH")

    def do_DELETE(self):  # noqa: N802
        self._dispatch("DELETE")

    # -- plumbing -------------------------------------------------------------

    def _dispatch(self, method: str) -> None:
        try:
            parsed = urllib.parse.urlsplit(self.path)
            path = urllib.parse.unquote(parsed.path)
            self.is_local = self._is_local_client()
            if self.is_local and not self._host_allowed():
                raise ApiError(403, "Requests must be made to localhost.")
            if path.startswith("/api/"):
                if self.headers.get("Sec-Fetch-Site") == "cross-site":
                    raise ApiError(403, "Cross-site requests aren't allowed.")
                if method not in ("GET", "HEAD") and not self._origin_allowed():
                    raise ApiError(403, "Cross-site requests aren't allowed.")
                for route_method, pattern, name in ROUTES:
                    match = pattern.fullmatch(path)
                    if match and route_method == method:
                        if not self.is_local:
                            if name in LOCAL_ONLY:
                                raise ApiError(403, "That can only be changed on the Mac that runs Folio.")
                            if name not in OPEN_ROUTES and not self._paired_device():
                                raise ApiError(401, "This device isn't connected to Folio yet.", pair=True)
                        getattr(self, f"api_{name}")(**match.groupdict())
                        return
                if any(p.fullmatch(path) for _, p, _ in ROUTES):
                    raise ApiError(405, "Method not allowed.")
                raise ApiError(404, "Not found.")
            if method not in ("GET", "HEAD"):
                raise ApiError(405, "Method not allowed.")
            self._serve_static(path, head=(method == "HEAD"))
        except ApiError as exc:
            self._send_error_safely(exc.message, exc.status, close=method not in ("GET", "HEAD"), extra=exc.extra)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True
        except Exception as exc:  # pragma: no cover - last-resort guard
            log(f"Error handling {method} {self.path}: {exc!r}")
            self._send_error_safely("Something went wrong on the Folio server. Check the log for details.", 500, close=True)

    def _send_error_safely(self, message: str, status: int, close: bool, extra=None) -> None:
        try:
            self._send_json({"error": message, **(extra or {})}, status, close=close)
        except OSError:
            self.close_connection = True

    def _is_local_client(self) -> bool:
        ip = str(self.client_address[0])
        if ip.startswith("::ffff:"):
            ip = ip[7:]
        try:
            return ipaddress.ip_address(ip).is_loopback
        except ValueError:
            return False

    def _device_token(self) -> str:
        for part in (self.headers.get("Cookie") or "").split(";"):
            name, _, value = part.strip().partition("=")
            if name == DEVICE_COOKIE:
                return value
        return ""

    def _paired_device(self):
        return self.library.find_device(self._device_token())

    def _host_allowed(self) -> bool:
        host = (self.headers.get("Host") or "").strip().lower()
        if host.startswith("["):
            name = host.split("]")[0] + "]"
        else:
            name = host.rsplit(":", 1)[0] if ":" in host else host
        return name in LOOPBACK_NAMES or name.endswith(".localhost")

    def _origin_allowed(self) -> bool:
        origin = self.headers.get("Origin")
        if origin is None:
            return True  # curl, scripts, the launcher
        if origin == "null":
            return False
        return urllib.parse.urlsplit(origin).netloc.lower() == (self.headers.get("Host") or "").lower()

    def _common_headers(self) -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")

    def _send_json(self, payload, status: int = 200, close: bool = False, headers=None) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        self._common_headers()
        if close:
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _read_body(self, limit: int) -> bytes:
        length = self._content_length()
        if length > limit:
            raise ApiError(413, "That request is too large.")
        return self.rfile.read(length) if length else b""

    def _content_length(self) -> int:
        if self.headers.get("Transfer-Encoding", "").lower() == "chunked":
            raise ApiError(411, "Send the request with a Content-Length.")
        try:
            return max(0, int(self.headers.get("Content-Length") or 0))
        except ValueError:
            raise ApiError(400, "Bad Content-Length.")

    def _read_json(self):
        raw = self._read_body(MAX_JSON_BYTES)
        if not raw:
            return {}
        try:
            return json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise ApiError(400, "The request body isn't valid JSON.")

    def _send_file(self, path: Path, content_type: str, head: bool = False, cache: str = "no-cache") -> None:
        try:
            st = path.stat()
        except FileNotFoundError:
            raise ApiError(404, "Not found.")
        size = st.st_size
        etag = f'"{st.st_mtime_ns:x}-{size:x}"'
        last_modified = self.date_time_string(int(st.st_mtime))
        start, end = 0, size - 1
        status = 200
        range_header = self.headers.get("Range")
        if range_header:
            match = re.fullmatch(r"\s*bytes=(\d*)-(\d*)\s*", range_header)
            if match and (match.group(1) or match.group(2)):
                first, last = match.group(1), match.group(2)
                if first:
                    start = int(first)
                    end = min(int(last), size - 1) if last else size - 1
                else:
                    suffix = int(last)
                    start = max(0, size - suffix)
                    end = size - 1
                if start >= size or start > end:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.send_header("Content-Length", "0")
                    self._common_headers()
                    self.end_headers()
                    return
                status = 206
        elif self.headers.get("If-None-Match") == etag:
            self.send_response(304)
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", cache)
            self.send_header("Content-Length", "0")
            self._common_headers()
            self.end_headers()
            return
        length = max(0, end - start + 1)
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(length))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("ETag", etag)
        self.send_header("Last-Modified", last_modified)
        self.send_header("Cache-Control", cache)
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self._common_headers()
        if content_type.startswith("text/html"):
            self.send_header("Content-Security-Policy", CSP)
        self.end_headers()
        if head or length == 0:
            return
        with open(path, "rb") as fh:
            fh.seek(start)
            remaining = length
            while remaining > 0:
                chunk = fh.read(min(CHUNK, remaining))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)

    def _serve_static(self, path: str, head: bool) -> None:
        rel = "index.html" if path in ("", "/") else path.lstrip("/")
        target = (STATIC_DIR / rel).resolve()
        try:
            target.relative_to(STATIC_DIR)
        except ValueError:
            raise ApiError(404, "Not found.")
        if target.is_dir():
            target = target / "index.html"
        if not target.is_file():
            raise ApiError(404, "Not found.")
        content_type = MIME.get(target.suffix.lower(), "application/octet-stream")
        self._send_file(target, content_type, head=head)

    # -- API ------------------------------------------------------------------

    def api_health(self):
        info = {"app": APP_ID, "name": APP_NAME, "version": VERSION}
        if self.is_local:
            info["pid"] = os.getpid()
        self._send_json(info)

    def api_library(self):
        snapshot = self.library.snapshot()
        snapshot["local"] = self.is_local
        if not self.is_local:
            snapshot.pop("libraryPath", None)
        self._send_json(snapshot)

    def api_phone(self):
        self._send_json(self.app.phone_state())

    def api_patch_phone(self):
        body = self._read_json()
        if not isinstance(body, dict):
            raise ApiError(400, "Expected a JSON object.")
        lib = self.library
        rebind = None
        with lib.lock:
            if "keepAwake" in body:
                lib.phone["keepAwake"] = bool(body["keepAwake"])
            if "enabled" in body and bool(body["enabled"]) != lib.phone["enabled"]:
                lib.phone["enabled"] = bool(body["enabled"])
                rebind = lib.phone["enabled"]
            lib.save()
        if body.get("newCode"):
            lib.new_code()
            self.app.reset_pair_limits()
        forget = body.get("forget")
        if forget == "all":
            lib.forget_devices()
        elif isinstance(forget, str) and forget:
            lib.forget_devices(forget)
        if rebind is not None and not self.app.host_from_cli:
            threading.Thread(target=self.app.rebind, args=(rebind,), daemon=True).start()
        else:
            self.app.update_keep_awake()
        self._send_json({**self.app.phone_state(), "switching": rebind is not None})

    def api_pair(self):
        body = self._read_json()
        code = re.sub(r"\D", "", str(body.get("code") or "")) if isinstance(body, dict) else ""
        if self.is_local:
            self._send_json({"ok": True, "device": "This Mac"})
            return
        ip = str(self.client_address[0])
        self.app.check_pair_allowed(ip)
        if not hmac.compare_digest(code, self.library.phone["code"]):
            self.app.record_pair_failure(ip)
            raise ApiError(403, "That code doesn't match. Check the code on your Mac and try again.")
        name = device_name(self.headers.get("User-Agent", ""))
        token = self.library.add_device(name)
        log(f"Connected a new device: {name}.")
        cookie = f"{DEVICE_COOKIE}={token}; Max-Age={DEVICE_COOKIE_AGE}; Path=/; HttpOnly; SameSite=Lax"
        self._send_json({"ok": True, "device": name}, headers={"Set-Cookie": cookie})

    def api_upload(self):
        length = self._content_length()
        if length <= 0:
            raise ApiError(411, "Send the PDF as the request body.")
        if length > MAX_UPLOAD_BYTES:
            raise ApiError(413, "That file is larger than 4 GB.")
        file_name = urllib.parse.unquote(self.headers.get("X-Filename") or "")
        rec, duplicate = self.library.add_upload(self.rfile, length, file_name)
        if not duplicate:
            log(f"Added “{rec['title']}” ({length / 1048576:.1f} MB).")
        with self.library.lock:
            payload = {"book": self.library.public(rec), "duplicate": duplicate}
        self._send_json(payload, 200 if duplicate else 201)

    def api_book_file(self, id):  # noqa: A002 - route param name
        with self.library.lock:
            self.library.get(id)
        self._send_file(self.library.pdf_path(id), "application/pdf", head=(self.command == "HEAD"),
                        cache="private, no-cache")

    def api_book_cover(self, id):  # noqa: A002
        with self.library.lock:
            rec = self.library.get(id)
            path = self.library.cover_path(rec)
        if not path:
            raise ApiError(404, "This book has no cover yet.")
        ctype = {".jpg": "image/jpeg", ".png": "image/png", ".webp": "image/webp"}[path.suffix]
        self._send_file(path, ctype, head=(self.command == "HEAD"), cache="private, max-age=31536000, immutable")

    def api_put_cover(self, id):  # noqa: A002
        data = self._read_body(MAX_COVER_BYTES)
        rec = self.library.set_cover(id, data)
        with self.library.lock:
            self._send_json({"book": self.library.public(rec)})

    def api_get_book(self, id):  # noqa: A002
        with self.library.lock:
            self._send_json({"book": self.library.public(self.library.get(id)), "stats": self.library.stats()})

    def api_patch_book(self, id):  # noqa: A002
        patch = self._read_json()
        rec = self.library.update(id, patch)
        with self.library.lock:
            self._send_json({"book": self.library.public(rec), "stats": self.library.stats()})

    def api_delete_book(self, id):  # noqa: A002
        with self.library.lock:
            title = self.library.get(id)["title"]
        self.library.delete(id)
        log(f"Removed “{title}”.")
        self._send_json({"ok": True})

    def api_patch_prefs(self):
        prefs = self.library.update_prefs(self._read_json())
        self._send_json({"prefs": prefs})

    def api_reveal(self):
        body = self._read_json()
        target = self.library.root
        select = False
        book_id = body.get("id") if isinstance(body, dict) else None
        if book_id:
            if not isinstance(book_id, str) or not ID_RE.fullmatch(book_id):
                raise ApiError(400, "Unknown book.")
            with self.library.lock:
                self.library.get(book_id)
            target = self.library.pdf_path(book_id)
            select = True
        if sys.platform == "darwin":
            cmd = ["open", "-R", str(target)] if select else ["open", str(target)]
        elif shutil.which("xdg-open"):
            cmd = ["xdg-open", str(target.parent if select else target)]
        else:
            raise ApiError(501, "Opening folders isn't supported on this system.")
        subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self._send_json({"ok": True, "path": str(target)})

    def api_shutdown(self):
        self._send_json({"ok": True}, close=True)
        log("Stop requested from the app.")
        threading.Thread(target=self.app.stop, daemon=True).start()


# ---------------------------------------------------------------------------
# Server lifecycle
# ---------------------------------------------------------------------------


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def handle_error(self, request, client_address):
        if isinstance(sys.exc_info()[1], (ConnectionError, TimeoutError)):
            return  # the browser went away mid-request; nothing to report
        super().handle_error(request, client_address)


class Server6(Server):
    address_family = socket.AF_INET6

    def server_bind(self):
        try:
            self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
        except (AttributeError, OSError):
            pass
        super().server_bind()


def probe_folio(port: int):
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=1.5) as resp:
            info = json.loads(resp.read().decode("utf-8"))
            return info if info.get("app") == APP_ID else None
    except Exception:
        return None


class App:
    def __init__(self, args):
        self.args = args
        self.verbose = args.verbose
        self.host_from_cli = args.host is not None
        self.servers = []  # [IPv4 server, optional IPv6 loopback server]
        self.port = None
        self.bind_host = "127.0.0.1"
        self.library = None
        self.runtime_file = None
        self.caffeinate = None
        self.pair_failures = {}
        self.pair_failures_total = 0
        self._lock = threading.RLock()
        self._threads = []
        self._stopped = threading.Event()

    @property
    def network(self) -> bool:
        return self.bind_host not in ("127.0.0.1", "::1")

    def bind(self, library: Library):
        Handler.library = library
        Handler.app = self
        self.library = library
        if self.host_from_cli:
            host = "127.0.0.1" if self.args.host == "localhost" else self.args.host
        else:
            host = "0.0.0.0" if library.phone["enabled"] else "127.0.0.1"
        self.bind_host = host
        last_error = None
        for port in range(self.args.port, self.args.port + 20):
            # A Folio that is just shutting down still holds the port for a moment, so give the
            # preferred port a couple of seconds before moving on; keeping one address matters
            # because the browser keys saved state and web apps to it.
            attempts = 10 if port == self.args.port else 1
            primary = None
            for attempt in range(attempts):
                try:
                    primary = (Server6 if ":" in host else Server)((host, port), Handler)
                    break
                except OSError as exc:
                    if exc.errno not in (errno.EADDRINUSE, errno.EACCES):
                        raise
                    last_error = exc
                    if probe_folio(port):
                        return ("running", port)
                    if attempt + 1 < attempts:
                        time.sleep(0.25)
            if primary is None:
                continue
            self.servers.append(primary)
            self.port = port
            if socket.has_ipv6:
                try:
                    self.servers.append(Server6(("::1", port), Handler))
                except OSError:
                    pass  # IPv6 loopback unavailable; IPv4 is enough
            return ("bound", port)
        raise OSError(f"No free port found starting at {self.args.port}: {last_error}")

    @property
    def url(self) -> str:
        return f"http://localhost:{self.port}/"

    def network_urls(self):
        return [{**a, "url": f"http://{a['ip']}:{self.port}/"} for a in network_addresses()]

    def _serve_in_thread(self, srv):
        t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.2}, daemon=True)
        t.start()
        self._threads.append(t)

    def serve(self, library: Library):
        self.runtime_file = library.root / "server.json"
        try:
            with open(self.runtime_file, "w", encoding="utf-8") as fh:
                json.dump({"pid": os.getpid(), "port": self.port, "url": self.url, "version": VERSION}, fh)
                fh.write("\n")
        except OSError:
            self.runtime_file = None
        for srv in self.servers:
            self._serve_in_thread(srv)
        self.update_keep_awake()
        try:
            while not self._stopped.wait(0.5):
                pass
        finally:
            self._cleanup()

    def rebind(self, network: bool) -> None:
        """Switch between this-Mac-only and phone access without restarting."""
        time.sleep(0.2)  # let the response that asked for this go out first
        with self._lock:
            new_host = "0.0.0.0" if network else "127.0.0.1"
            if new_host == self.bind_host or not self.servers:
                self.update_keep_awake()
                return
            old = self.servers[0]
            old.shutdown()
            old.server_close()
            replacement = None
            for host in (new_host, self.bind_host):
                for _ in range(12):
                    try:
                        replacement = Server((host, self.port), Handler)
                        break
                    except OSError:
                        time.sleep(0.25)
                if replacement:
                    self.bind_host = host
                    break
            if replacement is None:
                log("Couldn't listen again after changing phone access; please reopen Folio.")
                self.stop()
                return
            self.servers[0] = replacement
            self._serve_in_thread(replacement)
            if self.network:
                log("Phone access is on: " + ", ".join(a["url"] for a in self.network_urls()))
            else:
                log("Phone access is off; Folio only answers this Mac.")
        self.update_keep_awake()

    def update_keep_awake(self) -> None:
        want = (sys.platform == "darwin" and self.network and self.library is not None
                and self.library.phone["keepAwake"] and not self._stopped.is_set())
        running = self.caffeinate is not None and self.caffeinate.poll() is None
        if want and not running and os.path.exists("/usr/bin/caffeinate"):
            # -i: keep the Mac from idle-sleeping while Folio is shared; ends when Folio does.
            self.caffeinate = subprocess.Popen(["/usr/bin/caffeinate", "-i", "-w", str(os.getpid())],
                                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        elif not want and running:
            self.caffeinate.terminate()
            self.caffeinate = None

    def phone_state(self) -> dict:
        lib = self.library
        with lib.lock:
            phone = lib.phone
            code = phone["code"]
            return {
                "enabled": phone["enabled"] or (self.host_from_cli and self.network),
                "listening": self.network,
                "fromCommandLine": self.host_from_cli,
                "keepAwake": phone["keepAwake"],
                "keepAwakeSupported": sys.platform == "darwin",
                "code": f"{code[:4]} {code[4:]}",
                "locked": self.pair_failures_total >= PAIR_TRIES_TOTAL,
                "addresses": self.network_urls() if self.network else [],
                "port": self.port,
                "devices": [{k: d[k] for k in ("id", "name", "createdAt", "lastSeen")} for d in phone["devices"]],
            }

    def check_pair_allowed(self, ip: str) -> None:
        with self._lock:
            if self.pair_failures_total >= PAIR_TRIES_TOTAL:
                raise ApiError(423, "Too many wrong codes. Make a new code on your Mac, then try again.")
            recent = [t for t in self.pair_failures.get(ip, []) if time.time() - t < PAIR_WINDOW]
            self.pair_failures[ip] = recent
            if len(recent) >= PAIR_TRIES_PER_DEVICE:
                raise ApiError(429, "Too many tries. Wait a few minutes, then try again.")

    def record_pair_failure(self, ip: str) -> None:
        with self._lock:
            self.pair_failures.setdefault(ip, []).append(time.time())
            self.pair_failures_total += 1

    def reset_pair_limits(self) -> None:
        with self._lock:
            self.pair_failures = {}
            self.pair_failures_total = 0

    def stop(self):
        if self._stopped.is_set():
            return
        time.sleep(0.15)  # let the last response flush
        with self._lock:
            for srv in self.servers:
                try:
                    srv.shutdown()
                except Exception:
                    pass
        self._stopped.set()

    def _cleanup(self):
        if self.caffeinate is not None and self.caffeinate.poll() is None:
            self.caffeinate.terminate()
        for srv in self.servers:
            try:
                srv.server_close()
            except Exception:
                pass
        if self.runtime_file:
            try:
                info = json.loads(self.runtime_file.read_text(encoding="utf-8"))
                if info.get("pid") == os.getpid():
                    self.runtime_file.unlink()
            except (OSError, ValueError):
                pass


def open_browser(url: str) -> None:
    if sys.platform == "darwin":
        subprocess.Popen(["open", url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    else:
        webbrowser.open(url)


def main(argv=None) -> int:
    global QUIET
    parser = argparse.ArgumentParser(description="Folio, a local PDF bookshelf and reader.")
    parser.add_argument("--port", type=int, default=int(os.environ.get("FOLIO_PORT", DEFAULT_PORT)),
                        help=f"port to listen on (default {DEFAULT_PORT})")
    parser.add_argument("--host", default=os.environ.get("FOLIO_HOST") or None,
                        help="address to listen on. By default Folio answers only this Mac, or your network too "
                             "when 'Read on your phone' is switched on in Settings. Other devices must be "
                             "connected with the pairing code either way.")
    parser.add_argument("--data", type=Path, default=None, help="library folder (default: ~/Library/Application Support/Folio)")
    parser.add_argument("--open", action="store_true", help="open Folio in your browser once it's running")
    parser.add_argument("--quiet", action="store_true", help="only print errors")
    parser.add_argument("--verbose", action="store_true", help="log every request")
    args = parser.parse_args(argv)
    QUIET = args.quiet

    if sys.version_info < (3, 9):
        print("Folio needs Python 3.9 or newer.", file=sys.stderr)
        return 1
    if not (STATIC_DIR / "index.html").is_file():
        print(f"Can't find the app files in {STATIC_DIR}.", file=sys.stderr)
        return 1

    data_dir = (args.data or default_data_dir()).expanduser()
    try:
        library = Library(data_dir)
    except OSError as exc:
        print(f"Can't use the library folder {data_dir}: {exc}", file=sys.stderr)
        return 1

    app = App(args)
    state, port = app.bind(library)
    if state == "running":
        url = f"http://localhost:{port}/"
        print(f"Folio is already running at {url}", flush=True)
        if args.open:
            open_browser(url)
        return 0

    def handle_signal(signum, _frame):
        threading.Thread(target=app.stop, daemon=True).start()

    signal.signal(signal.SIGTERM, handle_signal)
    if hasattr(signal, "SIGHUP"):
        signal.signal(signal.SIGHUP, handle_signal)

    count = len(library.data["books"])
    print(f"\n  Folio {VERSION} is running at {app.url}", flush=True)
    print(f"  Library: {library.root}  ({count} book{'s' if count != 1 else ''})", flush=True)
    if app.network:
        for addr in app.network_urls():
            print(f"  On your phone: {addr['url']}  ({addr['label']})", flush=True)
        code = library.phone["code"]
        print(f"  Phone pairing code: {code[:4]} {code[4:]}", flush=True)
    print("  Press Ctrl+C to stop.\n", flush=True)
    if args.open:
        threading.Timer(0.3, open_browser, args=(app.url,)).start()
    try:
        app.serve(library)
    except KeyboardInterrupt:
        pass
    print("Folio stopped.", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
