"""Checks for the external still-image packaging tool, using generated images only."""
import hashlib
import importlib.util
import json
import sys
import tempfile
import unittest
from io import BytesIO
from pathlib import Path

try:
    from PIL import Image, ImageDraw
except ImportError:
    Image = None

spec = importlib.util.spec_from_file_location("weights_stills", Path(__file__).with_name("stills.py"))
stills = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = stills  # worker processes import it by name
spec.loader.exec_module(stills)


def picture(size, *boxes):
    """Encode one WebP, or an animated AVIF when it has several frames."""
    frames = []
    for box in boxes:
        frame = Image.new("RGBA", size, (0, 0, 0, 0))
        ImageDraw.Draw(frame).rectangle(box, fill=(200, 40, 40, 255))
        frames.append(frame)
    output = BytesIO()
    if len(frames) == 1:
        frames[0].save(output, "WEBP", lossless=True)
    else:
        frames[0].save(output, "AVIF", quality=100, save_all=True, append_images=frames[1:], duration=50)
    return output.getvalue()


@unittest.skipIf(Image is None, "Pillow is not installed")
class StillsTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.package = self.root / "package"
        (self.package / stills.ASSETS).mkdir(parents=True)

    def store(self, data, animated):
        digest = hashlib.sha256(data).hexdigest()
        kind = "avif" if animated else "webp"
        (self.package / stills.ASSETS / f"{digest}.{kind}").write_bytes(data)
        return {"url": f"/assets/weight-lab/{digest}.{kind}", "mediaType": f"image/{kind}", "sha256": digest, "bytes": len(data), "animated": animated}

    def manifest(self, **content):
        (self.package / stills.ASSETS / "manifest.json").write_text(json.dumps({"schema": "weight-lab-public-assets/v1", **content}))

    def build(self, **options):
        stills.build(self.package, self.root / "out", **options)
        return json.loads((self.root / "out" / stills.ASSETS / "manifest.json").read_text())

    def test_adds_a_still_and_whole_animation_bounds_to_exact_and_representative_art(self):
        moving = self.store(picture((100, 200), (10, 100, 49, 199), (50, 50, 89, 199)), True)
        self.manifest(assets=[{"key": "cannon", "level": 1, "animation": moving, "still": None}],
                      representatives=[{"id": 1000106, "category": "building", "level": 1, "animation": moving, "still": None}])
        result = self.build()
        for record in [*result["assets"], *result["representatives"]]:
            self.assertEqual(record["animation"], moving, "original art is untouched")
            self.assertEqual(record["frame"], {"width": 100, "height": 200, "bounds": [0.1, 0.25, 0.8, 0.75]})
            still = record["still"]
            data = (self.root / "out" / still["url"].lstrip("/")).read_bytes()
            self.assertEqual((hashlib.sha256(data).hexdigest(), len(data), still["animated"]), (still["sha256"], still["bytes"], False))
        self.assertEqual(result["representatives"][0]["id"], 1000106)
        for line in (self.root / "out" / "SHA256SUMS").read_text().splitlines():
            digest, name = line.split("  ")
            self.assertEqual(hashlib.sha256((self.root / "out" / name).read_bytes()).hexdigest(), digest)

    def test_measures_building_pictures_and_keeps_their_files(self):
        art = self.store(picture((100, 100), (25, 25, 74, 99)), False)
        self.manifest(assets=[], buildings=[{"id": 1000070, "level": level, "still": art} for level in (1, 2)])
        result = self.build()
        for record in result["buildings"]:
            self.assertEqual(record["frame"]["bounds"], [0.25, 0.25, 0.5, 0.75])
            self.assertTrue((self.root / "out" / record["still"]["url"].lstrip("/")).is_file())

    def test_keeps_a_matching_still_and_replaces_one_with_another_shape(self):
        moving = self.store(picture((100, 200), (10, 10, 90, 190), (12, 10, 90, 190)), True)
        same = self.store(picture((50, 100), (5, 5, 45, 95)), False)
        other = self.store(picture((100, 100), (5, 5, 45, 95)), False)
        self.manifest(assets=[{"key": "cannon", "level": 1, "animation": moving, "still": same}, {"key": "cannon", "level": 2, "animation": moving, "still": other}])
        first, second = self.build()["assets"]
        self.assertEqual(first["still"], same)
        self.assertNotEqual(second["still"], other)
        self.assertFalse((self.root / "out" / other["url"].lstrip("/")).exists())

    def test_homepage_subset_contains_only_the_named_levels(self):
        art = self.store(picture((40, 40), (5, 5, 30, 30)), False)
        self.manifest(assets=[{"key": "cannon", "level": level, "animation": None, "still": art} for level in (1, 2)], representatives=[])
        result = self.build(only={"cannon:2"})
        self.assertEqual([(item["key"], item["level"]) for item in result["assets"]], [("cannon", 2)])
        self.assertNotIn("representatives", result)
        with self.assertRaisesRegex(ValueError, "no art for: cannon:9"):
            stills.build(self.package, self.root / "again", only={"cannon:9"})

    def test_rejects_changed_files_and_output_inside_the_repository(self):
        art = self.store(picture((40, 40), (5, 5, 30, 30)), False)
        self.manifest(assets=[{"key": "cannon", "level": 1, "animation": None, "still": art}])
        with self.assertRaisesRegex(ValueError, "outside the public repository"):
            stills.build(self.package, stills.PROJECT / "ops" / "weights" / "art-output")
        (self.package / art["url"].lstrip("/")).write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "does not match its hash"):
            self.build()


if __name__ == "__main__":
    unittest.main()
