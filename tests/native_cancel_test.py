import importlib.util
import json
import os
import struct
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock


MODULE_PATH = Path(__file__).resolve().parents[1] / "native-host" / "x_photo_saver_host.py"
SPEC = importlib.util.spec_from_file_location("x_photo_saver_host", MODULE_PATH)
HOST = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(HOST)
PHOTO = "https://pbs.twimg.com/media/test.jpg"
HLS = "https://video.twimg.com/video/playlist.m3u8"


def frame(payload):
    body = json.dumps(payload).encode()
    return struct.pack("<I", len(body)) + body


class NativeCancellationTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        read_fd, write_fd = os.pipe()
        self.reader = os.fdopen(read_fd)
        self.writer = os.fdopen(write_fd, "wb", buffering=0)
        self.addCleanup(self.reader.close)
        self.addCleanup(self.writer.close)
        self.photos = mock.Mock(return_value={"ok": True})

    def cancel(self):
        self.writer.write(frame({"action": "cancel"}))

    def run_save(self, payload, cancel_on=None, immediate=False):
        messages = []

        def receive(message):
            messages.append(message)
            if message.get("type") != "progress":
                self.writer.close()
            elif message.get("stage") == cancel_on:
                self.cancel()

        request = frame({"reportProgress": True, "allowCancel": True, "keepFile": True, **payload})
        self.writer.write(request + (frame({"action": "cancel"}) if immediate else b""))
        with mock.patch.multiple(HOST, sys=SimpleNamespace(stdin=self.reader), send_message=receive,
                                 log_event=mock.Mock(), TARGET_DIR=self.root, DOWNLOADS_DIR=self.root,
                                 FFMPEG_PATHS=[sys.executable], import_into_photos=self.photos):
            HOST.main()
        self.assertTrue(messages[0]["cancellable"])
        self.assertEqual(sum(m.get("type") != "progress" for m in messages), 1)
        self.assertIsNone(HOST.cancel_port)
        return messages

    def assert_cancelled(self, messages):
        self.assertEqual(messages[-1], {"ok": False, "cancelled": True})
        self.photos.assert_not_called()
        self.assertEqual(list(self.root.iterdir()), [])

    def test_already_buffered_cancel_is_read_before_launching_curl(self):
        with mock.patch.object(HOST.subprocess, "Popen") as popen:
            self.assert_cancelled(self.run_save({"url": PHOTO}, immediate=True))
        popen.assert_not_called()

    def test_abort_during_retry_never_restarts_download(self):
        with mock.patch.object(HOST, "run_curl", return_value=subprocess.CompletedProcess([], 35, "", "")) as curl:
            messages = self.run_save({"url": PHOTO}, cancel_on="retrying")
        self.assert_cancelled(messages)
        curl.assert_called_once()

    def interrupt_children(self, payload, count=1):
        # Exercise real process cleanup and port framing without any network
        # connections. Wait for every requested child before issuing cancel.
        popen = subprocess.Popen
        children = []
        barrier = threading.Barrier(count, action=self.cancel, timeout=3)

        def launch(command, **options):
            path = command[command.index("--output") + 1] if "--output" in command else command[-1]
            Path(path).write_bytes(b"partial")
            process = popen([sys.executable, "-c", "import time; time.sleep(4)"], **options)
            children.append(process)
            barrier.wait()
            return process

        with mock.patch.object(HOST.subprocess, "Popen", side_effect=launch):
            self.assert_cancelled(self.run_save(payload))
        self.assertEqual(len(children), count)
        self.assertTrue(all(child.returncode < 0 for child in children))

    def test_abort_stalled_image_download_removes_staging(self):
        self.interrupt_children({"url": PHOTO})

    def test_abort_all_parallel_hls_downloads(self):
        playlist = ["#EXTM3U", "a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "#EXT-X-ENDLIST"]
        with mock.patch.object(HOST, "read_playlist", return_value=(HLS, playlist)):
            self.interrupt_children({"url": HLS, "action": "downloadVideo"}, count=4)

    def test_abort_ffmpeg_before_publishing(self):
        def fetch(url, path, *_args, **_kwargs):
            path.write_bytes(b"track")

        with mock.patch.object(HOST, "fetch_video_file", side_effect=fetch):
            self.interrupt_children({"action": "downloadVideo", "url": HLS.replace("playlist.m3u8", "video.mp4"),
                                     "audioUrl": HLS.replace("playlist.m3u8", "audio.mp4")})

    def test_publication_rechecks_cancel_and_preserves_existing_copy(self):
        existing = self.root / "original.jpg"
        existing.write_bytes(b"old")

        def finish(url, path, *_args, **_kwargs):
            path.write_bytes(b"new")
            self.cancel()

        with mock.patch.object(HOST, "download_with_retries", side_effect=finish):
            messages = self.run_save({"url": PHOTO, "filename": existing.name})
        self.assertEqual(existing.read_bytes(), b"old")
        self.assertEqual(list(self.root.iterdir()), [existing])
        self.assertTrue(messages[-1]["cancelled"])
        self.photos.assert_not_called()

    def test_cancel_after_commit_does_not_override_import_result(self):
        def finish(url, path, *_args, **_kwargs):
            path.write_bytes(b"image")

        with mock.patch.object(HOST, "download_with_retries", side_effect=finish):
            messages = self.run_save({"url": PHOTO}, cancel_on="importing")
        self.assertFalse(messages[-2]["cancellable"])
        self.assertTrue(messages[-1]["imported"])
        self.photos.assert_called_once()
