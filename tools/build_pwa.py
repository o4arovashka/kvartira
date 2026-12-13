#!/usr/bin/env python3
"""Собирает планировщик как PWA-сайт: открывается по ссылке в любом браузере,
ставится на телефон «на главный экран» как приложение и работает офлайн.

    python3 build_pwa.py index.html OUT_DIR [--name "Квартира 1605-АМ — 3D-планировщик"] [--short "Квартира 3D"]

В OUT_DIR появятся: index.html (с встроенным three.js), manifest.webmanifest, sw.js,
иконки, .nojekyll и README.md с инструкцией по публикации. Рядом — OUT_DIR.zip.
Требует node/npm и Pillow.
"""
import argparse, importlib.util, json, os, shutil, time

from PIL import Image, ImageDraw, ImageOps

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("bs", os.path.join(HERE, "build_standalone.py"))
bs = importlib.util.module_from_spec(spec); spec.loader.exec_module(bs)


def icon(size, maskable=False):
    """Чёрный квадрат с жёлтым Г-образным планом квартиры (как в шапке приложения)."""
    S = size * 4
    im = Image.new("RGB", (S, S), "#141414")
    d = ImageDraw.Draw(im)
    pad = S * (0.24 if maskable else 0.16)
    w = S - 2 * pad
    k = w / 12
    X = lambda v: pad + v * k
    Y = lambda v: pad + (12 - v) * k
    # контур: нижний блок 12×6.5 + верхняя «спальня» справа
    d.rectangle([X(0), Y(6.6), X(12), Y(0)], fill="#ffe600")
    d.rectangle([X(7.2), Y(12), X(12), Y(6.6)], fill="#ffe600")
    lw = max(4, int(k * 0.42))
    ink = "#141414"
    for x0, y0, x1, y1 in [(4.2, 0, 4.2, 4.4), (7.6, 0, 7.6, 6.6), (4.2, 4.4, 7.6, 4.4), (7.2, 6.6, 12, 6.6), (9.6, 0, 9.6, 2.6)]:
        d.line([X(x0), Y(y0), X(x1), Y(y1)], fill=ink, width=lw)
    return ImageOps.mirror(im).resize((size, size), Image.LANCZOS)


HEAD = """<link rel="manifest" href="manifest.webmanifest">
<link rel="icon" type="image/png" href="icon-192.png">
<link rel="apple-touch-icon" href="apple-touch-icon.png">
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#1a1a19" media="(prefers-color-scheme: dark)">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="apple-mobile-web-app-title" content="{short}">
"""

REG = """<script>
if('serviceWorker' in navigator&&(location.protocol==='https:'||location.hostname==='localhost'||location.hostname==='127.0.0.1')){
 addEventListener('load',()=>navigator.serviceWorker.register('./sw.js').catch(()=>{}))}
</script>"""

SW = """/* офлайн-кэш планировщика; версия меняется при каждой сборке */
const C='planner-%(ver)s',ASSETS=['./','./index.html','./manifest.webmanifest','./icon-192.png','./icon-512.png','./apple-touch-icon.png'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(C).then(c=>c.addAll(ASSETS)).then(()=>self.skipWaiting()))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==C).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
self.addEventListener('fetch',e=>{const r=e.request;if(r.method!=='GET')return;
 if(r.mode==='navigate'){e.respondWith(fetch(r).then(res=>{const cp=res.clone();caches.open(C).then(c=>c.put('./index.html',cp));return res}).catch(()=>caches.match('./index.html')));return}
 e.respondWith(caches.match(r).then(hit=>hit||fetch(r).then(res=>{if(res.ok||res.type==='opaque'){const cp=res.clone();caches.open(C).then(c=>c.put(r,cp))}return res})))});
"""

README = """# {name}

Статический сайт (PWA). Открывается в любом браузере, ставится на телефон как приложение, работает без интернета.

## Публикация на GitHub Pages
1. github.com → New repository → имя, например `kvartira-3d`, Public → Create.
2. «uploading an existing file» → перетащить ВСЕ файлы этой папки (включая `.nojekyll`) → Commit.
3. Settings → Pages → Source: Deploy from a branch → Branch `main`, папка `/ (root)` → Save.
4. Через 1–2 минуты сайт доступен: `https://<логин>.github.io/kvartira-3d/`.

## Свой сервер (nginx / Caddy)
Скопировать папку, например в `/var/www/kvartira-3d`. Нужен HTTPS (без него не работает установка и офлайн).
Caddy: `kvartira.example.ru {{ root * /var/www/kvartira-3d; file_server }}`.
nginx: `location /kvartira-3d/ {{ alias /var/www/kvartira-3d/; }}` + `types {{ application/manifest+json webmanifest; }}`.

## Установка на телефон
- Android (Chrome): открыть ссылку → меню ⋮ → «Установить приложение» / «Добавить на главный экран».
- iPhone (Safari): открыть ссылку → «Поделиться» → «На экран „Домой“».

## Данные
Расстановка хранится в браузере устройства. Перенос между телефоном и компьютером — «Экспорт» → «Копировать» на одном, «Импорт» на другом.
Обновление: заменить файлы на хостинге — приложение подтянет новую версию при следующем открытии с интернетом.
"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("html"); ap.add_argument("out")
    ap.add_argument("--name", default="Квартира — 3D-планировщик")
    ap.add_argument("--short", default="Квартира 3D")
    ap.add_argument("--api", default="", help="URL API синхронизации (Yandex Cloud Function); без него — локальный режим")
    a = ap.parse_args()
    if os.path.isdir(a.out):
        shutil.rmtree(a.out)
    os.makedirs(a.out)
    html = bs.bundle(open(a.html, encoding="utf-8").read())
    head = HEAD.format(short=a.short)
    if a.api:
        head += "<script>window.KV_API=" + json.dumps(a.api) + "</script>\n"
    html = html.replace("</title>", "</title>\n" + head, 1)
    html = html.replace("</body>", REG + "\n</body>", 1)
    open(os.path.join(a.out, "index.html"), "w", encoding="utf-8").write(html)
    man = {"name": a.name, "short_name": a.short, "lang": "ru", "start_url": "./", "scope": "./", "display": "standalone",
           "orientation": "any", "background_color": "#e6e6e1", "theme_color": "#ffffff",
           "description": "3D-модель квартиры для планирования ремонта: мебель, покрытия, перегородки.",
           "icons": [{"src": "icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any"},
                     {"src": "icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any"},
                     {"src": "icon-maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable"}]}
    json.dump(man, open(os.path.join(a.out, "manifest.webmanifest"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    open(os.path.join(a.out, "sw.js"), "w", encoding="utf-8").write(SW % {"ver": time.strftime("%Y%m%d%H%M%S")})
    icon(192).save(os.path.join(a.out, "icon-192.png"))
    icon(512).save(os.path.join(a.out, "icon-512.png"))
    icon(512, True).save(os.path.join(a.out, "icon-maskable-512.png"))
    icon(180).save(os.path.join(a.out, "apple-touch-icon.png"))
    open(os.path.join(a.out, ".nojekyll"), "w").close()
    open(os.path.join(a.out, "README.md"), "w", encoding="utf-8").write(README.format(name=a.name))
    zp = shutil.make_archive(a.out.rstrip("/"), "zip", a.out)
    print(f"сайт: {a.out} ({len(html.encode()) // 1024} KB index.html), архив: {zp}")


if __name__ == "__main__":
    main()
