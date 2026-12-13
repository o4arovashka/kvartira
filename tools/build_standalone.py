#!/usr/bin/env python3
"""Собирает автономную версию планировщика: three.js встраивается в HTML,
файл открывается двойным кликом в любом браузере без Claude и без интернета.

    python3 build_standalone.py index.html "Квартира 3D.html"

Требует node/npm (ставит three@0.170.0 и esbuild во временную папку).
"""
import os, re, subprocess, sys, tempfile

PAT = re.compile(r'<script type="importmap">.*?</script>\s*<script type="module">(.*?)</script>', re.S)


def bundle(html: str) -> str:
    """Возвращает HTML, в котором importmap + module script заменены одним встроенным скриптом."""
    work = os.path.join(tempfile.gettempdir(), "planner-standalone")
    os.makedirs(work, exist_ok=True)
    if not os.path.isdir(os.path.join(work, "node_modules", "esbuild")):
        subprocess.run(["npm", "i", "three@0.170.0", "esbuild@0.24.0", "--silent", "--prefix", work], check=True)
    m = PAT.search(html)
    if not m:
        raise SystemExit("не найден блок importmap + module script")
    open(os.path.join(work, "src.js"), "w", encoding="utf-8").write(m.group(1))
    subprocess.run([os.path.join(work, "node_modules", ".bin", "esbuild"), "src.js", "--bundle", "--format=iife", "--minify",
                    "--target=es2020", "--outfile=out.js", "--log-level=warning"], cwd=work, check=True)
    js = open(os.path.join(work, "out.js"), encoding="utf-8").read().replace("</script", "<\\/script")
    return html[:m.start()] + "<script>\n" + js + "\n</script>" + html[m.end():]


if __name__ == "__main__":
    src, dst = sys.argv[1], sys.argv[2]
    out = bundle(open(src, encoding="utf-8").read())
    open(dst, "w", encoding="utf-8").write(out)
    print(f"{dst}: {len(out.encode()) // 1024} KB, внешних зависимостей нет (кроме шрифта Google Fonts — без сети будет системный)")
