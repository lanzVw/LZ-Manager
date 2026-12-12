#!/usr/bin/env python3
"""检查角色素材的格式、尺寸与体积，防止把大图重新提交进 Git。"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

try:
    from PIL import Image
except ImportError:
    Image = None


ROOT = Path(__file__).resolve().parents[1]
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp"}
COVER_STEMS = {"_cover", "avatar", "gbicon"}
PORTRAIT_STEMS = {"portrait", "_portrait"}

MAX_FILE_BYTES = 512 * 1024
MAX_COVER_SIDE = 512
MAX_SKIN_SIDE = 512
MAX_PORTRAIT_WIDTH = 2000
MAX_PORTRAIT_HEIGHT = 1200

TOTAL_WARN_BYTES = 20 * 1024 * 1024
TOTAL_MAX_BYTES = 32 * 1024 * 1024


def iter_assets(root: Path):
    for relative in ("resources/images", "resources/games"):
        base = root / relative
        if not base.exists():
            continue
        for path in base.rglob("*"):
            if path.is_file() and path.suffix.lower() in IMAGE_EXTS:
                yield path


def classify(path: Path, root: Path) -> tuple[str, int, int]:
    parts = path.relative_to(root).parts
    stem = path.stem.lower()

    if len(parts) >= 4 and parts[0] == "resources" and parts[1] == "images":
        if stem in PORTRAIT_STEMS:
            return ("立绘", MAX_PORTRAIT_WIDTH, MAX_PORTRAIT_HEIGHT)
        if stem in COVER_STEMS:
            return ("头像/封面", MAX_COVER_SIDE, MAX_COVER_SIDE)

    if len(parts) >= 5 and parts[0] == "resources" and parts[1] == "games":
        if stem in PORTRAIT_STEMS:
            return ("立绘", MAX_PORTRAIT_WIDTH, MAX_PORTRAIT_HEIGHT)
        return ("时装图", MAX_SKIN_SIDE, MAX_SKIN_SIDE)

    return ("角色素材", MAX_COVER_SIDE, MAX_COVER_SIDE)


def check_assets(root: Path) -> int:
    if Image is None:
        print("[assets] 缺少 Pillow：请先安装 python -m pip install Pillow")
        return 2

    errors: list[str] = []
    warnings: list[str] = []
    total_bytes = 0
    count = 0

    for path in sorted(iter_assets(root)):
        count += 1
        relative = path.relative_to(root).as_posix()
        size = path.stat().st_size
        total_bytes += size
        category, max_width, max_height = classify(path, root)

        if path.suffix.lower() != ".webp":
            errors.append(f"{relative}: 必须是 WebP，当前扩展名为 {path.suffix or '无'}")
            continue

        try:
            with Image.open(path) as image:
                width, height = image.size
                image_format = (image.format or "").upper()
        except Exception as error:  # noqa: BLE001
            errors.append(f"{relative}: 无法读取图片：{error}")
            continue

        if image_format != "WEBP":
            errors.append(f"{relative}: 文件内容是 {image_format or '未知格式'}，不是 WebP")

        if size > MAX_FILE_BYTES:
            errors.append(
                f"{relative}: 单文件 {size / 1024:.0f} KiB，超过上限 {MAX_FILE_BYTES / 1024:.0f} KiB"
            )

        if width > max_width or height > max_height:
            errors.append(
                f"{relative}: {category}尺寸 {width}×{height}，超过上限 {max_width}×{max_height}"
            )

    if total_bytes > TOTAL_MAX_BYTES:
        errors.append(
            f"角色素材合计 {total_bytes / 1048576:.2f} MiB，超过硬上限 "
            f"{TOTAL_MAX_BYTES / 1048576:.0f} MiB"
        )
    elif total_bytes > TOTAL_WARN_BYTES:
        warnings.append(
            f"角色素材合计 {total_bytes / 1048576:.2f} MiB，已超过提醒阈值 "
            f"{TOTAL_WARN_BYTES / 1048576:.0f} MiB"
        )

    for message in warnings:
        print(f"[assets] WARN {message}")
    for message in errors:
        print(f"[assets] ERROR {message}")

    print(
        f"[assets] 扫描 {count} 个文件，合计 {total_bytes / 1048576:.2f} MiB"
    )
    if errors:
        print(f"[assets] FAIL：{len(errors)} 个问题")
        return 1

    print("[assets] OK" + (f"（{len(warnings)} 条 warning）" if warnings else ""))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="检查角色素材格式、尺寸与体积")
    parser.add_argument(
        "--root",
        type=Path,
        default=ROOT,
        help="仓库根目录，默认使用脚本所在仓库",
    )
    args = parser.parse_args()
    root = args.root.resolve()
    if not root.exists():
        print(f"[assets] 目录不存在：{root}")
        return 2
    return check_assets(root)


if __name__ == "__main__":
    sys.exit(main())
