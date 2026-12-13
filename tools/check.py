#!/usr/bin/env python3
"""Автопроверка 3D-планировщика квартиры в headless-браузере.

Использование:
    python3 check.py path/to/index.html [--out DIR]

Что делает:
  1. Ставит three@0.170.0 через npm во временную папку (CDN из песочницы обычно недоступен).
  2. Копирует страницу, подменяя адреса CDN на локальные, и поднимает http-сервер.
  3. Открывает страницу в Chrome/Chromium (SwiftShader WebGL) и прогоняет сценарии:
     3D-вид, план, срез стен, фокус на первой комнате, перетаскивание предмета, R-поворот,
     отмена, добавление предмета, переключатель «Зеркально», перезагрузка (сохранение).
  4. Сохраняет скриншоты в --out и печатает ошибки консоли. Код выхода 1 при ошибках.
Требует: python-пакет playwright, node/npm, google-chrome или chromium от playwright.
"""
import argparse, asyncio, functools, http.server, os, re, shutil, subprocess, sys, tempfile, threading

THREE_VER = "0.170.0"


def prepare(html_path, work):
    nm = os.path.join(work, "node_modules", "three")
    if not os.path.isdir(nm):
        subprocess.run(["npm", "i", f"three@{THREE_VER}", "--silent", "--prefix", work], check=True)
    src = open(html_path, encoding="utf-8").read()
    src = re.sub(r"https://cdn\.jsdelivr\.net/npm/three@[\d.]+/", "/node_modules/three/", src)
    open(os.path.join(work, "index.html"), "w", encoding="utf-8").write(src)


def serve(work):
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *a): pass
    h = functools.partial(Quiet, directory=work)
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), h)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


PROJ = """([x,y,h])=>{const a=__app,V=a.cam.position.constructor,v=new V(x,h||0.01,-y);v.project(a.cam);
const r=document.querySelector('#view canvas').getBoundingClientRect();return [r.left+(v.x+1)/2*r.width,r.top+(1-v.y)/2*r.height]}"""


async def run(url, out):
    from playwright.async_api import async_playwright
    errs, report = [], []
    async with async_playwright() as p:
        exe = shutil.which("google-chrome") or shutil.which("chromium") or None
        b = await p.chromium.launch(executable_path=exe, args=["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"])
        pg = await b.new_page(viewport={"width": 1400, "height": 860})
        pg.on("pageerror", lambda e: errs.append(f"PAGEERROR: {e}"))
        pg.on("console", lambda m: m.type == "error" and "favicon" not in m.text and "404" not in m.text and errs.append(m.text))
        shot = lambda n: pg.screenshot(path=os.path.join(out, n))
        await pg.goto(url); await pg.wait_for_function("window.__app", timeout=30000); await pg.wait_for_timeout(700)
        await shot("01-3d.png")
        await pg.click("#vw [data-v=top]"); await pg.wait_for_timeout(900); await shot("02-plan.png")
        await pg.click("#cut [data-c=full]"); await pg.click('#vw [data-v="3d"]'); await pg.wait_for_timeout(900); await shot("03-3d-full.png")
        await pg.click("#cut [data-c=mid]")
        rid = await pg.evaluate("document.querySelector('[data-room]')?.dataset.room")
        if rid:
            await pg.click(f"[data-room='{rid}']"); await pg.wait_for_timeout(900); await shot("04-focus-room.png")
            report.append(f"фокус на комнате {rid}: ok")
            await pg.keyboard.press("Escape"); await pg.wait_for_timeout(800)
        items = await pg.evaluate("__app.S().items.map(i=>[i.id,i.x,i.y,i.rot,i.t])")
        report.append(f"предметов: {len(items)}")
        if items:
            big = [i for i in items if i[4] in ("sofa", "bed2", "bed1", "table")] or items
            iid, x0, y0, r0, _ = big[0]
            sx, sy = await pg.evaluate("(id)=>{const a=__app,g=a.itemObj.get(id),v=g.position.clone();v.y+=0.3;v.project(a.cam);const r=document.querySelector('#view canvas').getBoundingClientRect();return [r.left+(v.x+1)/2*r.width,r.top+(1-v.y)/2*r.height]}", iid)
            await pg.mouse.move(sx, sy); await pg.mouse.down()
            for k in range(8): await pg.mouse.move(sx + 6 * k, sy + 2 * k)
            await pg.mouse.up(); await pg.wait_for_timeout(300)
            x1, y1 = await pg.evaluate(f"(()=>{{const i=__app.S().items.find(i=>i.id=='{iid}');return [i.x,i.y]}})()")
            report.append(f"перетаскивание {iid}: ({x0},{y0}) → ({x1},{y1}) {'ok' if (x1, y1) != (x0, y0) else 'НЕ СДВИНУЛСЯ (возможно, перекрыт)'}")
            await pg.keyboard.press("r"); await pg.wait_for_timeout(200)
            await pg.keyboard.press("Control+z"); await pg.keyboard.press("Control+z"); await pg.wait_for_timeout(300)
            back = await pg.evaluate(f"(()=>{{const i=__app.S().items.find(i=>i.id=='{iid}');return [i.x,i.y,i.rot]}})()")
            report.append(f"отмена: {'ok' if back == [x0, y0, r0] else 'ОШИБКА ' + str(back)}")
        if await pg.query_selector("#bLink"):
            await pg.click("#bLink"); await pg.wait_for_timeout(200)
            await pg.fill("#lu", "https://example.com/catalog/divany/divan-test-200x95x85/")
            await pg.fill("#lp", "45990"); await pg.wait_for_timeout(150)
            dims = await pg.evaluate("['lw','ld','lh','ls'].map(i=>document.getElementById(i).value)")
            await pg.click(".lk2"); await pg.wait_for_timeout(300)
            px, py = await pg.evaluate(PROJ, [await pg.evaluate("__app.controls.target.x"), await pg.evaluate("-__app.controls.target.z"), 0.01])
            await pg.mouse.move(px, py); await pg.mouse.click(px, py); await pg.wait_for_timeout(400)
            it = await pg.evaluate("__app.S().items.at(-1)")
            ok = it.get("url", "").startswith("https://example.com") and abs(it["w"] - 2) < 1e-6 and it.get("price") == 45990
            report.append(f"вещь по ссылке: габариты {dims} → {'ok' if ok else 'ОШИБКА ' + str(it)}")
            await shot("05a-link-item.png")
        await pg.click("[data-add=sofa]"); await pg.wait_for_timeout(300)
        report.append(f"добавление: {'ok' if await pg.evaluate('__app.S().items.at(-1).t') == 'sofa' else 'ОШИБКА'}")
        m0 = await pg.evaluate("__app.S().mir")
        await pg.click("#tMir"); await pg.wait_for_timeout(900); await shot("05-mirror-toggled.png")
        m1 = await pg.evaluate("__app.S().mir")
        report.append(f"зеркало: {m0} → {m1} {'ok' if m0 != m1 else 'ОШИБКА'}")
        n = await pg.evaluate("__app.S().items.length")
        await pg.reload(); await pg.wait_for_function("window.__app"); await pg.wait_for_timeout(500)
        report.append(f"сохранение после перезагрузки: {'ok' if await pg.evaluate('__app.S().items.length') == n else 'ОШИБКА'}")
        await pg.set_viewport_size({"width": 390, "height": 844}); await pg.wait_for_timeout(600); await shot("06-mobile.png")
        await b.close()
    return report, errs


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("html")
    ap.add_argument("--out", default="planner-check")
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    work = os.path.join(tempfile.gettempdir(), "planner-check-work")
    os.makedirs(work, exist_ok=True)
    prepare(os.path.abspath(a.html), work)
    srv = serve(work)
    url = f"http://127.0.0.1:{srv.server_address[1]}/index.html"
    report, errs = asyncio.run(run(url, os.path.abspath(a.out)))
    srv.shutdown()
    print("\n".join(report))
    print(f"скриншоты: {os.path.abspath(a.out)}")
    if errs:
        print("ОШИБКИ КОНСОЛИ:\n" + "\n".join(errs[:30]))
        sys.exit(1)
    print("ошибок консоли нет")


if __name__ == "__main__":
    main()
