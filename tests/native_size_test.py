import importlib.util
import tempfile
import unittest
from pathlib import Path
from unittest import mock


MODULE_PATH = Path(__file__).resolve().parents[1] / "native-host" / "x_photo_saver_host.py"
SPEC = importlib.util.spec_from_file_location("x_photo_saver_host", MODULE_PATH)
HOST = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(HOST)
BASE = "https://video.twimg.com/test/"


class HlsSizeTests(unittest.TestCase):
    def transfer(self, resources, retry=None):
        messages = []
        calls = []

        def fetch(url, path, deadline, kind, byte_range, on_bytes=None):
            name = url.split("/")[-1]
            calls.append(name)
            if name == retry and calls.count(name) == 1:
                raise HOST.TransientDownloadError("interrupted")
            if kind == "playlist":
                path.write_text("#EXTM3U\n" + resources[name])
            else:
                size = byte_range[1] - byte_range[0] + 1 if byte_range else resources[name]
                path.write_bytes(bytes(size))

        def merge(tracks, output, *_):
            output.write_bytes(b"mock remux")

        with tempfile.TemporaryDirectory() as directory, \
                mock.patch.object(HOST, "FFMPEG_PATHS", ["/usr/bin/true"]), \
                mock.patch.object(HOST, "HLS_BATCH_SIZE", 1), \
                mock.patch.object(HOST, "RETRY_DELAYS", (0,)), \
                mock.patch.object(HOST, "PROGRESS_INTERVAL", 0), \
                mock.patch.object(HOST, "download_curl_response", side_effect=fetch), \
                mock.patch.object(HOST, "send_message", side_effect=messages.append), \
                mock.patch.object(HOST, "remux_video", side_effect=merge), mock.patch.object(HOST, "check_video"):
            HOST.download_video(BASE + "main.m3u8", Path(directory) / "saved.mp4", progress=HOST.SaveProgress())
        segments = [message for message in messages if message.get("unit") == "segments"]
        playlist_count = sum(name.endswith(".m3u8") for name in resources)
        self.assertEqual(len(calls), playlist_count + segments[-1]["total"] + int(retry is not None))
        return segments

    def test_exact_ranges_include_init_and_all_tracks_without_extra_requests(self):
        messages = self.transfer({
            "main.m3u8": '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",URI="audio.m3u8"\n'
                         '#EXT-X-STREAM-INF:BANDWIDTH=8000,AUDIO="a"\nvideo.m3u8',
            "video.m3u8": '#EXT-X-MAP:URI="v",BYTERANGE="50@0"\n#EXTINF:2,\n'
                          '#EXT-X-BYTERANGE:300@50\nv\n#EXT-X-ENDLIST',
            "audio.m3u8": '#EXTINF:2,\n#EXT-X-BYTERANGE:20@5\na\n#EXT-X-ENDLIST',
        }, retry="v")
        self.assertTrue(any(msg["stage"] == "retrying" for msg in messages))
        for message in messages:
            self.assertEqual(message["totalBytes"], 370)
            self.assertNotIn("estimatedTotalBytes", message)
        self.assertEqual(messages[-1]["downloadedBytes"], 370)

    def test_uses_playback_time_not_segment_count_and_keeps_estimate_while_retrying(self):
        messages = self.transfer({
            "main.m3u8": '#EXT-X-MAP:URI="init"\n#EXTINF:2.5,\na\n#EXTINF:1.5,\nb\n#EXT-X-ENDLIST',
            "init": 50, "a": 2500, "b": 1600,
        }, retry="b")
        self.assertNotIn("estimatedTotalBytes", messages[1])  # Only the initialization segment.
        retry = next(message for message in messages if message["stage"] == "retrying")
        self.assertEqual(retry["downloadedBytes"], 2550)
        self.assertEqual(retry["estimatedTotalBytes"], 4050)
        self.assertNotIn("totalBytes", retry)
        self.assertEqual(messages[-1]["totalBytes"], 4150)
        self.assertNotIn("estimatedTotalBytes", messages[-1])

    def test_variant_average_is_aggregate_and_audio_uses_its_own_samples(self):
        messages = self.transfer({
            "main.m3u8": '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",URI="audio.m3u8"\n'
                         '#EXT-X-STREAM-INF:BANDWIDTH=16000,AVERAGE-BANDWIDTH=8000,AUDIO="a"\nvideo.m3u8',
            "video.m3u8": "#EXTINF:4,\nv\n#EXT-X-ENDLIST",
            "audio.m3u8": "#EXTINF:1,\na\n#EXTINF:3,\nb\n#EXT-X-ENDLIST",
            "v": 3500, "a": 100, "b": 330,
        })
        self.assertEqual([msg.get("estimatedTotalBytes") for msg in messages], [4000, 4000, 3900, None])
        self.assertEqual(messages[-1]["totalBytes"], 3930)

    def test_only_projects_the_parts_without_known_lengths(self):
        messages = self.transfer({
            "main.m3u8": "#EXTINF:1,\na\n#EXTINF:1,\nb\n#EXTINF:1,\n#EXT-X-BYTERANGE:500@0\nc\n#EXT-X-ENDLIST",
            "a": 100, "b": 150,
        })
        self.assertEqual(messages[1]["estimatedTotalBytes"], 700)
        self.assertEqual(messages[2]["totalBytes"], 750)

    def test_invalid_or_missing_durations_never_invent_a_size(self):
        for duration in ("", "#EXTINF:NaN,\n", "#EXTINF:0,\n", "#EXTINF:1e999,\n"):
            with self.subTest(duration=duration):
                messages = self.transfer({
                    "main.m3u8": "#EXTINF:1,\na\n" + duration + "b\n#EXT-X-ENDLIST", "a": 100, "b": 50,
                })
                self.assertNotIn("estimatedTotalBytes", messages[1])
                self.assertNotIn("totalBytes", messages[1])
                self.assertEqual(messages[-1]["totalBytes"], 150)


if __name__ == "__main__":
    unittest.main()
