#!/usr/bin/env python3
"""维护者用：把 skill 打成安装包，放到 downloads/。用法：python3 tools/package.py（或 npm run package）

生成两个文件：
  downloads/life-planner-skill.zip  整个 skill（解压得到 life-planner/ 文件夹），手动安装、上传到 ChatGPT / Claude 网页版用
  downloads/planner.html            空白网页，给没有 skill 功能的 AI 用户下载
内容不变时重新打包得到的 zip 字节完全相同（固定时间戳、固定顺序），不会产生无意义的改动。
"""
import pathlib
import shutil
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
SKILL = ROOT / 'skills' / 'life-planner'
OUT = ROOT / 'downloads'
SKIP = {'.DS_Store', '__pycache__', 'Thumbs.db'}
STAMP = (2026, 1, 1, 0, 0, 0)


def skill_files():
    for p in sorted(SKILL.rglob('*')):
        rel = p.relative_to(SKILL)
        if p.is_file() and not any(part in SKIP for part in rel.parts) and p.suffix != '.pyc':
            yield p, rel.as_posix()


def main():
    if not (SKILL / 'SKILL.md').exists():
        raise SystemExit('找不到 skills/life-planner/SKILL.md')
    OUT.mkdir(exist_ok=True)
    target = OUT / 'life-planner-skill.zip'
    tmp = OUT / 'life-planner-skill.zip.tmp'
    count = 0
    with zipfile.ZipFile(tmp, 'w', zipfile.ZIP_DEFLATED) as z:
        for path, rel in skill_files():
            info = zipfile.ZipInfo('life-planner/' + rel, date_time=STAMP)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = (0o755 if path.suffix in ('.cjs', '.py') else 0o644) << 16
            z.writestr(info, path.read_bytes())
            count += 1
    tmp.replace(target)
    shutil.copyfile(SKILL / 'assets' / 'planner.html', OUT / 'planner.html')
    print('已生成 %s（%d 个文件，%d KB）' % (target.relative_to(ROOT), count, round(target.stat().st_size / 1024)))
    print('已生成 %s' % (OUT / 'planner.html').relative_to(ROOT))


if __name__ == '__main__':
    main()
