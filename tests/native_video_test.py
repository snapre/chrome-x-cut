import importlib.util
import json
import os
import shutil
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock


MODULE_PATH = Path(__file__).resolve().parents[1] / "native-host" / "x_photo_saver_host.py"
SPEC = importlib.util.spec_from_file_location("x_photo_saver_host", MODULE_PATH)
HOST = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(HOST)

MP4 = "https://video.twimg.com/ext_tw_video/123/pu/vid/640x480/silent.mp4?tag=1"
BSKY = "https://video.bsky.app/watch/did%3Aplc%3Atest/bafkreitest/playlist.m3u8"
AUDIO = "https://scontent.example.cdninstagram.com/audio.mp4?sig=test"
FFMPEG = next((candidate for candidate in HOST.FFMPEG_PATHS if os.access(candidate, os.X_OK)), None)


def atom(kind, payload):
    return struct.pack(">I4s", len(payload) + 8, kind) + payload


# Small structural fixture for transport tests. The integration tests below
# also generate real video and audio streams without a network connection.
VIDEO = atom(b"ftyp", b"isom") + atom(b"moov", b"hdlr" + bytes(8) + b"vide") + atom(b"mdat", b"payload")


def response(body, mime="video/mp4", status="200", redirect="", length=None):
    def run(command, **kwargs):
        path = Path(command[command.index("--output") + 1])
        path.write_bytes(body)
        headers = "\n".join((status, mime, str(len(body)), redirect,
                             str(len(body) if length is None else length), "", "2"))
        return subprocess.CompletedProcess(command, 0, headers, "")
    return run


class SaveProgressTests(unittest.TestCase):
    def test_opt_in_is_strict_and_album_listing_remains_one_reply(self):
        for extra in ({}, {"reportProgress": False}, {"reportProgress": "true"}):
            with self.subTest(extra=extra), mock.patch.object(HOST, "send_message") as send, \
                    mock.patch.object(HOST.subprocess, "run", side_effect=response(VIDEO)), \
                    mock.patch.object(HOST, "import_into_photos", return_value={"ok": True}):
                self.assertTrue(HOST.handle_message({"kind": "video", "url": MP4, **extra})["ok"])
                send.assert_not_called()
        with mock.patch.object(HOST, "send_message") as send, \
                mock.patch.object(HOST, "list_photos_albums", return_value=[]):
            HOST.handle_message({"action": "listAlbums", "reportProgress": True})
            send.assert_not_called()

    def test_byte_progress_uses_the_same_get_and_precedes_import_and_final_reply(self):
        photo = "https://pbs.twimg.com/media/test.jpg"
        for url, kind, mime, size in [(MP4, "video", "video/mp4", len(VIDEO)), (photo, "image", "image/jpeg", None)]:
            request = {"url": url, "kind": kind, "reportProgress": True}
            messages = []

            def curl(command, **kwargs):
                headers = Path(command[command.index("--dump-header") + 1])
                output = Path(command[command.index("--output") + 1])
                length = f"Content-Length: {size}\r\n" if size else ""
                headers.write_bytes(("HTTP/1.1 200 Connection established\r\nContent-Length: 0\r\n\r\n"
                                     f"HTTP/2 200\r\n{length}\r\n").encode())
                process = mock.MagicMock()
                process.__enter__.return_value = process
                process.returncode = 0
                output.write_bytes(VIDEO[:12])

                def communicate(timeout):
                    if output.stat().st_size == 12:
                        output.write_bytes(VIDEO[:16])
                        raise subprocess.TimeoutExpired(command, timeout)
                    complete = response(VIDEO, mime=mime, length=size or "")(command)
                    return complete.stdout, ""

                process.communicate.side_effect = communicate
                return process

            with self.subTest(kind=kind), mock.patch.object(HOST, "send_message", side_effect=messages.append), \
                    mock.patch.object(HOST, "read_message", side_effect=[request, None]), \
                    mock.patch.object(HOST, "log_event"), mock.patch.object(HOST.subprocess, "Popen", side_effect=curl) as run, \
                    mock.patch.object(HOST, "import_into_photos", return_value={"ok": True}):
                HOST.main()
                run.assert_called_once()
                self.assertEqual(messages[0], {"type": "progress", "stage": "downloading"})
                self.assertEqual(messages[1], {"type": "progress", "stage": "downloading", "unit": "bytes",
                                               "completed": 16, **({"total": size} if size else {})})
                self.assertEqual(messages[2]["completed"], len(VIDEO))
                self.assertEqual(messages[3], {"type": "progress", "stage": "importing", "sizeBytes": len(VIDEO)})
                self.assertTrue(messages[4]["imported"])
                self.assertEqual(messages[4]["sizeBytes"], len(VIDEO))

    def test_throttling_never_hides_new_totals_completion_or_stage_changes(self):
        with mock.patch.object(HOST, "send_message") as send, mock.patch.object(HOST.time, "monotonic", return_value=1):
            progress = HOST.SaveProgress()
            progress.downloaded(10)
            progress.downloaded(20)
            progress.downloaded(30, 100)
            progress.downloaded(60, 100)
            progress.downloaded(100, 100)
            progress.downloaded(100, 100)
            progress.report("importing")
        self.assertEqual([call.args[0].get("completed") for call in send.call_args_list], [10, 30, 100, None])

    def test_interrupted_transfer_still_returns_failure_after_partial_progress(self):
        def interrupted(command, output, timeout, on_bytes):
            on_bytes(16, 200)
            return subprocess.CompletedProcess(command, 18, "", "")

        messages = []
        request = {"url": MP4, "kind": "video", "reportProgress": True}
        with mock.patch.object(HOST, "run_curl", side_effect=interrupted) as curl, \
                mock.patch.object(HOST.time, "sleep") as sleep, \
                mock.patch.object(HOST, "send_message", side_effect=messages.append), \
                mock.patch.object(HOST, "read_message", side_effect=[request, None]), \
                mock.patch.object(HOST, "log_event"), mock.patch.object(HOST, "import_into_photos") as photos:
            HOST.main()
        self.assertEqual(curl.call_count, 4)
        self.assertEqual(sleep.call_args_list, [mock.call(1), mock.call(2), mock.call(4)])
        self.assertEqual([item for item in messages if item.get("stage") == "retrying"], [
            {"type": "progress", "stage": "retrying", "attempt": attempt, "delay": delay}
            for attempt, delay in enumerate((1, 2, 4), 1)
        ])
        self.assertEqual([item.get("stage") for item in messages],
                         ["downloading", "downloading"] + ["retrying", "downloading", "downloading"] * 3 + [None])
        self.assertEqual(messages[1]["completed"], 16)
        self.assertFalse(messages[-1]["ok"])
        self.assertIn("incomplete", messages[-1]["error"])
        photos.assert_not_called()

    def test_disconnected_port_aborts_without_importing(self):
        with mock.patch.object(HOST, "send_message", side_effect=BrokenPipeError) as send, \
                mock.patch.object(HOST, "read_message", side_effect=[
                    {"url": MP4, "kind": "video", "reportProgress": True}, None]), \
                mock.patch.object(HOST, "log_event"), mock.patch.object(HOST, "download_video") as download, \
                mock.patch.object(HOST, "import_into_photos") as photos:
            HOST.main()
        send.assert_called_once()
        download.assert_not_called()
        photos.assert_not_called()


class NetworkRetryTests(unittest.TestCase):
    def test_handshake_failure_and_503_retry_from_scratch_and_import_only_once(self):
        failures = [subprocess.CompletedProcess([], 35, "", "SSL_ERROR_SYSCALL"),
                    subprocess.CompletedProcess([], 22, "503\n", "")]

        def transfer(command, output, timeout, on_bytes):
            self.assertNotIn("--insecure", command)
            self.assertFalse(output.exists())
            if failures:
                output.write_bytes(b"partial")
                return failures.pop(0)
            return response(VIDEO)(command)

        with mock.patch.object(HOST.time, "sleep") as sleep, mock.patch.object(HOST, "send_message") as send, \
                mock.patch.object(HOST, "run_curl", side_effect=transfer) as curl, \
                mock.patch.object(HOST, "import_into_photos", return_value={"ok": True}) as photos:
            result = HOST.handle_message({"url": MP4, "kind": "video", "reportProgress": True})
        self.assertEqual(result["sizeBytes"], len(VIDEO))
        self.assertEqual(curl.call_count, 3)
        self.assertEqual(sleep.call_args_list, [mock.call(1), mock.call(2)])
        photos.assert_called_once()
        self.assertEqual([c.args[0]["stage"] for c in send.call_args_list], [
            "downloading", "retrying", "downloading", "retrying", "downloading", "downloading", "importing"])

    def test_permanent_failures_and_expired_retry_budget_never_wait(self):
        for code, status, stderr, budget in [
            (35, "", "SSL certificate problem", 60), (60, "000", "", 60), (63, "200", "", 60),
            (22, "403", "", 60), (22, "404", "", 60), (22, "501", "", 60), (35, "000", "", 0.5),
        ]:
            reply = subprocess.CompletedProcess([], code, status + "\n", stderr)
            with self.subTest(code=code, status=status), tempfile.TemporaryDirectory() as tmp, \
                    mock.patch.object(HOST, "run_curl", return_value=reply) as curl, \
                    mock.patch.object(HOST.time, "sleep") as sleep:
                with self.assertRaises(RuntimeError):
                    HOST.fetch_video_file(MP4, Path(tmp) / "clip", HOST.time.monotonic() + budget)
                curl.assert_called_once()
                sleep.assert_not_called()

    def test_hls_retries_only_the_failed_playlist_and_segments_and_counts_each_once(self):
        calls = []
        messages = []
        playlist = b"#EXTM3U\na.ts\nb.ts\nc.ts\nd.ts\ne.ts\n#EXT-X-ENDLIST"

        def fetch(command, output, timeout, on_bytes):
            name = command[-1].split("/")[-1]
            calls.append(name)
            if name in ("playlist.m3u8", "b.ts", "e.ts") and calls.count(name) == 1:
                return subprocess.CompletedProcess([], 56, "", "")
            if name == "playlist.m3u8":
                return response(playlist, mime="application/vnd.apple.mpegurl")(command)
            return response(name[0].encode())(command)

        def merge(tracks, output, *_):
            self.assertEqual(tracks[0].read_bytes(), b"abcde")
            output.write_bytes(VIDEO)

        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(HOST, "DOWNLOADS_DIR", Path(tmp)), \
                mock.patch.object(HOST, "FFMPEG_PATHS", ["/usr/bin/true"]), \
                mock.patch.object(HOST.time, "sleep") as sleep, mock.patch.object(HOST, "run_curl", side_effect=fetch), \
                mock.patch.object(HOST, "remux_video", side_effect=merge) as remux, \
                mock.patch.object(HOST, "send_message", side_effect=messages.append):
            result = HOST.handle_message({"action": "downloadVideo", "url": BSKY, "reportProgress": True})
        self.assertEqual(result["sizeBytes"], len(VIDEO))
        self.assertCountEqual(calls, ["playlist.m3u8"] * 2 + ["a.ts", "b.ts", "b.ts", "c.ts", "d.ts", "e.ts", "e.ts"])
        self.assertEqual(sleep.call_args_list, [mock.call(1)] * 3)
        remux.assert_called_once()
        retries = [msg for msg in messages if msg["stage"] == "retrying"]
        self.assertEqual(retries[-1], {"type": "progress", "stage": "retrying", "attempt": 1, "delay": 1,
                                       "unit": "segments", "completed": 4, "total": 5, "downloadedBytes": 4})
        self.assertEqual(messages[-2]["completed"], 5)
        self.assertEqual(messages[-2]["downloadedBytes"], 5)
        self.assertEqual(messages[-1], {"type": "progress", "stage": "merging", "downloadedBytes": 5})


class VideoHostTests(unittest.TestCase):
    def test_video_cdn_allowlist_and_redirects(self):
        for url in [MP4, BSKY, AUDIO, "https://media.example.fbcdn.net/test.mp4"]:
            self.assertEqual(HOST.validate_video_url(url), url)
        for url in [
            "https://video.twimg.com.invalid/path.mp4", "https://evil-fbcdn.net/video.mp4",
            "https://video.bsky.app:8443/watch/playlist.m3u8", "https://user@video.twimg.com/x.mp4",
            "file:///tmp/video.mp4", "http://video.twimg.com/filename.mp4",
            "https://evil.example\\.fbcdn.net/video.mp4", "https://evil.example%2F.fbcdn.net/example.mp4",
        ]:
            with self.subTest(url=url), self.assertRaises(ValueError):
                HOST.validate_video_url(url)
        with mock.patch.object(HOST.subprocess, "run", side_effect=response(
                b"", status="302", redirect="https://external.example/segment")) as curl:
            with self.assertRaises(ValueError):
                HOST.handle_message({"kind": "video", "url": MP4})
            curl.assert_called_once()

    def test_direct_mp4_import_keeps_album_options_and_removes_temp(self):
        def check(path, album_id):
            self.assertEqual(path.read_bytes(), VIDEO)
            self.assertEqual(path.name, "test.mp4")
            self.assertEqual(album_id, "target")
            return {"ok": True}

        with mock.patch.object(HOST.subprocess, "run", side_effect=response(VIDEO)), \
                mock.patch.object(HOST, "import_into_photos", side_effect=check) as photos:
            result = HOST.handle_message({"url": MP4, "kind": "video", "filename": "../test.mp4", "albumId": "target"})
        self.assertTrue(result["imported"])
        self.assertEqual(result["savedPath"], "")
        self.assertFalse(photos.call_args.args[0].exists())

    def test_library_only_keeps_optional_copy_and_download_mode_never_imports(self):
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(HOST, "TARGET_DIR", Path(tmp) / "photos"), \
                mock.patch.object(HOST, "DOWNLOADS_DIR", Path(tmp) / "downloads"), \
                mock.patch.object(HOST.subprocess, "run", side_effect=response(VIDEO)), \
                mock.patch.object(HOST, "import_into_photos", return_value={"ok": True}) as photos:
            payload = {"url": MP4, "kind": "video", "filename": "v.mp4", "keepFile": True}
            copied = HOST.handle_message(payload)
            self.assertEqual(Path(copied["savedPath"]).read_bytes(), VIDEO)
            self.assertEqual(copied["sizeBytes"], len(VIDEO))
            photos.assert_called_once_with(HOST.TARGET_DIR / "v.mp4", "")
            payload.update(action="downloadVideo", subdirectory="X Images")
            first = HOST.handle_message(payload)
            second = HOST.handle_message(payload)
            self.assertTrue(first["downloaded"])
            self.assertEqual(first["sizeBytes"], len(VIDEO))
            self.assertFalse(first["imported"])
            self.assertEqual(Path(first["savedPath"]), HOST.DOWNLOADS_DIR / "X Images/v.mp4")
            self.assertEqual(Path(second["savedPath"]), HOST.DOWNLOADS_DIR / "X Images/v (1).mp4")
            self.assertEqual(Path(first["savedPath"]).read_bytes(), VIDEO)
            photos.assert_called_once()

    def test_download_folder_cannot_escape_downloads(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(HOST, "DOWNLOADS_DIR", Path(tmp)):
            (Path(tmp) / "alias").symlink_to(Path(tmp).parent, target_is_directory=True)
            for folder in ["../outside", ".", "..", "bad/path", "alias", "/absolute"]:
                with self.subTest(folder=folder), self.assertRaises(ValueError):
                    HOST.video_download_directory(folder)

    def test_invalid_or_incomplete_video_never_reaches_photos(self):
        for reply in [response(VIDEO, length=len(VIDEO) + 1), response(b"<html>", mime="text/html"),
                      response(VIDEO[:-1]), response(VIDEO.replace(b"vide", b"soun")), response(VIDEO, status="206")]:
            with mock.patch.object(HOST.subprocess, "run", side_effect=reply), \
                    mock.patch.object(HOST, "import_into_photos") as photos:
                with self.assertRaises((RuntimeError, ValueError)):
                    HOST.handle_message({"kind": "video", "url": MP4})
                photos.assert_not_called()

    def test_rejects_live_encrypted_and_external_media_before_segment_requests(self):
        for body in [
            "#EXTM3U\n#EXTINF:3,\nvideo.ts",
            "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key\"\nvideo.ts\n#EXT-X-ENDLIST",
            "#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES\nvideo.ts\n#EXT-X-ENDLIST",
            "#EXTM3U\n#EXT-X-MAP:URI=\"file:///tmp/secret\"\na.ts\n#EXT-X-ENDLIST",
            "#EXTM3U\na.ts\n//example.org/segment.ts\n#EXT-X-ENDLIST",
            "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nhttps://example.org/playlist.m3u8",
        ]:
            with self.subTest(body=body), mock.patch.object(HOST, "FFMPEG_PATHS", ["/usr/bin/true"]), \
                    mock.patch.object(HOST.subprocess, "run", side_effect=response(
                        body.encode(), mime="application/vnd.apple.mpegurl")) as curl, \
                    mock.patch.object(HOST, "import_into_photos") as photos:
                with self.assertRaises(ValueError):
                    HOST.handle_message({"kind": "video", "url": BSKY})
                curl.assert_called_once()
                photos.assert_not_called()

    def test_range_parsing_and_content_range_checks(self):
        parts = HOST.hls_segments(BSKY, [
            '#EXT-X-MAP:URI="track.mp4",BYTERANGE="250@0"', '#EXT-X-BYTERANGE:500@250', 'track.mp4',
            '#EXT-X-BYTERANGE:250', 'track.mp4', '#EXT-X-ENDLIST'])
        self.assertEqual([interval for _, interval in parts], [(0, 249), (250, 749), (750, 999)])
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(HOST.subprocess, "run", side_effect=response(b"abc", status="206")):
            with self.assertRaises(RuntimeError):
                HOST.fetch_video_file(MP4, Path(tmp) / "partial", HOST.time.monotonic() + 5, "segment", (3, 5))

    def test_failed_hls_segment_never_commits_a_partial_video(self):
        def fetch(url, output, deadline, kind, byte_range, on_bytes=None):
            if kind == "playlist":
                output.write_text("#EXTM3U\n#EXTINF:1,\na.ts\n#EXTINF:1,\nb.ts\n#EXT-X-ENDLIST")
            elif url.endswith("b.ts"):
                raise RuntimeError("Video download incomplete")
            else:
                output.write_bytes(b"first segment")

        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(HOST, "DOWNLOADS_DIR", Path(tmp)), \
                mock.patch.object(HOST, "FFMPEG_PATHS", ["/usr/bin/true"]), \
                mock.patch.object(HOST, "download_curl_response", side_effect=fetch), \
                mock.patch.object(HOST, "remux_video") as remux:
            with self.assertRaisesRegex(RuntimeError, "incomplete"):
                HOST.handle_message({"action": "downloadVideo", "url": BSKY})
            remux.assert_not_called()
            self.assertEqual(list(Path(tmp).iterdir()), [])

    def test_no_ffmpeg_needed_for_direct_download_but_hls_fails_explicitly(self):
        with mock.patch.object(HOST, "FFMPEG_PATHS", []), mock.patch.object(HOST.subprocess, "run") as run:
            with self.assertRaisesRegex(RuntimeError, "FFmpeg"):
                HOST.handle_message({"kind": "video", "url": BSKY})
            run.assert_not_called()


@unittest.skipUnless(FFMPEG and shutil.which("ffprobe"), "Requires local ffmpeg and ffprobe")
class NativeRemuxTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.base_url = BSKY.rpartition("/")[0] + "/"
        self.requested = []

    def generate(self, *args):
        subprocess.run([FFMPEG, "-nostdin", "-loglevel", "error", "-f", "lavfi", *args],
                       cwd=self.root, check=True, timeout=20)

    def fetch(self, url, output, deadline, kind="image", byte_range=None, on_bytes=None):
        self.assertTrue(url.startswith(self.base_url))
        name = url[len(self.base_url):].partition("?")[0]
        self.requested.append(name)
        content = (self.root / name).read_bytes()
        if byte_range:
            content = content[byte_range[0]:byte_range[1]+1]
        output.write_bytes(content)
        if on_bytes:
            on_bytes(len(content), len(content))

    def check_streams(self, url, audio=None):
        messages = []
        with mock.patch.object(HOST, "download_curl_response", side_effect=self.fetch), \
                mock.patch.object(HOST, "send_message", side_effect=messages.append):
            path = HOST.download_video(url, self.root / "saved.mp4", audio, HOST.SaveProgress())
        self.assertEqual(messages[-1]["stage"], "merging")
        last = messages[-2]
        self.assertEqual(last["completed"], last["total"])
        if audio:
            self.assertEqual(last["unit"], "bytes")
            self.assertEqual(last["total"], sum((self.root / name).stat().st_size for name in self.requested))
        else:
            self.assertEqual(last["unit"], "segments")
            self.assertEqual(last["total"], len([name for name in self.requested if not name.endswith(".m3u8")]))
            self.assertEqual(last["downloadedBytes"], messages[-1]["downloadedBytes"])
        streams = subprocess.check_output(["ffprobe", "-loglevel", "error", "-show_entries", "stream=codec_type",
                                           "-of", "json", str(path)], text=True, timeout=10)
        self.assertEqual([entry["codec_type"] for entry in json.loads(streams)["streams"]], ["video", "audio"])

    def test_mpeg_ts_hls_best_variant_with_embedded_audio(self):
        self.generate("-i", "color=blue:s=64x64:r=10:d=1", "-f", "lavfi", "-i", "anullsrc=d=1",
                      "-c:v", "libx264", "-g", "5", "-c:a", "aac", "-f", "hls", "-hls_time", "0.5", "best.m3u8")
        (self.root / "playlist.m3u8").write_text(
            '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100,RESOLUTION=32x32\nlow.m3u8\n'
            '#EXT-X-STREAM-INF:BANDWIDTH=200,RESOLUTION=64x64\nbest.m3u8?test=1\n')
        self.check_streams(BSKY)
        self.assertNotIn("low.m3u8", self.requested)

    def test_fragmented_mp4_with_separate_hls_audio_and_single_file_ranges(self):
        self.generate("-i", "color=blue:s=64x64:r=10:d=1", "-c:v", "libx264", "-g", "5", "-f", "hls",
                      "-hls_segment_type", "fmp4", "-hls_flags", "single_file", "-hls_time", "0.5", "best.m3u8")
        self.generate("-i", "anullsrc=d=1", "-c:a", "aac", "-f", "hls", "-hls_segment_type", "fmp4", "audio.m3u8")
        (self.root / "playlist.m3u8").write_text(
            '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",DEFAULT=YES,URI="audio.m3u8"\n'
            '#EXT-X-STREAM-INF:BANDWIDTH=200,RESOLUTION=64x64,CODECS="avc1,mp4a",AUDIO="a"\nbest.m3u8\n')
        self.check_streams(BSKY)
        self.assertIn("audio.m3u8", self.requested)

    def test_pair_of_progressive_mp4_tracks(self):
        self.generate("-i", "color=blue:s=64x64:r=10:d=1", "-c:v", "libx264", "video.mp4")
        self.generate("-i", "anullsrc=d=1", "-c:a", "aac", "audio.mp4")
        self.check_streams(self.base_url + "video.mp4", self.base_url + "audio.mp4")


if __name__ == "__main__":
    unittest.main()
