# Квартира 3D — планировщик ремонта

3D-модель квартиры в браузере: расстановка мебели (в том числе «вещь по ссылке» с габаритами),
покрытия пола с расчётом, перепланировка, мобильный интерфейс, установка на телефон (PWA), офлайн.
Каждый пользователь входит под своим **логином и паролем** и видит все свои квартиры (их может быть несколько);
проекты синхронизируются между его устройствами, проекты разных людей изолированы. Квартиры прошлой версии
(название + PIN) открываются по PIN и подключаются к аккаунту один раз.

## Архитектура
| Часть | Где | Что |
|---|---|---|
| Сайт (PWA) | GitHub Pages | `app/index.html` → `tools/build_pwa.py` встраивает three.js, манифест, service worker |
| API | Yandex Cloud Functions (nodejs18) | `api/src/index.js` — один POST-эндпоинт `{action,…}` |
| Данные | YDB serverless (Document API) | таблица `projects`: id, name, PIN-хеш (scrypt), версия, JSON проекта |

Доступ: токен аккаунта = HMAC(APP_SECRET, user:uid:passHash) — смена пароля отзывает все устройства; у старых проектов — HMAC(id:pinHash).
5 неверных паролей/PIN → пауза 1 мин … 1 ч. Пароли и PIN — scrypt с солью.
Синхронизация: офлайн-первая (localStorage), отправка через 1,2 с после изменения, опрос раз в 20 с и при возврате на вкладку,
конфликт версий → выбор «взять с сервера / оставить мою».

## Деплой
Push в `main` → GitHub Actions (`.github/workflows/deploy.yml`): тесты API → деплой функции через `yc` → smoke-тест → сборка и публикация сайта.
Секреты репозитория: `YC_SA_JSON_CREDENTIALS`, `YC_FOLDER_ID`, `YDB_DOCAPI_ENDPOINT`, `YDB_ACCESS_KEY_ID`, `YDB_SECRET_ACCESS_KEY`, `APP_SECRET`, `ADMIN_PASSWORD` (пароль администратора: настройка вида сайта для всех).
Без них сайт публикуется в локальном режиме (без синхронизации).

## Локальная разработка
```bash
cd api && npm ci && npm test            # тесты API на памяти
node dev-server.js 8787                 # API на http://localhost:8787 (память процесса)
python3 tools/build_pwa.py app/index.html _site --api http://localhost:8787/
python3 -m http.server -d _site 8080    # сайт на http://localhost:8080
python3 tools/check.py app/index.html   # автопроверка интерфейса (playwright)
```

## Новая планировка
Шаблоны — в `app/index.html` (`TEMPLATES`, блок PROJECT DATA). Свой план можно загрузить файлом JSON при создании квартиры:
`{"geo":{"walls":[…],"rooms":[…],"slabs":[…],"cx":…,"cy":…,"mw":…},"floors":{…},"items":[…]}` — формат описан в навыке apartment-3d-planner (`references/data-format.md`).
