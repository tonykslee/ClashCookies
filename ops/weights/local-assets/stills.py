#!/usr/bin/env python3
"""Add still images and measured drawing bounds to an external Weight Lab art package.

Reads a package made by public-package.mjs and writes a new one beside it. Original files are copied
unchanged. Every record without a still gets one WebP frame of its own animation, so visitors who prefer
reduced motion see the item instead of its initials. A supplied still whose shape differs from the
animation is replaced the same way, because both have to share one set of bounds. The output never goes into the repository.

Needs Pillow with AVIF support (11.3 or newer).
"""
import argparse
import hashlib
import json
import os
import shutil
import tempfile
from concurrent.futures import ProcessPoolExecutor
from io import BytesIO
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[3]
ASSETS = Path("assets") / "weight-lab"
SAMPLES = 10
SOLID = 190  # Alpha above this is the drawing itself; below it is shadow or glow.
STILL_SIZE = 480


def outside_project(path, label):
    """Keep owner artwork out of the public repository tree."""
    path = Path(path).resolve()
    if path == PROJECT or path.is_relative_to(PROJECT):
        raise ValueError(f"{label} must be outside the public repository tree")
    return path


def area(box):
    """Return the area of one bounding box."""
    return (box[2] - box[0]) * (box[3] - box[1])


def measure(path):
    """Return the frame bounds over the whole animation, plus one representative frame as WebP bytes."""
    from PIL import Image

    with Image.open(path) as image:
        width, height = image.size
        frames = getattr(image, "n_frames", 1)
        union, best, best_area = None, None, 0
        for index in sorted({round(step * (frames - 1) / (SAMPLES - 1)) for step in range(SAMPLES)}):
            image.seek(index)
            frame = image.convert("RGBA")
            box = frame.getchannel("A").point(lambda value: 255 if value > SOLID else 0).getbbox()
            if box is None:
                continue
            union = box if union is None else (min(union[0], box[0]), min(union[1], box[1]), max(union[2], box[2]), max(union[3], box[3]))
            # The first frame wins unless a later one shows clearly more of the item.
            if best is None or area(box) > best_area * 1.08:
                best, best_area = frame, area(box)
        if best is None:
            image.seek(0)
            best, union = image.convert("RGBA"), (0, 0, width, height)
        scale = min(1, STILL_SIZE / max(width, height))
        if scale < 1:
            best = best.resize((round(width * scale), round(height * scale)), Image.LANCZOS)
        still = BytesIO()
        best.save(still, "WEBP", quality=84, method=6)
    left, top, right, bottom = union
    bounds = [round(left / width, 4), round(top / height, 4), round((right - left) / width, 4), round((bottom - top) / height, 4)]
    return {"width": width, "height": height, "bounds": bounds}, still.getvalue()


def read_asset(package, descriptor):
    """Resolve one packaged file and reject anything that does not match its hash."""
    name = f"{descriptor['sha256']}{Path(descriptor['url']).suffix}"
    if descriptor["url"] != f"/{ASSETS.as_posix()}/{name}":
        raise ValueError(f"unexpected asset route: {descriptor['url']}")
    path = package / ASSETS / name
    if hashlib.sha256(path.read_bytes()).hexdigest() != descriptor["sha256"]:
        raise ValueError(f"packaged asset does not match its hash: {name}")
    return path


def same_shape(path, frame):
    """Report whether a supplied still can share the bounds measured on the animation."""
    from PIL import Image

    with Image.open(path) as image:
        return abs(image.width / image.height - frame["width"] / frame["height"]) < 0.01


def build(package, output, only=None):
    """Write a new package with a still and frame for every kept record."""
    package = Path(package).resolve(strict=True)
    output = outside_project(output, "output")
    if output.exists():
        raise ValueError("output already exists; choose a fresh directory")
    manifest = json.loads((package / ASSETS / "manifest.json").read_text(encoding="utf-8"))
    if manifest.get("schema") != "weight-lab-public-assets/v1":
        raise ValueError("unsupported public asset package schema")
    if only is not None:
        manifest["assets"] = [item for item in manifest["assets"] if f"{item['key']}:{item['level']}" in only]
        manifest.pop("representatives", None)
        manifest.pop("buildings", None)
        missing = only - {f"{item['key']}:{item['level']}" for item in manifest["assets"]}
        if missing:
            raise ValueError(f"package has no art for: {', '.join(sorted(missing))}")
    records = [*manifest["assets"], *manifest.get("representatives", []), *manifest.get("buildings", [])]
    sources = {}
    for record in records:
        for descriptor in (record.get("animation"), record.get("still")):
            if descriptor:
                sources[descriptor["sha256"]] = read_asset(package, descriptor)
    shown = lambda record: (record.get("animation") or record["still"])["sha256"]
    wanted = sorted({shown(record) for record in records})
    output.parent.mkdir(parents=True, exist_ok=True)
    stage = Path(tempfile.mkdtemp(prefix=".weight-stills-", dir=output.parent))
    try:
        target = stage / ASSETS
        target.mkdir(parents=True)
        with ProcessPoolExecutor() as pool:
            measured = dict(zip(wanted, pool.map(measure, [sources[digest] for digest in wanted])))
        added = 0
        for record in records:
            frame, still = measured[shown(record)]
            record["frame"] = frame
            if record.get("still") and same_shape(sources[record["still"]["sha256"]], frame):
                continue
            digest = hashlib.sha256(still).hexdigest()
            (target / f"{digest}.webp").write_bytes(still)
            record["still"] = {"url": f"/{ASSETS.as_posix()}/{digest}.webp", "mediaType": "image/webp", "sha256": digest, "bytes": len(still), "animated": False}
            added += 1
        kept = {descriptor["sha256"] for record in records for descriptor in (record.get("animation"), record["still"]) if descriptor}
        for digest, path in sources.items():
            if digest in kept:
                shutil.copyfile(path, target / path.name)
        (target / "manifest.json").write_bytes((json.dumps(manifest, indent=2) + "\n").encode())
        files = sorted(target.iterdir())
        sums = [f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {(ASSETS / path.name).as_posix()}" for path in files]
        (stage / "SHA256SUMS").write_bytes(("\n".join(sums) + "\n").encode())
        os.chmod(stage, 0o755)
        os.rename(stage, output)
    except BaseException:
        shutil.rmtree(stage, ignore_errors=True)
        raise
    return {"records": len(records), "stillsAdded": added, "files": len(files), "bytes": sum(path.stat().st_size for path in (output / ASSETS).iterdir())}


def main():
    """Run from the command line."""
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--package", required=True, help="package directory made by public-package.mjs")
    parser.add_argument("--out", required=True, help="new directory outside the repository")
    parser.add_argument("--only", help="comma-separated key:level list, used for the small homepage package")
    options = parser.parse_args()
    print(json.dumps(build(options.package, options.out, set(options.only.split(",")) if options.only else None)))


if __name__ == "__main__":
    main()
