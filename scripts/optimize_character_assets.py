#!/usr/bin/env python3
"""压缩角色头像、封面与官方时装图，减少随包资源体积。"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path

from PIL import Image, ImageOps


ROOT = Path(__file__).resolve().parents[1]
IMAGES_DIR = ROOT / "resources" / "images"
GAMES_DIR = ROOT / "resources" / "games"

IMAGE_EXTS = (".png", ".jpg", ".jpeg", ".webp")
COVER_STEMS = {"_cover", "avatar", "gbicon"}
PORTRAIT_STEMS = {"portrait", "_portrait"}

QUALITY = 82
METHOD = 6
COVER_MAX = 512
PORTRAIT_MAX_HEIGHT = 1200
SKIN_MAX = 512


def load_image(path: Path) -> Image.Image:
    with Image.open(path) as source:
        source.load()
        image = ImageOps.exif_transpose(source)
        if image.mode in ("P", "LA", "PA"):
            image = image.convert("RGBA")
        elif image.mode not in ("RGB", "RGBA"):
            image = image.convert("RGBA" if "A" in image.getbands() else "RGB")
        return image.copy()


def fit_image(
    image: Image.Image,
    *,
    max_side: int | None = None,
    max_height: int | None = None,
) -> Image.Image:
    ratio = 1.0
    if max_side:
        ratio = min(ratio, max_side / max(image.size))
    if max_height:
        ratio = min(ratio, max_height / image.height)
    if ratio >= 1:
        return image
    return image.resize(
        (max(1, round(image.width * ratio)), max(1, round(image.height * ratio))),
        Image.Resampling.LANCZOS,
    )


def write_webp(image: Image.Image, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    temp = target.with_name(target.name + ".tmp")
    image.save(temp, "WEBP", quality=QUALITY, method=METHOD)
    os.replace(temp, target)


def is_within(path: Path, *, max_side: int | None, max_height: int | None) -> bool:
    try:
        with Image.open(path) as image:
            width, height = image.size
    except Exception:
        return False
    if max_side and max(width, height) > max_side:
        return False
    if max_height and height > max_height:
        return False
    return True


def optimize_avatars(force: bool) -> tuple[int, int, int]:
    count = before = after = 0
    for char_dir in sorted(path for path in IMAGES_DIR.glob("*/*") if path.is_dir()):
        for stem in ("_cover", "avatar", "gbicon", "portrait", "_portrait"):
            candidates = [
                char_dir / f"{stem}{ext}"
                for ext in IMAGE_EXTS
                if (char_dir / f"{stem}{ext}").exists()
            ]
            if not candidates:
                continue

            target = char_dir / f"{stem}.webp"
            source = next(
                (path for path in candidates if path.suffix.lower() != ".webp"),
                candidates[0],
            )
            max_side = COVER_MAX if stem in COVER_STEMS else None
            max_height = PORTRAIT_MAX_HEIGHT if stem in PORTRAIT_STEMS else None

            if (
                not force
                and source == target
                and candidates == [target]
                and is_within(target, max_side=max_side, max_height=max_height)
            ):
                continue

            before += sum(path.stat().st_size for path in candidates)
            image = load_image(source)
            image = fit_image(image, max_side=max_side, max_height=max_height)
            write_webp(image, target)
            after += target.stat().st_size
            count += 1

            for path in candidates:
                if path != target and path.exists():
                    path.unlink()

    return count, before, after


def optimize_skins(force: bool) -> tuple[int, int, int]:
    count = before = after = 0
    for catalog_path in sorted(GAMES_DIR.glob("*/character-skins/catalog.json")):
        data = json.loads(catalog_path.read_text(encoding="utf-8"))
        changed = False
        cache: dict[Path, dict[str, object]] = {}

        for character in data.get("characters", []):
            for skin in character.get("skins", []):
                relative = str(skin.get("image") or "").strip()
                if not relative:
                    continue
                source = (catalog_path.parent / relative).resolve()
                if not source.exists():
                    print(f"[optimize] 跳过缺失图片: {source}")
                    continue

                target = source if source.suffix.lower() == ".webp" else source.with_suffix(".webp")
                metadata = cache.get(source)
                if metadata is None:
                    if (
                        not force
                        and source == target
                        and is_within(target, max_side=SKIN_MAX, max_height=None)
                    ):
                        image_bytes = target.read_bytes()
                        with Image.open(target) as image:
                            width, height = image.size
                        metadata = {
                            "path": target,
                            "width": width,
                            "height": height,
                            "bytes": len(image_bytes),
                            "sha256": hashlib.sha256(image_bytes).hexdigest(),
                        }
                    else:
                        before += source.stat().st_size
                        image = load_image(source)
                        image = fit_image(image, max_side=SKIN_MAX)
                        write_webp(image, target)
                        if source != target and source.exists():
                            source.unlink()
                        image_bytes = target.read_bytes()
                        metadata = {
                            "path": target,
                            "width": image.width,
                            "height": image.height,
                            "bytes": len(image_bytes),
                            "sha256": hashlib.sha256(image_bytes).hexdigest(),
                        }
                        after += len(image_bytes)
                        count += 1
                    cache[source] = metadata

                image_path = str(metadata["path"].relative_to(catalog_path.parent)).replace(os.sep, "/")
                values = {
                    "image": image_path,
                    "imageWidth": metadata["width"],
                    "imageHeight": metadata["height"],
                    "imageBytes": metadata["bytes"],
                    "imageSha256": metadata["sha256"],
                }
                for key, value in values.items():
                    if skin.get(key) != value:
                        skin[key] = value
                        changed = True

        if changed:
            catalog_path.write_text(
                json.dumps(data, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )

    return count, before, after


def main() -> None:
    parser = argparse.ArgumentParser(description="压缩角色头像、封面与官方时装图")
    parser.add_argument(
        "--force",
        action="store_true",
        help="重新压缩已经是 WebP 的文件；默认会跳过符合尺寸限制的 WebP",
    )
    args = parser.parse_args()

    avatar_count, avatar_before, avatar_after = optimize_avatars(args.force)
    skin_count, skin_before, skin_after = optimize_skins(args.force)

    print(
        f"[optimize] 角色图 {avatar_count} 个: "
        f"{avatar_before / 1048576:.2f} MiB -> {avatar_after / 1048576:.2f} MiB"
    )
    print(
        f"[optimize] 时装图 {skin_count} 个: "
        f"{skin_before / 1048576:.2f} MiB -> {skin_after / 1048576:.2f} MiB"
    )


if __name__ == "__main__":
    main()
