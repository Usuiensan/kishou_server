import importlib
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

from PIL import Image, PngImagePlugin

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import overlay_archiver


class OverlayArchiverPageTest(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        root = Path(self.tempdir.name)
        self.state_dir = root / "state"
        self.archive_dir = root / "archive"
        (self.state_dir / "seq-frames").mkdir(parents=True)
        os.environ.update({
            "OVERLAY_STATE_DIR": str(self.state_dir),
            "OVERLAY_ARCHIVE_DIR": str(self.archive_dir),
            "OVERLAY_ENV_FILE": str(root / ".env"),
        })
        import overlay_archiver
        self.archiver = importlib.reload(overlay_archiver)

    def tearDown(self):
        self.tempdir.cleanup()

    def record(self, seq=42):
        return {
            "ts": "2026-11-17T10:40:00.000Z",
            "seq": seq,
            "trigger": "test",
            "added": [{"kind": "intensity", "maxInt": 3}],
            "removed": [],
            "active": {},
        }

    def write_frame(self, name, color):
        from PIL import Image
        Image.new("RGBA", (16, 16), color).save(self.state_dir / "seq-frames" / name)

    def test_page_is_archived_and_enqueued(self):
        record = self.record()
        self.write_frame("42.png", (1, 2, 3, 255))
        self.write_frame("42-p2.png", (4, 5, 6, 255))
        queued = []
        self.archiver.WEBHOOK_URL = "https://example.invalid/webhook"
        with mock.patch.object(self.archiver, "enqueue_webhook", side_effect=lambda *item: queued.append(item)):
            self.archiver.archive_record(record)
            seen = {(record["seq"], 1)}
            self.archiver.archive_pages(record, seen, float("inf"))
            # Both pages archived in one pass must both be posted (the old
            # single-slot pending silently dropped page 1 here).
            self.assertEqual(queued, [])
            self.archiver.flush_pending_posts(record, force=True)

        lines = (self.archive_dir / "manifest-2026-11-17.jsonl").read_text().splitlines()
        manifest = [json.loads(line) for line in lines]
        self.assertEqual([item["page"] for item in manifest], [1, 2])
        self.assertEqual(manifest[1]["seq"], 42)
        self.assertEqual(len(queued), 2)
        self.assertTrue(queued[1][1].endswith("_p2.png"))
        self.assertIn("1/2", queued[0][2])
        self.assertIn("2/2", queued[1][2])
        self.assertNotIn("ページ", queued[1][2])

    def test_payload_update_posts_the_rendered_band(self):
        record = self.record(seq=767)
        record.update(added=[], trigger="jma")
        for filename, page, total, duration in [
            ("767.png", 1, 1, 8000),
            ("767-p2.png", 3, 4, 7460),
        ]:
            metadata = PngImagePlugin.PngInfo()
            metadata.add_itxt("AtlasBand", json.dumps({
                "pages": [{"title": "震源・震度に関する情報", "page": page, "total": total}],
                "durationMs": duration,
            }, ensure_ascii=False))
            Image.new("RGBA", (16, 16), (1, 2, 3, 255)).save(
                self.state_dir / "seq-frames" / filename, pnginfo=metadata
            )

        with mock.patch.object(self.archiver, "enqueue_webhook") as enqueue:
            self.archiver.archive_pages(record, set(), float("inf"))
            self.archiver.flush_pending_posts(record, force=True)
        captions = [call.args[2] for call in enqueue.call_args_list]
        self.assertEqual(len(captions), 2)
        self.assertTrue(captions[0].endswith("（更新） 震源・震度に関する情報 1/1 表示予定 8.0秒"))
        self.assertTrue(captions[1].endswith("（更新） 震源・震度に関する情報 3/4 表示予定 7.5秒"))

    def test_manifest_pages_are_restored_on_restart(self):
        record = self.record()
        self.write_frame("42.png", (1, 2, 3, 255))
        self.write_frame("42-p2.png", (4, 5, 6, 255))
        self.archiver.WEBHOOK_URL = "https://example.invalid/webhook"
        with mock.patch.object(self.archiver, "enqueue_webhook"):
            self.archiver.archive_record(record)
            self.archiver.archive_pages(record, {(42, 1)}, float("inf"))

        restarted = importlib.reload(self.archiver)
        seen = restarted.load_manifest_pages("2026-11-17")
        queued = []
        with mock.patch.object(restarted, "enqueue_webhook", side_effect=queued.append):
            restarted.archive_pages(record, seen, float("inf"))
        self.assertIn((42, 2), seen)
        self.assertEqual(queued, [])


if __name__ == "__main__":
    unittest.main()


class ArchivePageTest(unittest.TestCase):
    def test_late_pages_are_archived_without_null_manifest(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "state"
            archive = Path(directory) / "archive"
            frames = state / "seq-frames"
            frames.mkdir(parents=True)
            archive.mkdir()
            record = {"seq": 7, "ts": "2026-11-18T09:00:00.000Z", "trigger": "jma", "added": [], "removed": [], "active": {}}
            with mock.patch.object(overlay_archiver, "STATE_DIR", str(state)), \
                 mock.patch.object(overlay_archiver, "ARCHIVE_DIR", str(archive)), \
                 mock.patch.object(overlay_archiver, "SEQ_FRAMES_DIR", str(frames)), \
                 mock.patch.object(overlay_archiver, "WEBHOOK_URL", ""):
                seen = set()
                deadline = overlay_archiver.time.time() + 10
                overlay_archiver.archive_pages(record, seen, deadline)
                self.assertFalse((archive / "manifest-2026-11-18.jsonl").exists())
                Image.new("RGBA", (2, 2), (0, 0, 0, 0)).save(frames / "7.png")
                overlay_archiver.archive_pages(record, seen, deadline)
                manifest = archive / "manifest-2026-11-18.jsonl"
                self.assertTrue(manifest.exists())
                self.assertNotIn('"file": null', manifest.read_text())
                Image.new("RGBA", (2, 2), (255, 0, 0, 255)).save(frames / "7-p2.png")
                overlay_archiver.archive_pages(record, seen, deadline)
                rows = [json.loads(line) for line in manifest.read_text().splitlines()]
                self.assertEqual([row["page"] for row in rows], [1, 2])


class OverlayArchiverWebhookCriteriaTest(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        root = Path(self.tempdir.name)
        self.state_dir = root / "state"
        self.archive_dir = root / "archive"
        (self.state_dir / "seq-frames").mkdir(parents=True)
        os.environ.update({
            "OVERLAY_STATE_DIR": str(self.state_dir),
            "OVERLAY_ARCHIVE_DIR": str(self.archive_dir),
            "OVERLAY_ENV_FILE": str(root / ".env"),
        })
        self.archiver = importlib.reload(overlay_archiver)
        self.archiver.WEBHOOK_URL = "https://example.invalid/webhook"

    def tearDown(self):
        self.tempdir.cleanup()

    def run_record(self, record):
        Image.new("RGBA", (16, 16), (1, 2, 3, 255)).save(self.state_dir / "seq-frames" / f"{record['seq']}.png")
        queued = []
        with mock.patch.object(self.archiver, "enqueue_webhook", side_effect=lambda *item: queued.append(item)):
            self.archiver.archive_record(record)
            self.archiver.flush_pending_posts(record, force=True)
        manifest = [json.loads(line) for line in
                    (self.archive_dir / "manifest-2026-11-17.jsonl").read_text().splitlines()]
        return queued, manifest

    def base(self, added, removed=None, seq=42):
        return {"ts": "2026-11-17T10:40:00.000Z", "seq": seq, "trigger": "test",
                "added": added, "removed": removed or [], "active": {}}

    def test_intensity_2_with_vertical_is_archived_and_posted(self):
        # 投稿も全件 (2026-11-26): 震度1・2の変化も投稿する
        record = self.base([{"kind": "intensity", "maxInt": 2}, {"kind": "vertical", "text": "熊本で震度2"}])
        queued, manifest = self.run_record(record)
        self.assertEqual(len(queued), 1)
        self.assertEqual(len(manifest), 1)
        self.assertTrue(manifest[0]["posted"])
        self.assertIsNotNone(manifest[0]["file"])

    def test_intensity_1_removal_is_posted(self):
        record = self.base([], removed=[{"kind": "intensity", "maxInt": 1}, {"kind": "vertical"}])
        queued, _ = self.run_record(record)
        self.assertEqual(len(queued), 1)

    def test_intensity_2_with_eew_is_posted(self):
        record = self.base([{"kind": "intensity", "maxInt": 2}, {"kind": "eew", "serial": 1}])
        queued, manifest = self.run_record(record)
        self.assertEqual(len(queued), 1)
        self.assertTrue(manifest[0]["posted"])

    def test_webhook_worthy_boundaries(self):
        worthy = self.archiver.webhook_worthy
        self.assertTrue(worthy(self.base([{"kind": "intensity", "maxInt": "1"}])))
        self.assertTrue(worthy(self.base([{"kind": "intensity", "maxInt": "5-"}])))
        self.assertTrue(worthy(self.base([{"kind": "tsunami"}])))
        self.assertTrue(worthy(self.base([{"kind": "vertical", "text": "熊本で震度1"}])))
        self.assertTrue(worthy(self.base([])))

    def test_webhook_worthy_eew_output_exception(self):
        # 投稿は全件 (2026-11-26): EEW記録の有無によらず投稿する
        worthy = self.archiver.webhook_worthy
        record = self.base([{"kind": "intensity", "maxInt": "1", "eventId": "ev-1"}])
        self.assertTrue(worthy(record, eew_output_events={"ev-1"}))
        self.assertTrue(worthy(record, eew_output_events={"ev-2"}))
        self.assertTrue(worthy(record, eew_output_events=set()))

    def test_webhook_worthy_eew_posting_criteria(self):
        # 投稿は全件 (2026-11-26): EEW の変化も震度・警報級によらず投稿する
        worthy = self.archiver.webhook_worthy
        self.assertTrue(worthy(self.base([{"kind": "eew", "maxInt": "2", "isWarning": False, "eventId": "ev-1"}]), eew_output_events=set()))
        self.assertTrue(worthy(self.base([{"kind": "eew", "maxInt": 3, "isWarning": False, "eventId": "ev-1"}]), eew_output_events=set()))
        self.assertTrue(worthy(self.base([], removed=[{"kind": "eew", "maxInt": "2", "isWarning": False, "eventId": "ev-1"}]), eew_output_events=set()))
        self.assertTrue(worthy(self.base([{"kind": "eew", "maxInt": "4", "isWarning": False, "eventId": "ev-1"}]), eew_output_events=set()))
        self.assertTrue(worthy(self.base([{"kind": "eew", "maxInt": None, "isWarning": False, "eventId": "ev-1"}]), eew_output_events=set()))
        self.assertTrue(worthy(self.base([{"kind": "eew", "maxInt": "3", "isWarning": True, "eventId": "ev-1"}]), eew_output_events=set()))
        self.assertTrue(worthy(self.base([{"kind": "eew", "action": "cancel", "maxInt": None, "eventId": "ev-1"}]), eew_output_events=set()))

    def test_load_eew_output_events_reads_state_file(self):
        state = {"eewOutputEvents": {"ev-9": 123, "ev-10": 456}}
        (self.state_dir / "atlas-state.json").write_text(json.dumps(state), encoding="utf-8")
        self.assertEqual(self.archiver.load_eew_output_events(), {"ev-9", "ev-10"})

    def test_caption_uses_telegram_title(self):
        record = self.base([{"kind": "intensity", "maxInt": 3, "title": "震源・震度に関する情報"}])
        queued, _ = self.run_record(record)
        self.assertEqual(len(queued), 1)
        self.assertIn("震源・震度に関する情報 最大震度3", queued[0][2])
        record2 = self.base([{"kind": "intensity", "maxInt": 4}], seq=43)
        queued2, _ = self.run_record(record2)
        self.assertIn("震源・震度に関する情報 最大震度4", queued2[0][2])

    def test_caption_for_content_update_names_the_telegram(self):
        # 同一電文の内容更新 (added/removed 空・updated あり) は
        # 見出しなしの「（更新）」にしない (2026-12-27)。
        record = self.base([])
        record["updated"] = [{"kind": "intensity", "maxInt": 1,
                              "title": "震源・震度に関する情報"}]
        queued, manifest = self.run_record(record)
        self.assertEqual(len(queued), 1)
        self.assertIn("震源・震度に関する情報（更新） 最大震度1", queued[0][2])
        self.assertEqual(manifest[0]["updated"][0]["kind"], "intensity")

    def test_webhook_queue_is_fifo(self):
        archiver = self.archiver
        archiver._send_queue.clear()
        for i in range(3):
            archiver.enqueue_webhook(f"/tmp/x{i}.png", f"x{i}.png", f"caption {i}")
        sent = []
        with mock.patch.object(archiver, "post_webhook_file", side_effect=lambda p, n, c: (sent.append(n), (204, 0.0))[1]):
            thread = threading.Thread(target=archiver.webhook_sender, daemon=True)
            thread.start()
            for _ in range(100):
                if len(sent) == 3:
                    break
                time.sleep(0.05)
        self.assertEqual(sent, ["x0.png", "x1.png", "x2.png"])
        archiver._send_queue.clear()
