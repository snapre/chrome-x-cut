#!/usr/bin/python3
import json
import os
import re
import select
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


TWITTER_MEDIA_HOST = "pbs.twimg.com"
BSKY_PHOTO_PATH = re.compile(
    r"/img/feed_fullsize/plain/did:(?:plc|web):[a-zA-Z0-9._:%-]+/[a-zA-Z0-9]+@jpeg"
)
META_MEDIA_HOST_SUFFIXES = ("cdninstagram.com", "fbcdn.net")
VIDEO_HOSTS = {"video.twimg.com", "video.bsky.app", "video.cdn.bsky.app"}
TARGET_DIR = Path.home() / "Pictures" / "X Photo Saver"
DOWNLOADS_DIR = Path.home() / "Downloads"
LOG_PATH = Path.home() / "Library" / "Logs" / "XPhotoSaver" / "native-host.log"
CURL_PATH = "/usr/bin/curl"
DOWNLOAD_TIMEOUT = 45
VIDEO_TIMEOUT = 600
MAX_VIDEO_BYTES = 4 * 1024**3
MAX_PLAYLIST_BYTES = 2 * 1024**2
HLS_BATCH_SIZE = 4
PROGRESS_INTERVAL = 0.25
RETRY_DELAYS = (1, 2, 4)
# DNS, connection/stream interruptions, partial transfers, timeout and TLS handshake.
RETRY_CURL_CODES = {5, 6, 7, 16, 18, 28, 35, 52, 55, 56, 92, 95, 96}
RETRY_HTTP_STATUS = {"408", "500", "502", "503", "504"}
FFMPEG_PATHS = ("/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg")
MAX_REDIRECTS = 4
CURL_DOWNLOAD_INFO = "\n".join((
    "%{http_code}", "%{content_type}", "%{size_download}", "%{redirect_url}",
    "%header{content-length}", "%header{transfer-encoding}", "%{http_version}",
))
PHOTOS_IMPORT_SCRIPT = """
on run argv
  set imagePath to item 1 of argv
  set targetAlbumId to item 2 of argv
  set imageFile to POSIX file imagePath
  tell application "Photos"
    if targetAlbumId is "" then
      import {imageFile} skip check duplicates yes
    else
      set matchingAlbums to every album whose id is targetAlbumId
      if (count of matchingAlbums) is 0 then
        error "Selected Photos album no longer exists. Refresh the album list."
      end if
      set targetAlbum to item 1 of matchingAlbums
      import {imageFile} into targetAlbum skip check duplicates yes
    end if
  end tell
end run
"""
PHOTOS_ALBUM_LIST_SCRIPT = """
const photos = Application("Photos");
const albums = photos.albums();
JSON.stringify(albums.map(album => ({ id: album.id(), name: album.name() })));
"""


class SaveCancelled(Exception):
    pass


class CancelPort:
    """One serial save per native port, possibly shared by several HLS workers."""

    def __init__(self):
        self.lock = threading.Lock()
        self.cancelled = threading.Event()

    def check(self):
        # Only one worker may consume the cancel frame. EOF also stops staging
        # if the client disappears. Never poll once a file has been published.
        with self.lock:
            if self.cancelled.is_set():
                raise SaveCancelled()
            if select.select([sys.stdin], [], [], 0)[0]:
                message = read_message()
                if message is None or message.get("action") == "cancel":
                    self.cancelled.set()
                    raise SaveCancelled()

    def wait(self, delay):
        end = time.monotonic() + delay
        while True:
            self.check()
            remaining = end - time.monotonic()
            if remaining <= 0:
                return
            self.cancelled.wait(min(PROGRESS_INTERVAL, remaining))


# The host processes one request at a time. Its subprocesses and HLS workers
# have all exited before main() accepts another request on the same port.
cancel_port = None


def run_request(message):
    global cancel_port
    if message.get("allowCancel") is True and message.get("reportProgress") is True:
        cancel_port = CancelPort()
    try:
        return handle_message(message)
    except SaveCancelled:
        return {"ok": False, "cancelled": True}
    finally:
        cancel_port = None


def main():
    log_event("host started")
    while True:
        try:
            message = read_message()
            if message is None:
                log_event("stdin closed")
                break
            if message.get("action") == "cancel":
                # A late request cannot undo a committed file or Photos import.
                continue
            log_event("message received")
            send_message(run_request(message))
        except BrokenPipeError:
            # The extension disconnected while the transfer was in progress.
            break
        except Exception as error:
            log_event(f"error: {error!r}")
            send_message({"ok": False, "error": str(error)})


def read_frame_bytes(size):
    # Do not read ahead into a subsequent cancel frame: select() only sees
    # bytes still in the underlying pipe, not Python's buffered reader.
    data = bytearray()
    while len(data) < size:
        chunk = sys.stdin.buffer.read1(size - len(data))
        if not chunk:
            if data:
                raise EOFError("Incomplete native message.")
            break
        data.extend(chunk)
    return data


def read_message():
    raw_length = read_frame_bytes(4)
    if not raw_length:
        return None

    message_length = struct.unpack("<I", raw_length)[0]
    if message_length <= 0 or message_length > 1024 * 1024:
        raise ValueError("Invalid native message length.")

    raw_message = read_frame_bytes(message_length)
    return json.loads(raw_message.decode("utf-8"))


def send_message(payload):
    encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(encoded)))
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()
    if payload.get("type") != "progress":
        log_event(f"message sent: ok={payload.get('ok')}")


class SaveProgress:
    """Serialize progress frames across the HLS workers of one native request."""

    def __init__(self):
        self.previous = {}
        self.sent_at = 0
        self.lock = threading.Lock()
        self.segments = {}
        self.waiting = {}

    def report(self, stage, **fields):
        with self.lock:
            if fields.get("unit") == "segments":
                self.segments = fields
            if stage == "downloading" and self.waiting:
                self._retry_status()
            else:
                self._publish(stage, **fields)

    def retry(self, attempt=0, delay=0):
        with self.lock:
            # A second segment can still be waiting when a first one resumes.
            if attempt:
                self.waiting[threading.get_ident()] = (attempt, delay)
            else:
                self.waiting.pop(threading.get_ident(), None)
            self._retry_status()

    def _retry_status(self):
        if self.waiting:
            attempt, delay = max(self.waiting.values())
            self._publish("retrying", attempt=attempt, delay=delay, **self.segments)
        else:
            self._publish("downloading", **self.segments)

    def _publish(self, stage, **fields):
        message = {"type": "progress", "stage": stage, **fields}
        if cancel_port is not None:
            message["cancellable"] = stage != "importing"
        if message == self.previous:
            return
        now = time.monotonic()
        # Always send changes of stage, discovery of a total, and completion.
        if (stage == self.previous.get("stage") and fields.get("unit") == self.previous.get("unit")
                and fields.get("attempt") == self.previous.get("attempt")
                and fields.get("total") == self.previous.get("total")
                and fields.get("totalBytes") == self.previous.get("totalBytes")
                and ("estimatedTotalBytes" in fields) == ("estimatedTotalBytes" in self.previous)
                and fields.get("completed") != fields.get("total")
                and now - self.sent_at < PROGRESS_INTERVAL):
            return
        send_message(message)
        self.previous = message
        self.sent_at = now

    def downloaded(self, completed, total=None):
        fields = {"unit": "bytes", "completed": completed}
        if total and total >= completed:
            fields["total"] = total
        self.report("downloading", **fields)


def log_event(message):
    try:
      LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
      with LOG_PATH.open("a", encoding="utf-8") as log_file:
          log_file.write(f"{message}\n")
    except OSError:
      pass


def handle_message(message):
    if message.get("action") == "listAlbums":
        return {"ok": True, "albums": list_photos_albums()}

    download_only = message.get("action") == "downloadVideo"
    video = download_only or message.get("kind") == "video"
    url = validate_video_url(message.get("url", "")) if video else validate_url(message.get("url", ""))
    filename = sanitize_filename(message.get("filename") or ("social-video.mp4" if video else "social-photo.jpg"))
    # Older clients treat the very first response as the final save result.
    progress = SaveProgress() if message.get("reportProgress") is True else None
    if progress:
        progress.report("downloading")
    if video:
        filename = Path(filename).stem[:176] + ".mp4"
    if download_only:
        directory = video_download_directory(message.get("subdirectory", ""))
        saved_path = download_video(url, directory / filename, message.get("audioUrl"), progress)
        return {"ok": True, "downloaded": True, "imported": False, "savedPath": str(saved_path),
                "sizeBytes": saved_path.stat().st_size}

    album_id = normalize_album_id(message.get("albumId"))
    album_name = normalize_album_name(message.get("albumName"))
    keep_file = bool(message.get("keepFile", False))

    def save(directory):
        if video:
            path = download_video(url, directory / filename, message.get("audioUrl"), progress)
        else:
            path = download_image(url, directory / filename, progress)
        size = path.stat().st_size
        if progress:
            progress.report("importing", sizeBytes=size)
        return path, size

    if keep_file:
        TARGET_DIR.mkdir(parents=True, exist_ok=True)
        saved_path, size = save(TARGET_DIR)
        import_result = import_into_photos(saved_path, album_id)
        saved_path_result = str(saved_path)
    else:
        with tempfile.TemporaryDirectory(prefix="x-photo-saver-") as tmp_dir:
            saved_path, size = save(Path(tmp_dir))
            import_result = import_into_photos(saved_path, album_id)
            saved_path_result = ""

    return {
        "ok": import_result["ok"],
        "imported": import_result["ok"],
        "albumId": album_id,
        "albumName": album_name,
        "savedPath": saved_path_result,
        "sizeBytes": size,
        "error": import_result.get("error", "")
    }


def validate_url(url):
    parsed = urllib.parse.urlparse(url)
    hostname = (parsed.hostname or "").lower()
    if parsed.scheme != "https":
        raise ValueError("Only HTTPS image URLs are allowed.")
    if parsed.netloc.lower() not in (hostname, f"{hostname}:443"):
        raise ValueError("Image URLs must use the default HTTPS port and no credentials.")
    if hostname == "cdn.bsky.app":
        if not BSKY_PHOTO_PATH.fullmatch(parsed.path) or parsed.params:
            raise ValueError("Only full-size Bluesky post photos are allowed.")
        return url
    if hostname == TWITTER_MEDIA_HOST and not parsed.path.startswith("/media/"):
        raise ValueError("Only X photo media URLs are allowed.")
    if hostname != TWITTER_MEDIA_HOST and not is_meta_media_host(hostname):
        raise ValueError("Only X, Threads, Instagram, and Bluesky image CDN URLs are allowed.")
    return url


def is_meta_media_host(hostname):
    return any(
        hostname == suffix or hostname.endswith(f".{suffix}")
        for suffix in META_MEDIA_HOST_SUFFIXES
    )


def validate_video_url(url):
    if not isinstance(url, str) or re.search(r"[\x00-\x20\x7f\\]", url):
        raise ValueError("Invalid video URL.")
    parsed = urllib.parse.urlsplit(url)
    host = parsed.hostname or ""
    if (parsed.scheme != "https" or parsed.netloc.lower() not in (host, f"{host}:443")
            or not re.fullmatch(r"[a-z0-9.-]+", host) or parsed.fragment
            or not (host in VIDEO_HOSTS or is_meta_media_host(host))):
        raise ValueError("Only HTTPS video CDN URLs are allowed.")
    return url


def video_download_directory(folder):
    # The extension's download preference is a single, sanitized component.
    if not isinstance(folder, str) or not re.fullmatch(r"[a-zA-Z0-9._ -]{0,120}", folder) or folder.startswith("."):
        raise ValueError("Invalid download folder.")
    directory = DOWNLOADS_DIR / folder
    if directory.is_symlink() or DOWNLOADS_DIR.is_symlink():
        raise ValueError("Download folder must not be a symbolic link.")
    directory.mkdir(parents=True, exist_ok=True)
    return directory


def sanitize_filename(filename):
    base = os.path.basename(filename)
    base = re.sub(r"[^a-zA-Z0-9._-]", "-", base).strip(".-")
    if not base:
        base = "social-photo.jpg"
    return base[:180]


def normalize_album_name(value):
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ValueError("Photos album name must be a string.")

    album_name = value.strip()
    if len(album_name) > 100:
        raise ValueError("Photos album name must be 100 characters or fewer.")
    if any(ord(character) < 32 or ord(character) == 127 for character in album_name):
        raise ValueError("Photos album name cannot contain control characters.")
    return album_name


def normalize_album_id(value):
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ValueError("Photos album ID must be a string.")

    album_id = value.strip()
    if len(album_id) > 512:
        raise ValueError("Photos album ID must be 512 characters or fewer.")
    if any(ord(character) < 32 or ord(character) == 127 for character in album_id):
        raise ValueError("Photos album ID cannot contain control characters.")
    return album_id


def list_photos_albums():
    completed = subprocess.run(
        ["osascript", "-l", "JavaScript", "-e", PHOTOS_ALBUM_LIST_SCRIPT],
        capture_output=True,
        text=True,
        timeout=30,
    )
    if completed.returncode != 0:
        raise RuntimeError(completed.stderr.strip() or completed.stdout.strip() or "Photos album listing failed.")

    try:
        raw_albums = json.loads(completed.stdout or "[]")
    except json.JSONDecodeError as error:
        raise RuntimeError("Photos returned an invalid album list.") from error
    if not isinstance(raw_albums, list):
        raise RuntimeError("Photos returned an invalid album list.")

    albums = []
    for item in raw_albums[:5000]:
        if not isinstance(item, dict):
            continue
        album_id = item.get("id")
        album_name = item.get("name")
        if not isinstance(album_id, str) or not isinstance(album_name, str):
            continue
        album_id = album_id.strip()
        album_name = album_name.strip()
        if not album_id or not album_name or len(album_id) > 512 or len(album_name) > 512:
            continue
        if any(ord(character) < 32 or ord(character) == 127 for character in album_id + album_name):
            continue
        albums.append({"id": album_id, "name": album_name})

    albums.sort(key=lambda album: album["name"].casefold())
    return albums


def download_image(url, target_path, progress=None):
    url = validate_url(url)
    deadline = time.monotonic() + DOWNLOAD_TIMEOUT
    with tempfile.TemporaryDirectory(prefix=".x-photo-download-", dir=target_path.parent) as directory:
        partial_path = Path(directory) / "image.partial"
        for _ in range(MAX_REDIRECTS + 1):
            redirect = download_with_retries(url, partial_path, deadline, progress=progress,
                                             on_bytes=progress.downloaded if progress else None)
            if not redirect:
                if cancel_port:
                    cancel_port.check()
                partial_path.replace(target_path)
                return target_path
            url = validate_url(redirect)
        raise RuntimeError("Image download failed: too many redirects.")


def transfer_size(headers):
    # Ignore earlier HTTP responses such as a proxy's CONNECT handshake.
    headers.seek(0)
    block = re.split(rb"\r?\n\r?\n", headers.read(128 * 1024).strip())[-1]
    if not re.match(rb"HTTP/[\d.]+ 200\b", block):
        return None
    match = re.search(rb"^content-length:[ \t]*(\d{1,15})[ \t]*\r?$", block, re.I | re.M)
    return int(match[1]) if match else None


def run_transfer_process(command, timeout, sample=None, text=True):
    # Keep checking the control port even if a server has stopped sending data
    # or FFmpeg has not produced output. Reap each child before staging cleanup.
    if not sample and not cancel_port:
        return subprocess.run(command, capture_output=True, text=text, timeout=timeout)
    if cancel_port:
        cancel_port.check()
    end = time.monotonic() + timeout
    with subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, text=text) as process:
        try:
            while True:
                try:
                    stdout, stderr = process.communicate(timeout=min(PROGRESS_INTERVAL, end - time.monotonic()))
                except subprocess.TimeoutExpired:
                    if cancel_port:
                        cancel_port.check()
                    if time.monotonic() >= end:
                        raise
                    if sample:
                        sample()
                else:
                    if cancel_port:
                        cancel_port.check()
                    return subprocess.CompletedProcess(command, process.returncode, stdout, stderr)
        finally:
            if process.poll() is None:
                process.kill()


def run_curl(command, partial_path, timeout, on_bytes):
    if not on_bytes:
        return run_transfer_process(command, timeout)

    # Sample the same GET curl is writing. No HEAD request or extra body copy.
    # Headers stay in the private staging directory and never reach Chrome.
    with tempfile.NamedTemporaryFile(dir=partial_path.parent) as headers:
        command[2:2] = ["--dump-header", headers.name]
        partial_path.unlink(missing_ok=True)  # Drop any previous redirect body.
        total = None

        def sample():
            nonlocal total
            if partial_path.is_file():
                total = total or transfer_size(headers)
                on_bytes(partial_path.stat().st_size, total)

        return run_transfer_process(command, timeout, sample)


class TransientDownloadError(RuntimeError):
    pass


def download_with_retries(url, path, deadline, kind="image", byte_range=None, on_bytes=None, progress=None):
    # Only repeat the single failed GET, never the enclosing playlist, merge or import.
    for attempt in range(len(RETRY_DELAYS) + 1):
        try:
            return download_curl_response(url, path, deadline, kind, byte_range, on_bytes)
        except TransientDownloadError:
            if attempt == len(RETRY_DELAYS):
                raise
            delay = RETRY_DELAYS[attempt]
            if time.monotonic() + delay >= deadline:
                raise
            path.unlink(missing_ok=True)
            if progress:
                progress.retry(attempt + 1, delay)
            if cancel_port:
                cancel_port.wait(delay)
            else:
                time.sleep(delay)
            if progress:
                progress.retry()


def download_curl_response(url, partial_path, deadline, kind="image", byte_range=None, on_bytes=None):
    label = "Image" if kind == "image" else "Video"
    accept = "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8" if kind == "image" else "*/*"
    options = []
    info = CURL_DOWNLOAD_INFO
    if kind != "image":
        limit = {"playlist": MAX_PLAYLIST_BYTES, "segment": 256 * 1024**2}.get(kind, MAX_VIDEO_BYTES)
        options.extend(("--max-filesize", str(limit)))
    if byte_range:
        options.extend(("--range", f"{byte_range[0]}-{byte_range[1]}"))
        info += "\n%header{content-range}"
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise RuntimeError(f"{label} download timed out.")
    try:
        completed = run_curl(
            [
                CURL_PATH, "--disable", "--silent", "--show-error", "--globoff", "--fail",
                "--proto", "=https", "--connect-timeout", "10",
                "--max-time", f"{remaining:.3f}", "--output", str(partial_path),
                *options, "--write-out", info, "--user-agent", "Mozilla/5.0 XPhotoSaver/0.1",
                "--header", "Accept: " + accept,
                "--header", "Accept-Encoding: identity", "--url", url,
            ],
            partial_path, remaining + 1, on_bytes,
        )
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"{label} download timed out.") from None

    fields = completed.stdout.split("\n")
    status = fields[0]
    if re.fullmatch(r"[45]\d\d", status) and completed.returncode in (0, 22):
        error = TransientDownloadError if status in RETRY_HTTP_STATUS else RuntimeError
        raise error(f"{label} download failed (HTTP {status}).")
    if completed.returncode in RETRY_CURL_CODES:
        # Some TLS backends report certificate errors under a general handshake
        # code. Never forward curl's potentially sensitive stderr to the client.
        if re.search(r"certificat|\bcert\b|unknown ca|self[- ]signed", completed.stderr or "", re.I):
            raise RuntimeError(f"{label} download failed: TLS certificate error.")
        if completed.returncode == 18:
            raise TransientDownloadError(f"{label} download incomplete: connection closed early.")
        if completed.returncode == 28:
            raise TransientDownloadError(f"{label} download timed out.")
        raise TransientDownloadError(f"{label} download failed (curl exit {completed.returncode}).")

    content_range = fields.pop() if byte_range and fields else ""
    if len(fields) != 7:
        raise RuntimeError(f"{label} download failed (curl exit {completed.returncode}).")
    status, content_type, downloaded, redirect, content_length, transfer_encoding, protocol = fields
    if completed.returncode != 0:
        if completed.returncode == 22 and status.isdigit():
            raise RuntimeError(f"{label} download failed (HTTP {status}).")
        raise RuntimeError(f"{label} download failed (curl exit {completed.returncode}).")
    if status in ("301", "302", "303", "307", "308") and redirect:
        return redirect
    if status != ("206" if byte_range else "200"):
        raise RuntimeError(f"{label} download failed (HTTP {status}).")
    mime = content_type.lower().split(";")[0].strip()
    if kind == "image" and not mime.startswith("image/"):
        raise RuntimeError("URL did not return an image.")
    if kind != "image" and not mime.startswith(("video/", "audio/")) and mime not in (
        "application/octet-stream", "binary/octet-stream", "application/mp4",
        "application/vnd.apple.mpegurl", "application/x-mpegurl", "text/plain"
    ):
        raise RuntimeError("URL did not return video data.")

    written = partial_path.stat().st_size if partial_path.is_file() else 0
    if not written or not downloaded.isdecimal() or written != int(downloaded):
        raise RuntimeError(f"{label} download incomplete: the file does not match the transfer size.")
    if byte_range:
        start, end = byte_range
        if written != end - start + 1 or not re.fullmatch(rf"bytes {start}-{end}/[0-9]+", content_range):
            raise RuntimeError("Incomplete HLS byte range.")
    if content_length:
        if not content_length.isdecimal() or written != int(content_length):
            raise RuntimeError(f"{label} download incomplete: the file does not match Content-Length.")
    elif protocol not in ("2", "3") and transfer_encoding.lower().split(",")[-1].strip() != "chunked":
        # An EOF-delimited response cannot prove that it did not end early.
        raise RuntimeError(f"{label} download incomplete: the response length could not be verified.")
    if on_bytes:
        on_bytes(written, written)


def fetch_video_file(url, path, deadline, kind="video", byte_range=None, on_bytes=None, progress=None):
    # curl follows no redirects on its own. Validate every hop, including HLS
    # playlists and segments, and resolve playlist references at the final URL.
    for _ in range(MAX_REDIRECTS + 1):
        redirect = download_with_retries(validate_video_url(url), path, deadline, kind, byte_range, on_bytes, progress)
        if not redirect:
            return url
        url = redirect
    raise RuntimeError("Video download failed: too many redirects.")


def hls_attributes(line):
    pairs = re.findall(r'([A-Z0-9-]+)=("[^"]*"|[^,]+)', line.partition(":")[2])
    return {name: value.strip('"') for name, value in pairs}


def read_playlist(url, path, deadline, progress=None):
    base = fetch_video_file(url, path, deadline, "playlist", progress=progress)
    if path.stat().st_size > MAX_PLAYLIST_BYTES:
        raise ValueError("Video playlist is too large.")
    lines = [line.strip() for line in path.read_text(encoding="utf-8-sig").splitlines() if line.strip()]
    if not lines or lines[0] != "#EXTM3U":
        raise ValueError("Invalid HLS playlist.")
    for line in lines:
        if line.startswith(("#EXT-X-KEY:", "#EXT-X-SESSION-KEY:")) and hls_attributes(line).get("METHOD") != "NONE":
            raise ValueError("Encrypted video streams are not supported.")
    return base, lines


def hls_tracks(url, path, deadline, progress=None):
    base, lines = read_playlist(url, path, deadline, progress)
    variants = []
    audio = []
    for index, line in enumerate(lines):
        if line.startswith("#EXT-X-MEDIA:"):
            attributes = hls_attributes(line)
            if attributes.get("TYPE") == "AUDIO":
                audio.append(attributes)
        elif line.startswith("#EXT-X-STREAM-INF:"):
            attributes = hls_attributes(line)
            resolution = attributes.get("RESOLUTION", "0x0").split("x")
            pixels = int(resolution[0]) * int(resolution[1]) if len(resolution) == 2 else 0
            bitrate = int(attributes.get("BANDWIDTH", "0"))
            if index + 1 >= len(lines) or lines[index + 1].startswith("#"):
                raise ValueError("Missing video rendition URL.")
            variants.append((pixels, bitrate, lines[index + 1], attributes))
    if not variants:
        return [(base, lines)], 0

    _, bitrate, video_uri, attributes = max(variants, key=lambda variant: variant[:2])
    group = attributes.get("AUDIO")
    average = attributes.get("AVERAGE-BANDWIDTH", "")
    if re.fullmatch(r"[1-9][0-9]{0,9}", average):
        bitrate = int(average)
    tracks = [read_playlist(urllib.parse.urljoin(base, video_uri), path, deadline, progress)]
    if group:
        choices = [item for item in audio if item.get("GROUP-ID") == group]
        if not choices:
            raise ValueError("Missing HLS audio group.")
        selected = max(choices, key=lambda item: (item.get("DEFAULT") == "YES", item.get("AUTOSELECT") == "YES"))
        if selected.get("URI"):
            tracks.append(read_playlist(urllib.parse.urljoin(base, selected["URI"]), path, deadline, progress))
    return tracks, bitrate


def hls_segments(base, lines):
    if "#EXT-X-ENDLIST" not in lines:
        raise ValueError("Live or unfinished video streams are not supported.")
    if "#EXT-X-GAP" in lines or "#EXT-X-I-FRAMES-ONLY" in lines:
        raise ValueError("Incomplete HLS video.")
    parts = []
    byte_range = None
    initialized = False
    for line in lines:
        if line.startswith("#EXT-X-BYTERANGE:"):
            byte_range = line.partition(":")[2]
            continue
        if line.startswith("#EXT-X-MAP:"):
            if parts:
                raise ValueError("Changing HLS initialization segments are not supported.")
            attrs = hls_attributes(line)
            line, byte_range = attrs.get("URI", ""), attrs.get("BYTERANGE")
            if not line:
                raise ValueError("Missing HLS initialization segment.")
            initialized = True
        elif line.startswith("#"):
            continue

        url = validate_video_url(urllib.parse.urljoin(base, line))
        interval = None
        if byte_range is not None:
            match = re.fullmatch(r"([1-9][0-9]{0,10})(?:@([0-9]{1,12}))?", byte_range)
            if not match:
                raise ValueError("Invalid HLS byte range.")
            if match[2] is not None:
                start = int(match[2])
            elif parts and parts[-1][0] == url and parts[-1][1]:
                start = parts[-1][1][1] + 1
            else:
                raise ValueError("Invalid HLS byte offset.")
            interval = (start, start + int(match[1]) - 1)
        parts.append((url, interval))
        byte_range = None
    if len(parts) <= int(initialized) or byte_range is not None:
        raise ValueError("Missing HLS video segment.")
    return parts


class HlsTrackSize:
    """Count declared ranges exactly and sample media bytes per second per track."""

    def __init__(self, parts, lines):
        self.parts = iter(parts)
        self.unknown = sum(interval is None for _, interval in parts)
        self.known = sum(interval[1] - interval[0] + 1 for _, interval in parts if interval)
        # The initialization segment has bytes but no playback duration. Ignore
        # absent or malformed timing metadata rather than guessing from its size.
        times = [0] if any(line.startswith("#EXT-X-MAP:") for line in lines) else []
        for line in lines:
            if line.startswith("#EXTINF:"):
                value = line.partition(":")[2].partition(",")[0].strip()
                if not re.fullmatch(r"[0-9]{1,8}(?:\.[0-9]{1,12})?", value) or float(value) <= 0:
                    times = []
                    break
                times.append(float(value))
        self.duration = sum(times) if len(times) == len(parts) else 0
        self.times = iter(times)
        self.remaining = sum(t for t, (_, interval) in zip(times, parts) if interval is None)
        self.sample_bytes = self.elapsed = 0

    def add(self, size):
        seconds = next(self.times) if self.duration else 0
        if next(self.parts)[1] is None:
            self.unknown -= 1
            self.known += size
            self.remaining -= seconds
        if seconds:
            self.sample_bytes += size
            self.elapsed += seconds

    def projected(self):
        if not self.unknown:
            return self.known
        if not self.elapsed:
            return 0
        return self.known + round(self.sample_bytes * self.remaining / self.elapsed)


def hls_size_fields(sizes, bitrate):
    known = sum(track.known for track in sizes)
    if not any(track.unknown for track in sizes):
        return {"totalBytes": known}
    # Variant bandwidth includes the selected audio. Use that aggregate only
    # until every track can be projected from its own samples or ranges.
    projected = [track.projected() for track in sizes]
    if all(projected):
        estimate = sum(projected)
    elif 0 < bitrate <= 10**10:
        estimate = round(sizes[0].duration * bitrate / 8)
    else:
        return {}
    if known < estimate <= MAX_VIDEO_BYTES * len(sizes):
        return {"estimatedTotalBytes": estimate}
    return {}


def download_track(parts, path, deadline, on_segment=None, progress=None):
    # Concatenate the verified VOD segments in playlist order. Neither the
    # remote playlist nor any URL it contains will ever be parsed by ffmpeg.
    def fetch(item):
        index, (url, interval) = item
        segment = path.with_suffix(f".{index}.segment")
        fetch_video_file(url, segment, deadline, "segment", interval, progress=progress)
        return segment

    # Bound both the concurrent requests and staged files, even for long clips.
    with path.open("wb") as output, ThreadPoolExecutor(max_workers=HLS_BATCH_SIZE) as pool:
        for offset in range(0, len(parts), HLS_BATCH_SIZE):
            batch = parts[offset:offset + HLS_BATCH_SIZE]
            for segment in pool.map(fetch, enumerate(batch)):
                segment_size = segment.stat().st_size
                if output.tell() + segment_size > MAX_VIDEO_BYTES:
                    raise ValueError("Video track is too large.")
                with segment.open("rb") as data:
                    shutil.copyfileobj(data, output)
                segment.unlink()
                if on_segment:
                    on_segment(segment_size)


def remux_video(tracks, output, deadline, ffmpeg):
    command = [ffmpeg, "-nostdin", "-loglevel", "error", "-xerror"]
    for path in tracks:
        with path.open("rb") as stream:
            header = stream.read(12)
        # Force a media demuxer to prevent local bytes masquerading as a
        # playlist, concat script, or another format with external references.
        container = "mpegts" if header.startswith(b"\x47") else "mov"
        if header.startswith((b"\xff\xf1", b"\xff\xf9", b"ID3")):
            container = "aac"
        command.extend(["-protocol_whitelist", "file", "-f", container])
        if container == "mov":
            command.extend(["-enable_drefs", "0"])
        command.extend(["-i", str(path)])
    command.extend(["-map", "0:v:0", "-map", "1:a:0" if len(tracks) == 2 else "0:a:0?",
                    "-c", "copy", "-movflags", "+faststart", "-f", "mp4", str(output)])
    try:
        result = run_transfer_process(command, max(1, deadline - time.monotonic()), text=False)
    except subprocess.TimeoutExpired:
        raise RuntimeError("Video remux timed out.") from None
    if result.returncode:
        raise RuntimeError("FFmpeg failed to merge the video. The stream may be incomplete.")


def check_video(path):
    # A complete transfer can still be an error page, a video fragment, or an
    # audio-only track. Require an intact MP4 containing video and media data.
    length = path.stat().st_size
    has_media = has_video = False
    with path.open("rb") as stream:
        while stream.tell() < length:
            start = stream.tell()
            header = stream.read(8)
            if len(header) != 8:
                raise ValueError("Incomplete MP4 header.")
            size, kind = struct.unpack(">I4s", header)
            if size == 1:
                size = int.from_bytes(stream.read(8), "big")
            elif size == 0:
                size = length - start
            end = start + size
            if end > length or end < stream.tell() or (start == 0 and kind != b"ftyp"):
                raise ValueError("Invalid or incomplete MP4 file.")
            if kind == b"moov":
                metadata = stream.read(min(end - stream.tell(), 16 * 1024**2))
                has_video = bool(re.search(rb"hdlr.{8}vide", metadata, re.DOTALL))
                if b"encv" in metadata or b"enca" in metadata:
                    raise ValueError("Encrypted videos are not supported.")
            if kind == b"mdat" and end > stream.tell():
                has_media = True
            stream.seek(end)
    if not (has_video and has_media):
        raise ValueError("MP4 video track is missing or incomplete.")


def download_video(url, target, audio_url=None, progress=None):
    deadline = time.monotonic() + VIDEO_TIMEOUT
    hls = urllib.parse.urlsplit(validate_video_url(url)).path.lower().endswith(".m3u8")
    if audio_url:
        validate_video_url(audio_url)
        if hls:
            raise ValueError("HLS audio must be selected from the playlist.")
    if hls or audio_url:
        ffmpeg = next((candidate for candidate in FFMPEG_PATHS if os.access(candidate, os.X_OK)), None)
        if not ffmpeg:
            raise RuntimeError("FFmpeg is required to merge this video. Please install FFmpeg and retry.")

    with tempfile.TemporaryDirectory(prefix=".x-video-download-", dir=target.parent) as directory:
        root = Path(directory)
        output = root / "result.mp4"
        if hls:
            playlists, bitrate = hls_tracks(url, root / "playlist", deadline, progress)
            parts = [hls_segments(*track) for track in playlists]
            total = sum(map(len, parts))
            completed = downloaded = 0

            def segment_saved(size):
                nonlocal completed, downloaded
                if size:
                    sizes[index].add(size)
                    completed += 1
                    downloaded += size
                progress.report("downloading", unit="segments", completed=completed, total=total,
                                downloadedBytes=downloaded, **hls_size_fields(sizes, bitrate))

            if progress:
                sizes = [HlsTrackSize(segments, lines) for segments, (_, lines) in zip(parts, playlists)]
                segment_saved(0)
            tracks = []
            for index, segments in enumerate(parts):
                path = root / f"track-{index}"
                download_track(segments, path, deadline, segment_saved if progress else None, progress)
                tracks.append(path)
        elif audio_url:
            tracks = [root / "video", root / "audio"]
            # Combined length is unknown until the second request starts.
            offset = 0

            def track_bytes(count, size):
                progress.downloaded(offset + count, offset + size if offset and size else None)

            for source, path in zip((url, audio_url), tracks):
                fetch_video_file(source, path, deadline, on_bytes=track_bytes if progress else None, progress=progress)
                offset += path.stat().st_size
        else:
            fetch_video_file(url, output, deadline, on_bytes=progress.downloaded if progress else None,
                             progress=progress)
        if hls or audio_url:
            if progress:
                progress.report("merging", downloadedBytes=sum(track.stat().st_size for track in tracks))
            remux_video(tracks, output, deadline, ffmpeg)
        check_video(output)
        if cancel_port:
            cancel_port.check()
        # Stage beside the final file and publish atomically without ever
        # overwriting an existing download, including a symlink.
        for index in range(10000):
            destination = target if index == 0 else target.with_name(f"{target.stem} ({index}).mp4")
            try:
                os.link(output, destination)
                return destination
            except FileExistsError:
                continue
        raise RuntimeError("No available video filename.")


def import_into_photos(path, album_id=""):
    completed = subprocess.run(
        ["osascript", "-e", PHOTOS_IMPORT_SCRIPT, str(path), album_id],
        capture_output=True,
        text=True,
        timeout=90,
    )

    if completed.returncode != 0:
        return {"ok": False, "error": completed.stderr.strip() or completed.stdout.strip()}

    return {"ok": True}


if __name__ == "__main__":
    main()
