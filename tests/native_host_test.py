import importlib.util
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock


MODULE_PATH = Path(__file__).resolve().parents[1] / "native-host" / "x_photo_saver_host.py"
SPEC = importlib.util.spec_from_file_location("x_photo_saver_host", MODULE_PATH)
HOST = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(HOST)


class MediaUrlValidationTests(unittest.TestCase):
    def test_only_accepts_fullsize_bluesky_post_photos(self):
        url = "https://cdn.bsky.app/img/feed_fullsize/plain/did:plc:abc/bafkreiphoto@jpeg"
        self.assertEqual(HOST.validate_url(url), url)
        for invalid in (
            url.replace("cdn.bsky.app", "cdn.bsky.app.example"),
            url.replace("cdn.bsky.app", "bsky.app"),
            url.replace("feed_fullsize", "feed_thumbnail"),
            url.replace("feed_fullsize", "avatar"),
            url.replace("https:", "http:"),
            url.replace(".app/", ".app:8443/"),
            url + "/other",
        ):
            with self.subTest(url=invalid), self.assertRaises(ValueError):
                HOST.validate_url(invalid)

    def test_accepts_x_media_url(self):
        url = "https://pbs.twimg.com/media/Gabc123?format=jpg&name=orig"
        self.assertEqual(HOST.validate_url(url), url)

    def test_accepts_threads_and_instagram_cdn_urls(self):
        urls = [
            "https://scontent-lax3-2.cdninstagram.com/v/t51.2885-15/photo.jpg?sig=threads",
            "https://instagram.fsin1-1.fna.fbcdn.net/v/t51.2885-15/photo.webp?sig=instagram",
        ]
        for url in urls:
            with self.subTest(url=url):
                self.assertEqual(HOST.validate_url(url), url)

    def test_rejects_non_https_and_lookalike_hosts(self):
        urls = [
            "http://scontent.cdninstagram.com/photo.jpg",
            "https://cdninstagram.com.evil.example/photo.jpg",
            "https://evil-fbcdn.net/photo.jpg",
            "https://pbs.twimg.com/profile_images/avatar.jpg",
            "https://user@pbs.twimg.com/media/photo.jpg",
            "https://pbs.twimg.com:8443/media/photo.jpg",
        ]
        for url in urls:
            with self.subTest(url=url):
                with self.assertRaises(ValueError):
                    HOST.validate_url(url)


class CurlDownloadTests(unittest.TestCase):
    url = "https://pbs.twimg.com/media/Gabc123?format=jpg&name=orig"

    @staticmethod
    def curl_response(body, *, status="200", length=None, exit_code=0, redirect=""):
        def run(command, **_kwargs):
            output = Path(command[command.index("--output") + 1])
            output.write_bytes(body)
            headers = "\n".join((
                status, "image/jpeg", str(len(body)), redirect,
                str(len(body) if length is None else length), "", "1.1"
            ))
            return subprocess.CompletedProcess(command, exit_code, headers, "")
        return run

    def test_only_complete_original_reaches_photos_import(self):
        body = b"complete image data"

        def import_photo(path, album_id):
            self.assertEqual(path.read_bytes(), body)
            self.assertEqual(album_id, "album-id")
            return {"ok": True}

        with mock.patch.object(HOST.subprocess, "run", side_effect=self.curl_response(body)) as curl, \
                mock.patch.object(HOST, "import_into_photos", side_effect=import_photo) as photos:
            result = HOST.handle_message({"url": self.url, "albumId": "album-id"})
        self.assertTrue(result["imported"])
        self.assertEqual(result["sizeBytes"], len(body))
        photos.assert_called_once()
        command = curl.call_args.args[0]
        self.assertEqual(command[:2], ["/usr/bin/curl", "--disable"])
        self.assertEqual(command[-2:], ["--url", self.url])

    def test_incomplete_or_partial_response_skips_import_and_preserves_existing_file(self):
        cases = [
            (self.curl_response(b"partial", length=25, exit_code=18), "download incomplete"),
            (self.curl_response(b"partial", length=25), "download incomplete"),
            (self.curl_response(b"partial", status="206"), "HTTP 206"),
            (self.curl_response(b"partial", length=""), "could not be verified"),
        ]
        for response, error in cases:
            with self.subTest(error=error), tempfile.TemporaryDirectory() as temp:
                directory = Path(temp)
                target = directory / "existing.jpg"
                target.write_bytes(b"existing file")
                with mock.patch.object(HOST, "TARGET_DIR", directory), mock.patch.object(HOST.time, "sleep"), \
                        mock.patch.object(HOST.subprocess, "run", side_effect=response), \
                        mock.patch.object(HOST, "import_into_photos") as photos:
                    with self.assertRaisesRegex(RuntimeError, error):
                        HOST.handle_message({"url": self.url, "filename": target.name, "keepFile": True})
                photos.assert_not_called()
                self.assertEqual(target.read_bytes(), b"existing file")
                self.assertEqual(list(directory.iterdir()), [target])

    def test_retry_only_follows_the_failed_hop_and_does_not_retry_import(self):
        target = "https://pbs.twimg.com/media/redirected.jpg"
        replies = iter([self.curl_response(b"", status="302", redirect=target),
                        self.curl_response(b"", status="000", exit_code=35),
                        self.curl_response(b"photo")])
        with mock.patch.object(HOST.subprocess, "run", side_effect=lambda cmd, **kw: next(replies)(cmd)) as curl, \
                mock.patch.object(HOST.time, "sleep") as sleep, mock.patch.object(HOST, "send_message") as send, \
                mock.patch.object(HOST, "import_into_photos", return_value={"ok": False, "error": "failed"}) as photos:
            result = HOST.handle_message({"url": self.url})
        self.assertFalse(result["ok"])
        self.assertEqual([call.args[0][-1] for call in curl.call_args_list], [self.url, target, target])
        sleep.assert_called_once_with(1)
        photos.assert_called_once()
        send.assert_not_called()

    def test_redirect_is_checked_before_requesting_target(self):
        response = self.curl_response(b"", status="302", redirect="https://example.com/photo.jpg")
        with tempfile.TemporaryDirectory() as temp, \
                mock.patch.object(HOST.subprocess, "run", side_effect=response) as curl:
            target = Path(temp) / "photo.jpg"
            with self.assertRaisesRegex(ValueError, "CDN URLs"):
                HOST.download_image(self.url, target)
            self.assertFalse(target.exists())
            curl.assert_called_once()


class AlbumSelectionTests(unittest.TestCase):
    def test_normalizes_optional_album_name(self):
        self.assertEqual(HOST.normalize_album_name(None), "")
        self.assertEqual(HOST.normalize_album_name("  X 图片  "), "X 图片")

    def test_rejects_invalid_album_names(self):
        with self.assertRaisesRegex(ValueError, "string"):
            HOST.normalize_album_name(123)
        with self.assertRaisesRegex(ValueError, "100"):
            HOST.normalize_album_name("x" * 101)
        with self.assertRaisesRegex(ValueError, "control"):
            HOST.normalize_album_name("X\nPhotos")

    def test_normalizes_optional_album_id(self):
        self.assertEqual(HOST.normalize_album_id(None), "")
        self.assertEqual(HOST.normalize_album_id("  album-id/L0/040  "), "album-id/L0/040")

    @mock.patch.object(HOST.subprocess, "run")
    def test_lists_valid_albums_sorted_by_name(self, run):
        run.return_value = subprocess.CompletedProcess(
            [],
            0,
            '[{"id":"2/L0/040","name":"Zulu"},{"id":"1/L0/040","name":"Alpha"},{"id":"","name":"Ignored"}]',
            "",
        )

        albums = HOST.list_photos_albums()

        self.assertEqual(albums, [
            {"id": "1/L0/040", "name": "Alpha"},
            {"id": "2/L0/040", "name": "Zulu"},
        ])
        command = run.call_args.args[0]
        self.assertEqual(command[:3], ["osascript", "-l", "JavaScript"])
        self.assertEqual(command[-1], HOST.PHOTOS_ALBUM_LIST_SCRIPT)

    @mock.patch.object(HOST, "list_photos_albums")
    def test_list_albums_action_does_not_require_an_image_url(self, list_albums):
        list_albums.return_value = [{"id": "1/L0/040", "name": "Alpha"}]

        result = HOST.handle_message({"action": "listAlbums"})

        self.assertEqual(result, {
            "ok": True,
            "albums": [{"id": "1/L0/040", "name": "Alpha"}],
        })


class PhotosImportTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("osacompile"), "AppleScript compiler is unavailable")
    def test_photos_import_applescript_compiles(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            output_path = Path(tmp_dir) / "photos-import.scpt"
            completed = subprocess.run(
                ["osacompile", "-e", HOST.PHOTOS_IMPORT_SCRIPT, "-o", str(output_path)],
                capture_output=True,
                text=True,
            )

        self.assertEqual(completed.returncode, 0, completed.stderr or completed.stdout)

    @unittest.skipUnless(shutil.which("osacompile"), "JavaScript for Automation compiler is unavailable")
    def test_photos_album_list_jxa_compiles(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            output_path = Path(tmp_dir) / "photos-albums.scpt"
            completed = subprocess.run(
                ["osacompile", "-l", "JavaScript", "-e", HOST.PHOTOS_ALBUM_LIST_SCRIPT, "-o", str(output_path)],
                capture_output=True,
                text=True,
            )

        self.assertEqual(completed.returncode, 0, completed.stderr or completed.stdout)

    @mock.patch.object(HOST.subprocess, "run")
    def test_passes_album_id_as_separate_osascript_argument(self, run):
        run.return_value = subprocess.CompletedProcess([], 0, "", "")

        result = HOST.import_into_photos(Path("/tmp/x-photo.jpg"), "album-id/L0/040")

        self.assertEqual(result, {"ok": True})
        command = run.call_args.args[0]
        self.assertEqual(command[:2], ["osascript", "-e"])
        self.assertEqual(command[-2:], ["/tmp/x-photo.jpg", "album-id/L0/040"])
        self.assertEqual(command[2], HOST.PHOTOS_IMPORT_SCRIPT)
        self.assertIn("every album whose id is targetAlbumId", HOST.PHOTOS_IMPORT_SCRIPT)
        self.assertIn("import {imageFile} into targetAlbum", HOST.PHOTOS_IMPORT_SCRIPT)

    @mock.patch.object(HOST.subprocess, "run")
    def test_keeps_library_only_import_when_album_is_blank(self, run):
        run.return_value = subprocess.CompletedProcess([], 0, "", "")

        HOST.import_into_photos(Path("/tmp/x-photo.jpg"), "")

        command = run.call_args.args[0]
        self.assertEqual(command[-1], "")
        self.assertIn('if targetAlbumId is "" then', command[2])
        self.assertIn("import {imageFile} skip check duplicates yes", command[2])


if __name__ == "__main__":
    unittest.main()
