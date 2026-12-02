# Настройка GitHub для лаунчера EscB Client

Пошаговая шпаргалка по публикации конфига, архива сборки и баннера, а также по вставке
ссылок в код перед финальной сборкой.

## 0. Переименование и путь к данным

- Заголовок окна и отображаемое имя приложения: **EscB Client**.
- Сборка производится как `EscBClient.exe` (`AssemblyName` в `EscapeBook.csproj`).
- Папка данных игрока осталась прежней: `%APPDATA%\.escapebook` (не изменилась, ничего
  дополнительно настраивать не нужно).

## 1. Создайте репозиторий

Создайте публичный репозиторий на GitHub, например:

```
https://github.com/ВАШ_АККАУНТ/escapebook-launcher
```

## 2. Загрузите config.json

Положите файл `config.json` в корне репозитория (ветка `main`).

Пример структуры:

```json
{
  "jvm_preset_version": 1,
  "default_jvm_args": "-XX:+UnlockExperimentalVMOptions ...",
  "discord_webhook_url": "",
  "banner_url": "https://raw.githubusercontent.com/ВАШ_АККАУНТ/escapebook-launcher/main/assets/banner.png",
  "banner_hash": "SHA-256 баннера",
  "builds": [
    {
      "id": "season2",
      "name": "Сезон 2 — Актуальный",
      "mc_version": "1.21.1",
      "version": "1.0.0",
      "client_zip_url": "https://github.com/ВАШ_АККАУНТ/escapebook-launcher/releases/download/v1.0.0/season2.zip"
    }
  ],
  "secret_builds": [
    {
      "code": "SECRET2024",
      "build": {
        "id": "secret_season",
        "name": "Секретный сезон",
        "mc_version": "1.21.1",
        "version": "1.0.0",
        "client_zip_url": "https://github.com/ВАШ_АККАУНТ/escapebook-launcher/releases/download/v1.0.0/secret.zip"
      }
    }
  ],
  "optional_mods": [
    {
      "name": "Шейдеры (Iris + Sodium)",
      "description": "Улучшают графику и повышают FPS.",
      "file_prefixes": ["iris-", "oculus-", "sodium-"],
      "enabled_by_default": true
    },
    {
      "name": "Voxy + аддоны",
      "description": "Пакет оптимизации и визуальных улучшений.",
      "file_prefixes": ["voxy-", "voxyaddons-"],
      "enabled_by_default": true
    },
    {
      "name": "Дополнительные визуальные аддоны",
      "description": "Дополнительная графика, могут снижать FPS.",
      "file_prefixes": ["extra-visual-", "fancy-"],
      "enabled_by_default": false
    },
    {
      "name": "JourneyMap",
      "description": "Карта мира и миникарта.",
      "file_prefixes": ["journeymap-"],
      "enabled_by_default": true,
      "group": "map_mods"
    },
    {
      "name": "Xaero's Minimap",
      "description": "Альтернативная миникарта и карта мира.",
      "file_prefixes": ["XaerosMinimap_", "XaerosWorldMap_"],
      "enabled_by_default": false,
      "group": "map_mods"
    }
  ]
}
```

## 3. Поле `enabled_by_default` (новое)

Каждый элемент `optional_mods` теперь содержит булево поле `enabled_by_default`:

- `true` — мод включается по умолчанию (файлы **без** `.disabled`).
- `false` — мод выключен по умолчанию (файлы получают суффикс `.disabled`).

Лаウンчер применяет эти значения:
- при первом создании инстанса сборки (автоматически, по скачивании архива);
- при нажатии кнопки **«Сбросить по умолчанию»** во вкладке «Оптимизация и визуал» настроек.

Игрок всё ещё может вручную включить/выключить обычный мод переключателем; состояние
сохраняется между обновлениями сборки. Для модов с `group` действует выбор одного
варианта из группы (см. раздел 3.1).

## 3.1. Группы модов (`group`)

Необязательное поле `group` в `optional_mods` делает моды взаимоисключающими: игрок
может выбрать только один мод из группы. В интерфейсе такие моды показываются
радиокнопками вместо переключателей.

```json
{
  "name": "JourneyMap",
  "description": "Карта мира и миникарта.",
  "file_prefixes": ["journeymap-"],
  "enabled_by_default": true,
  "group": "map_mods"
},
{
  "name": "Xaero's Minimap",
  "description": "Альтернативная миникарта и карта мира.",
  "file_prefixes": ["XaerosMinimap_", "XaerosWorldMap_"],
  "enabled_by_default": false,
  "group": "map_mods"
}
```

- Моды с одинаковым `group` (без учёта регистра) образуют одну группу.
- При выборе одного мода остальные моды группы автоматически выключаются: их файлы
  получают суффикс `.disabled`.
- Моды без `group` остаются обычными независимыми переключателями.
- В каждой группе задавайте `enabled_by_default: true` только у одного мода.
- Текущий выбор сохраняется в `optionalModStates` в `user_settings.json` и
  учитывается при следующем обновлении сборки.
- Группа из одного мода отображается как обычный переключатель.

## 3.2. Секретные сборки (`secret_builds`)

Массив `secret_builds` добавляет сборки, которые **не видны** в выпадающем списке по
умолчанию. Игрок активирует их, набрав код на главном окне лаунчера — отдельного поля
ввода для этого нет.

```json
"secret_builds": [
  {
    "code": "SECRET2024",
    "build": {
      "id": "secret_season",
      "name": "Секретный сезон",
      "mc_version": "1.21.1",
      "version": "1.0.0",
      "client_zip_url": "https://github.com/ВАШ_АККАУНТ/escapebook-launcher/releases/download/v1.0.0/secret.zip"
    }
  }
]
```

- `code` должен состоять только из латинских букв и цифр; регистр не важен.
- `build` использует ту же структуру, что и элементы массива `builds`, включая
  обязательные `id` и `mc_version`.
- После ввода правильного кода сборка добавляется в список и сразу выбирается.
- Выбор сохраняется в `user_settings.json` (`selectedBuildId`), но сама сборка
  остаётся скрытой до повторного ввода кода в новой сессии лаунчера.
- Коды в массиве не должны повторяться; при повторе используется первая запись.
- Код распознаётся при вводе с клавиатуры в любом месте главного окна, включая
  поле никнейма. Символы кода при этом также попадут в никнейм — при необходимости
  очистите поле и введите ник заново.

## 4. Получите прямую ссылку на config.json (Raw)

1. Откройте загруженный `config.json` на GitHub.
2. Нажмите кнопку **Raw**.
3. Скопируйте адрес из строки браузера. Он будет выглядеть так:

```
https://raw.githubusercontent.com/ВАШ_АККАУНТ/escapebook-launcher/main/config.json
```

4. В коде лаунчера (`Services/ConfigService.cs`) замените заглушку:

```csharp
public const string CONFIG_URL =
    "https://raw.githubusercontent.com/ВАШ_АККАУНТ/escapebook-launcher/main/config.json";
```

## 5. Подготовьте архив сборки (client.zip)

Архив должен содержать файлы клиента (mods, config, resourcepacks и т.д.). Можно Pack'овать
с одной общей папкой в корне архива — лаунчер автоматически срежет её при распаковке.

Загрузите архив в **GitHub Releases**:

1. Перейдите в репозиторий → **Releases** → **Create a new release**.
2. Тег: `v1.0.0`, название: `Сезон 2 v1.0.0`.
3. Прикрепите файл `season2.zip`.
4. Опубликуйте релиз.

## 6. Получите прямую ссылку на архив

После публикации релиза скопируйте ссылку на загруженный `.zip`. Она выглядит так:

```
https://github.com/ВАШ_АККАУНТ/escapebook-launcher/releases/download/v1.0.0/season2.zip
```

Вставьте её в поле `client_zip_url` нужной сборки в `config.json`.

В выпадающем списке лаунчера показывается **только название сборки** (`name`) —
номера версий, теги релиза и `mc_version` рядом с ним больше не выводятся.

Поля `mc_version` и `version_profile` **внутренние**: CmlLib использует их для
выбора версии Minecraft, и в интерфейсе они не показываются.

### 6.1. Поле `version_profile` (необязательное)

Поле `version_profile` задаёт точное имя папки в `versions/`, которую должен
загрузить CmlLib. Оно нужно для Forge/NeoForge, где папка профиля отличается от
ванильной версии:

```json
{
  "id": "season-test",
  "name": "Тестовая сборка (NeoForge 1.21.1)",
  "mc_version": "1.21.1",
  "version_profile": "neoforge-21.1.256",
  "version": "0.0.1",
  "client_zip_url": "https://github.com/ВАШ_АККАУНТ/escapebook-launcher/releases/download/v0.0.4/season-test.zip"
}
```

- `mc_version` — ванильная версия Minecraft, на которой основана сборка
  (например, `1.21.1`).
- `version_profile` — имя папки установленного модлоадера в `versions/`
  (например, `neoforge-21.1.256`). Именно оно передаётся CmlLib, поэтому
  запускается профиль NeoForge, а не ванильный.
- Если `version_profile` отсутствует или пуст, используется `mc_version` —
  так работают старые сборки без модлоадера (обратная совместимость).
- Поле **не отображается** в интерфейсе и не влияет на название сборки в
  выпадающем списке.

## 7. Подготовьте и загрузите баннер

Баннер — карта `1920 × 480` (соотношение 4:1), формат PNG с прозрачностью.

1. Положите `banner.png` в папку `assets/` репозитория:

```
https://github.com/ВАШ_АККАУНТ/escapebook-launcher/main/assets/banner.png
```

2. Вычислите SHA-256 хэш файла. Пример (PowerShell):

```powershell
Get-FileHash -Algorithm SHA256 .\assets\banner.png | Format-List Hash
```

3. Вставьте полученный хэш (в нижнем регистре) в `banner_hash` в `config.json`.
4. Прямая ссылка на баннер вставьте в `banner_url`:

```
https://raw.githubusercontent.com/ВАШ_АККАУНТ/escapebook-launcher/main/assets/banner.png
```

Лаунчер при запуске сравнит хэш локального файла
`%APPDATA%\.escapebook\assets\banner.png` с `banner_hash` и при различии
тихо скачает новый баннер (без прав админа).

## 8. Версия пресета JVM-аргументов

Поле `jvm_preset_version` (целое число) управляет обновлением локальных
аргументов игрока:

- При первом запуске аргументы берутся из `default_jvm_args` конфига.
- Позже аргументы перезаписываются только если `jvm_preset_version` на
  сервере стал выше сохранённого у игрока (`applied_jvm_preset_version`).

Поднимайте версию, когда хотите обновить аргументы у всех игроков.

## 8.1. Окно настроек и автосохранение

Настройки теперь сохраняются **сразу при изменении** любого контрола —
кнопку «Сохранить» нажимать не обязательно (она тоже сохраняет и закрывает окно).

Окно «Настройки» состоит из двух вкладок:

- **«Запуск и память»** — ползунок ОЗУ с живым индикатором «МБ (ГБ)» и цветными
  подсказками, поле JVM-аргументов и кнопка сброса, путь к `javaw.exe`.
  RAM также мгновенно пишется в `user_settings.json`.
- **«Оптимизация и визуал»** — карточки модов с переключателями. Клик по
  переключателю сразу переименовывает `.jar` ↔ `.jar.disabled` в папке
  `mods` активного инстанса и сохраняет состояние в `user_settings.json`
  (`optionalModStates`). Если сборка ещё не скачана, выбор запомнится и будет
  применён после загрузки.

Если `config.json` недоступен, вкладка модов показывает встроенный набор
(«Iris Shaders», «Voxy (Дальняя прорисовка)», «Sodium»), чтобы интерфейс можно
было проверить без сервера.

## 9. Перед финальной сборкой

1. Откройте `Services/ConfigService.cs` и убедитесь, что `CONFIG_URL` указывает
   на ваш реальный Raw-адрес `config.json`.
2. Откройте `EscapeBookBootstrapper/Bootstrapper.cs` и замените константы
   `GitHubOwner` / `GitHubRepo` на репозиторий, где будут лежать релизы.
3. Соберите решение:

```powershell
dotnet restore
dotnet build EscapeBook.sln -c Release
```

Полный процесс публикации обоих приложений и оформления релиза — в разделе 11.

## 10. Структура данных на ПК игрока

```
%APPDATA%\.escapebook\
├── user_settings.json        ник, ОЗУ, аргументы, путь к Java, выбранная сборка
├── launcher.log              журнал лаунчера
├── assets\
│   └── banner.png            баннер (встроенный или скачанный с GitHub)
└── instances\
    ├── <id сборки>\
    │   ├── .client_version   версия установленного патча
    │   ├── .client_zip_url   URL архива (для обнаружения изменений)
    │   ├── logs\latest.log   лог Minecraft
    │   ├── mods\             моды инстанса (.disabled учитывается)
    │   └── ...               файлы Minecraft (CmlLib)
```

`options.txt` игрока никогда не перезаписывается при обновлении сборки.

## 11. Сборка и релиз двух проектов

Проект состоит из двух приложений:

| Проект | Что это | Файл для игроков |
| --- | --- | --- |
| `EscapeBookBootstrapper/EscapeBookBootstrapper.csproj` | лёгкий загрузчик и автообновление | `EscapeBookBootstrapper.exe` |
| `EscBUpdater/EscBUpdater.csproj` | проверка обновлений по ярлыку | вшит внутрь `EscapeBookBootstrapper.exe` |
| `EscapeBook.csproj` | основной лаунчер (WinForms) | `EscBClient.zip` |

**Архитектура поставки:** bootstrapper — самостоятельный standalone EXE под
.NET Framework 4.8 (~350 КБ вместе с вшитым обновлятором, работает на чистой
Windows 10/11 без установки .NET); скачиваемый `EscBClient.zip` содержит
**полный .NET 8 Desktop Runtime** (self-contained), поэтому игра запускается на
ПК без установленного .NET 8.

### 11.1. Подготовка

1. Укажите реальный `CONFIG_URL` в `Services/ConfigService.cs`.
2. Укажите репозиторий в `EscapeBookBootstrapper/Bootstrapper.cs`:

   ```csharp
   private const string GitHubOwner = "your-github-owner";
   private const string GitHubRepo  = "your-github-repo";
   ```

3. Соберите оба проекта:

   ```powershell
   dotnet build EscapeBook.sln -c Release
   ```

### 11.2. Публикация основного лаунчера (EscBClient.zip)

```powershell
dotnet publish EscapeBook.csproj -c Release -r win-x64 --self-contained true -o publish/client
Compress-Archive -Path publish/client/* -DestinationPath publish/EscBClient.zip -Force
```

`--self-contained true` кладёт внутрь папки **полный .NET 8 Desktop Runtime**,
поэтому архив весит ~60–80 МБ (это нормально) и работает на чистой Windows.

Требования к архиву:

- `EscBClient.exe` должен лежать **в корне** архива (загрузчик проверяет его
  наличие перед распаковкой);
- `config.json` копируется в `publish/client` автоматически при публикации;
- архив должен содержать все файлы из `publish/client` (dll, deps.json,
  runtimeconfig.json, config.json, файлы рантайма).

> Не добавляйте в `EscBClient.zip` папку `user_settings.json` или инстансы —
> они хранятся отдельно в `%APPDATA%\.escapebook`.

### 11.3. Публикация загрузчика (EscapeBookBootstrapper.exe)

```powershell
dotnet publish EscapeBookBootstrapper/EscapeBookBootstrapper.csproj -c Release -o publish/bootstrapper
```

Загрузчик собирается под **.NET Framework 4.8** (предустановлен на всех
Windows 10/11): готовый `publish/bootstrapper/EscapeBookBootstrapper.exe`
занимает ~350 КБ (вместе с вшитым `EscBUpdater.exe`), самодостаточен и
**не требует установки .NET 8** на ПК игрока.
RID (`-r`) не указывается: .NET Framework не использует RID-папки.

При сборке загрузчика автоматически собирается проект `EscBUpdater`, и его
`EscBUpdater.exe` вшивается в загрузчик как ресурс: отдельный файл в релиз
прикладывать не нужно.

### 11.4. Оформление GitHub Release

1. Откройте репозиторий → **Releases** → **Create a new release**.
2. Тег: например `v1.0.0` (загрузчик сравнивает именно `tag_name`).
3. Прикрепите **ровно два** ассета:
   - `EscapeBookBootstrapper.exe` — точка входа для игроков;
   - `EscBClient.zip` — архив основного лаунчера.
4. Опубликуйте релиз.

### 11.5. Как обновляются игроки

1. Игрок запускает `EscapeBookBootstrapper.exe`.
2. Загрузчик запрашивает
   `https://api.github.com/repos/<OWNER>/<REPO>/releases/latest`.
3. Находит ассет `EscBClient.zip` и сравнивает `tag_name` с
   `%APPDATA%\.escapebook\launcher\.bootstrapper_version`.
4. Если тег новее (или файла нет) — скачивает архив, очищает папку лаунчера
   от файлов прошлой версии (сохраняя `user_settings.json`,
   `.launcher_config.json` и `instances/`), распаковывает архив, сохраняет тег
   и запускает `EscBClient.exe`.
5. После первого успешного запуска создаётся ярлык «EscB Client». Ярлык
   запускает `EscBUpdater.exe` (вшит в загрузчик): он проверяет релиз, при
   необходимости скачивает и устанавливает обновление, затем запускает клиент.
6. Если GitHub недоступен — запускает уже установленный клиент; ошибки пишутся в
   `%APPDATA%\.escapebook\launcher\bootstrapper.log` (обновлятор — в `updater.log`).
7. Конфигурация кэшируется в `%APPDATA%\.escapebook\.launcher_config.json`
   на 6 часов. По истечении TTL клиент сам перезапрашивает `config.json`
   (при недоступности сети используется сохранённая копия), поэтому
   исправленный `client_zip_url` применяется без переустановки. Пункт меню
   «Переустановить» дополнительно удаляет кэш конфига и маркеры версий
   инстансов (`.client_version`, `.client_zip_url`, `version.txt`), гарантируя
   скачивание сборок по свежему конфигу без 404.

Важно: чтобы выпустить обновление, достаточно создать новый релиз с новым тегом
(`v1.0.1`, `v1.0.2`, …) и приложить к нему новый `EscBClient.zip`.

## 12. Переменные auth-worker для OTP-доставки

Для авторизации через Telegram воркеру `escapebook-auth` нужны две переменные:

| Переменная | Тип | Назначение |
| --- | --- | --- |
| `TG_BOT_TOKEN` | Secret | Токен бота от @BotFather (отправка OTP в ЛС). |
| `TG_BOT_USERNAME` | Обычная переменная | Username бота **без `@`** — из него лаунчер строит ссылку `https://t.me/<username>?start=1`. |

Задаются в `infra/auth-worker/wrangler.toml` (секция `[vars]` для username) и через
Dashboard → Workers → `escapebook-auth` → Settings → Variables and Secrets (для токена).

> Внимание: `TG_BOT_USERNAME` объявлен в `[vars]`, поэтому каждый `wrangler deploy`
> перезаписывает значение из Dashboard значением из `wrangler.toml` — вписывайте
> реальный username прямо в `wrangler.toml` перед деплоем.

Игрок обязан **нажать «Запустить» (/start) в боте**: иначе Telegram отвечает 403
(«bot can't initiate conversation»), воркер возвращает `tg_not_started`, а лаунчер
показывает инструкцию и кнопку «Открыть бота в Telegram» вместо ожидания кода.

## 13. Discord-канал OTP (секрет `DS_BOT_TOKEN`)

Второй канал авторизации: код приходит в **личные сообщения Discord** от бота EscapeBook
(`POST /auth/request-otp-discord` в `escapebook-auth`).

1. Discord Developer Portal → ваше приложение → **Bot** → скопируйте токен.
2. Cloudflare Dashboard → Workers → `escapebook-auth` → Settings → Variables and Secrets
   → добавьте секрет **`DS_BOT_TOKEN`**.
3. Игрок должен заранее привязать Discord (`/link ds_id:...` в Discord) и разрешить
   личные сообщения от участников сервера (Настройки → Конфиденциальность сервера →
   «Личные сообщения от участников сервера»).

Если ЛС запрещены, Discord отвечает 403 («Cannot send messages to this user»), воркер
возвращает `ds_dm_blocked`, а лаунчер показывает инструкцию включить ЛС. Токен хранится
только в Cloudflare; в клиенте его нет.

## 14. Variables против Secrets при деплое из GitHub Actions

- `wrangler deploy` **полностью заменяет Variables воркера** значениями из блока
  `[vars]` в `infra/telegram-bridge-worker/wrangler.toml`. Если переменная задана
  в Dashboard как Variable, но в `[vars]` её нет (или она пустая) — после деплоя
  значение **затрётся**.
- **Secrets** (Dashboard → Settings → Variables and Secrets → тип Secret) деплой
  **не затирает**: `TG_BOT_TOKEN`, `DS_BOT_TOKEN`, `TG_WEBHOOK_SECRET`,
  `BRIDGE_SECRET`, `DISCORD_CHANNEL_ID` хранятся только как Secrets.
- Поэтому в репозитории `TG_CHAT_ID = ""`, а реальный ID группы подставляется
  workflow-ом «Deploy escapebook-tg-bridge» из **repository secret `TG_CHAT_ID`**
  (GitHub → Settings → Secrets and variables → Actions → New repository secret,
  значение вида `-1001234567890`). Если секрет не задан, workflow падает на шаге
  `Inject route config` и **не трогает** работающий воркер.
- После изменения `wrangler.toml`, секретов или кода запустите workflow заново:
  Actions → «Deploy escapebook-tg-bridge» → Run workflow.

Итог: чтобы DS→TG не сломался после деплоя, `TG_CHAT_ID` живёт в
GitHub-секрете, а не в Dashboard Variable.

## 15. Сессии: несколько устройств и `client_type`

Каждый токен привязан к устройству (HWID) и живёт **30 дней с момента
последнего запроса**. У игрока может быть до **10** независимых сессий
(браузер, лаунчер, мобильный клиент): вход на одном клиенте **не** завершает
остальные. Украденный токен без совпадающего `hwid` по-прежнему не работает.

### 15.1. Схема `sessions`

Таблица создаётся из `infra/shared/schema.sql` (новая установка). Существующая
база требует миграции `infra/shared/migrations/004_client_sessions.sql`:

```sql
ALTER TABLE sessions ADD COLUMN client_type TEXT NOT NULL DEFAULT 'web';
ALTER TABLE sessions ADD COLUMN device_id TEXT;
ALTER TABLE sessions ADD COLUMN last_active_at INTEGER;
ALTER TABLE sessions ADD COLUMN ip_hash TEXT;
ALTER TABLE sessions ADD COLUMN session_id TEXT;

UPDATE sessions SET client_type = 'web' WHERE client_type IS NULL OR client_type = '';
UPDATE sessions SET last_active_at = COALESCE(created_at, strftime('%s','now'))
WHERE last_active_at IS NULL;
UPDATE sessions SET session_id = lower(hex(randomblob(8))) WHERE session_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_session_id ON sessions(session_id);
CREATE INDEX IF NOT EXISTS idx_sessions_active
    ON sessions(mc_nickname, is_valid, expires_at);
```

Применить один раз (SQLite не поддерживает `ADD COLUMN IF NOT EXISTS`):

```powershell
npx wrangler d1 execute escapebook-db --remote --file=infra/shared/migrations/004_client_sessions.sql
```

> Рабочий воркер определяет схему при первом запросе: пока миграция не
> применена, логин продолжает работать в старом режиме (без `client_type` и
> списка сессий). После применения DDL новые поля включаются сами — повторный
> деплой не нужен.

Итоговая структура:

| Колонка | Назначение |
| --- | --- |
| `token` | Первичный ключ (32 hex). Секрет: наружу не отдаётся. |
| `session_id` | Публичный id сессии (16 hex), его показывает `/auth/sessions/list`. |
| `ds_id`, `tg_id` | Привязанные Discord/Telegram ID (TEXT). |
| `mc_nickname` | Владелец сессии. |
| `hwid` | 32-hex идентификатор устройства, создавшего токен. |
| `client_type` | `web` (по умолчанию), `launcher`, `mobile`. |
| `device_id` | Fingerprint браузера / HWID лаунчера; у старых строк `NULL`. |
| `last_active_at` | Unix-время последнего запроса с этим токеном. |
| `ip_hash` | Усечённый SHA-256 IP клиента (с солью) для разбора инцидентов. |
| `created_at`, `expires_at` | Unix-время; срок жизни 30 дней с последней активности. |
| `is_valid` | `1` — активна, `0` — отозвана/вытеснена. |

### 15.2. Endpoint'ы `escapebook-auth`

| Метод | Путь | Назначение |
| --- | --- | --- |
| `POST` | `/auth/request-otp`, `/auth/request-otp-discord` | Запрос кода (Telegram/Discord). |
| `POST` | `/auth/confirm-otp` | Подтверждение кода и создание сессии. |
| `GET` | `/auth/validate` | Проверка токена + продление срока. |
| `GET` | `/auth/me` | Профиль по токену. |
| `POST` | `/auth/logout` | Завершает **только текущий** токен. |
| `GET` | `/auth/sessions/list` | Список активных сессий игрока. |
| `POST` | `/auth/sessions/revoke` | Завершает одну сессию по `session_id`. |
| `POST` | `/auth/sessions/revoke-all` | Завершает **все** сессии игрока. |

- `POST /auth/confirm-otp` — тело
  `{mc_nickname, code, hwid, client_type?, device_id?}` (HWID также можно
  передать заголовком `X-HWID`). После успешного OTP воркер:
  1. вставляет новый токен с `client_type` (по умолчанию `web`), `device_id`
     (по умолчанию `hwid`), `ip_hash`, `last_active_at = now` и
     `expires_at = now + 30d`;
  2. **не трогает** остальные сессии игрока;
  3. если активных сессий стало больше 10 — отзывает самые старые по
     `last_active_at`;
  4. возвращает `{ok:true, session_token, client_type}`.
- `GET /auth/validate` — `Authorization: Bearer <token>` и необязательный
  `X-HWID`:
  - нет строки / `is_valid = 0` / истёк срок → `401 {valid:false,
    error:"invalid_or_expired_token"}`;
  - `X-HWID` передан и не совпадает с сохранённым → `401 {valid:false,
    error:"hwid_mismatch"}`;
  - `X-HWID` не передан (веб-загрузка скина) → достаточно валидного токена;
  - успех → `200 {valid:true, nickname, client_type, device_id, expires_at}`
    и продление `last_active_at`/`expires_at` ещё на 30 дней;
  - ошибка D1 → `503 {ok:false, error:"auth_unavailable"}`.
- `POST /auth/logout` — `Authorization: Bearer <token>`; ставит `is_valid = 0`
  только этому токену и возвращает `{ok:true}`.
- `GET /auth/sessions/list` — `Authorization: Bearer <token>`; ответ
  `{ok:true, sessions:[{id, session_id, client_type, device_id,
  last_active_at, ip_hash, created_at, expires_at, is_current}]}`. Сырой токен
  не возвращается: строку идентифицирует `session_id`. Пока миграция 004 не
  применена — `503 {ok:false, error:"sessions_unavailable"}`.
- `POST /auth/sessions/revoke` — тело `{session_id}`; отзывает строку только
  у текущего игрока (чужой `session_id` ничего не делает). Ответ
  `{ok:true, revoked_count}`.
- `POST /auth/sessions/revoke-all` — отзывает все активные сессии игрока,
  включая текущую. Ответ `{ok:true, revoked_count}`; после вызова клиент
  очищает localStorage и показывает экран входа.

#### CORS

`Access-Control-Allow-Origin` — это **allowlist**, а не `*`: заголовок эхом
возвращает `https://escapebook.site` или `https://www.escapebook.site`
(плюс `http://localhost:*` и `http://127.0.0.1:*` для разработки). Прочим
origin'ам `Access-Control-Allow-Origin` не отправляется, поэтому браузер
блокирует ответ. Заголовки: `Authorization, Content-Type, X-HWID`; методы:
`GET, POST, OPTIONS`; на каждый `OPTIONS` отвечает `204` с этими заголовками.

### 15.3. Поведение клиентов

- Сайт (`assets/js/auth.js`) отправляет `client_type: "web"` и `device_id` =
  случайный 32-hex id из `localStorage`. Кнопка «Выйти» завершает только
  веб-сессию; страница `profile.html` показывает блок «Активные сессии» с
  кнопками «Завершить» и «Завершить все».
- Лаунчер (`Services/AuthService.cs`) пока **не** передаёт `client_type`:
  его сессия получает `web`. На разделение сессий это не влияет (вход в
  лаунчере больше не выбивает сайт), но в списке она отображается как
  «Браузер». Чтобы показывать «Лаунчер», в тела `/auth/confirm-otp` нужно
  добавить `"client_type": "launcher"` и `"device_id": <HWID>`.
- `session_token` и `hwid` дублируются в `user_settings.json` (секреты никогда
  не пишутся в лог).
- При старте и перед каждым запуском игры лаунчер вызывает `/auth/validate`
  с `Authorization` + `X-HWID`.
- Ответ `401` (включая `hwid_mismatch`) очищает токен и привязанный никнейм и
  требует повторный вход. Сетевые ошибки и `503` не разлогинивают игрока.
- «Выйти из аккаунта» сначала вызывает `/auth/logout`, затем очищает локальную
  сессию (даже если воркер недоступен).
- `escapebook-skins` пробрасывает входящий `X-HWID` в `/auth/validate`: загрузка
  из лаунчера проверяется по устройству, веб-загрузка — только по токену.
- CORS воркера скинов: публичные `GET` отдают `*`; загрузка/удаление
  возвращают `Access-Control-Allow-Origin`, равный origin'у запроса, только для
  `https://escapebook.site` и `https://www.escapebook.site` (плюс localhost для
  разработки). `OPTIONS`-preflight всегда отвечает `204`, поэтому в DevTools
  видно два запроса: `OPTIONS 204` и `POST 200`.

## 16. Синхронизация новостей: Discord + Telegram + сайт

Новости публикуются в Discord (`#news`) и Telegram (`@escapebook_news`), боты
передают их в отдельный Cloudflare Worker, а сайт/лаунчер читает единую ленту из
D1. Картинки хранятся в R2.

```
Discord #news ──────────► news-discord-bot ──┐
                                             ├─ POST /api/news/ingest
Telegram @escapebook_news ► news-telegram-bot ┘        │
                                                       ▼
                                            escapebook-news (Worker)
                                              ├── D1: news, news_comments
                                              └── R2: news-media
                                                       │
сайт / лаунчер ◄── GET /api/news, GET /api/news/:id ───┘
```

### 16.1. Таблицы D1

Схема: `infra/news-sync/schema.sql`.

| Таблица | Назначение |
| --- | --- |
| `news` | Новости: `id` (UUID), `date`, `title` (100 символов), `excerpt` (300), `body`, `image_url`, `author`, `tags` (JSON-массив), `pinned`, `source`, `discord_message_id`, `telegram_message_id`. |
| `news_comments` | Комментарии: `id` (UUID), `news_id`, `author`, `text`, `date`, `source`, `thread_id`. |
| `news_threads` | Обсуждение новости: `news_id`, `discord_thread_id`, `discord_post_message_id`, `telegram_post_message_id`, `title`, `created_at`. Все ID, кроме `news_id`, — `UNIQUE`. |
| `news_auto_forwards` | Автопересылка поста канала в группу: `channel_message_id` (PK), `discussion_message_id` (`UNIQUE`), `created_at`. По ней приветствие и комментарии отвечают на копию поста в группе. |
| `message_map_tg_to_ds` | Соответствие Telegram → Discord. Колонка `discord_thread_id` (заполняется только для комментариев новостей) нужна для вложенных ответов. |

`id` новости — UUID-строка, а не число. Старый `GET /api/news` в
`escapebook-auth` отдаёт её как есть (алиасы сохраняют только имена
`published_at` / `is_pinned`).

Применить на новой базе:

```powershell
npx wrangler d1 execute escapebook-db --remote --file=infra/news-sync/schema.sql
```

Если в базе уже была **старая** таблица `news` с колонками `published_at` /
`is_pinned` и целочисленным `id`, один раз выполните миграцию (она переименует
старую таблицу в `news_legacy` и перенесёт строки, ничего не удаляя):

```powershell
npx wrangler d1 execute escapebook-db --remote --file=infra/news-sync/migrations/001_legacy_news.sql
npx wrangler d1 execute escapebook-db --remote --file=infra/news-sync/schema.sql
```

После проверки `news_legacy` можно удалить вручную. Workflow «D1 Migrations»
применяет только идемпотентные `schema.sql` (оба файла); миграцию старой таблицы
он **не** запускает автоматически.

Пример наполнения: `infra/shared/news.sql`.

### 16.2. Бакет R2 `news-media`

```powershell
npx wrangler r2 bucket create news-media
```

1. Dashboard → **R2** → `news-media` → **Settings** → **Public access**.
2. Включите `r2.dev`-домен или привяжите custom domain.
3. Скопируйте публичный URL **без завершающего слеша** — он понадобится как
   значение `R2_PUBLIC_URL` (например,
   `https://pub-xxxxxxxx.r2.dev` или `https://news.example.com`).

Воркер загружает объекты с ключом — UUID (`<uuid>.jpg`, `<uuid>.png`, …) и
возвращает `image_url = <R2_PUBLIC_URL>/<uuid>.<ext>`.

> `R2_ACCESS_KEY` / `R2_SECRET_KEY` для воркера **не нужны**: используется
> нативный binding `NEWS_MEDIA`. S3-ключи требуются только внешним клиентам R2
> (rclone, S3 SDK, CI-загрузка).

### 16.3. Worker `escapebook-news`

Каталог: `infra/news-worker`. Bindings в `wrangler.toml`:

| Binding | Тип | Значение |
| --- | --- | --- |
| `DB` | D1 | `escapebook-db` |
| `NEWS_MEDIA` | R2 | `news-media` |

Переменные и секреты (Dashboard → Workers → `escapebook-news` → Settings →
Variables and Secrets):

| Имя | Тип | Обязательно | Назначение |
| --- | --- | --- | --- |
| `BRIDGE_SECRET` | Secret | да | Проверка заголовка `x-bridge-secret` у `POST`-роутов. Один и тот же у воркера и обоих ботов. |
| `R2_PUBLIC_URL` | Secret (рекомендуется) | да | Публичный URL бакета `news-media` без `/` на конце. Если пусто, медиа игнорируется. |
| `R2_ACCESS_KEY` | — | нет | Не используется воркером (нужен только S3-клиентам). |
| `R2_SECRET_KEY` | — | нет | Не используется воркером (нужен только S3-клиентам). |

`BRIDGE_SECRET` и `R2_PUBLIC_URL` задаются секретами, чтобы деплой их не затёр:

```powershell
cd infra/news-worker
npx wrangler secret put BRIDGE_SECRET
npx wrangler secret put R2_PUBLIC_URL
```

Деплой:

```powershell
cd infra/news-worker
npm ci
npx tsc --noEmit
npx wrangler deploy
```

GitHub Actions: **Deploy escapebook-news** (`.github/workflows/deploy-news-worker.yml`).
Секреты `CLOUDFLARE_API_TOKEN` и `CLOUDFLARE_ACCOUNT_ID` — те же, что у остальных
воркеров. Бакет `news-media` должен существовать **до** первого деплоя.

#### Роуты

| Метод | Путь | Авторизация | Назначение |
| --- | --- | --- | --- |
| `POST` | `/api/news/ingest` | `x-bridge-secret` | Приём новости из Discord/Telegram. |
| `POST` | `/api/news/:id/comments` | `x-bridge-secret` | Добавление комментария. |
| `GET` | `/api/news` | нет | Лента: `{ items: [...] }`, `pinned` сверху, затем `date DESC`. |
| `GET` | `/api/news/:id` | нет | Новость + `comments` по возрастанию `date`. |
| `GET` | `/health` | нет | Проверка воркера. |

Тело `POST /api/news/ingest`:

```json
{
  "source": "discord",
  "discord_message_id": "123456789012345678",
  "telegram_message_id": null,
  "author": "username",
  "text": "Текст новости #Глава #Обновление",
  "media": {
    "url": "https://cdn.discordapp.com/...",
    "size": 1048576,
    "type": "image/png"
  }
}
```

Логика воркера:

- дубликат по `discord_message_id` / `telegram_message_id` → `{ok:true,skipped:true}`;
- теги ищутся регуляркой `/(#[a-zA-Zа-яА-ЯёЁ0-9_]+)/gi`, приводятся к нижнему
  регистру и дедуплицируются (`#Глава` → `#глава`);
- `title` — первые 100 символов текста, `excerpt` — первые 300;
- `media.size > 5 МБ` (5 242 880 байт) → медиа игнорируется, `image_url = null`;
- иначе файл скачивается и кладётся в R2, `image_url` — публичный URL;
- ответ: `{ok:true, news_id}`.

Тело `POST /api/news/:id/comments`:

```json
{ "source": "discord", "author": "username", "text": "Комментарий", "thread_id": "987654321098765432" }
```

Для Discord без `thread_id`, если ветки ещё нет, ответ содержит:

```json
{
  "ok": true,
  "comment_id": "...",
  "discord_thread": {
    "required": true,
    "name": "Комментарии: <название новости>",
    "news_id": "...",
    "discord_message_id": "..."
  }
}
```

Бот создаёт ветку с именем `"Комментарии: <название новости>"` (Discord
ограничивает имя 100 символами, поэтому заголовок аккуратно обрезается).

### 16.4. Discord-бот

Каталог: `infra/news-discord-bot`.

1. Discord Developer Portal → ваше приложение → **Bot** → включите
   **Message Content Intent**.
2. Пригласите бота на сервер с правами: **View Channels**, **Send Messages**,
   **Read Message History**, **Create Public Threads**, **Send Messages in
   Threads**, **Attach Files**.
3. Скопируйте `.env.example` в `.env` и заполните:

| Переменная | Назначение |
| --- | --- |
| `DISCORD_TOKEN` | Токен бота. |
| `NEWS_CHANNEL_ID` | ID канала `#news`. |
| `WORKER_URL` | URL `escapebook-news` без `/` на конце. |
| `BRIDGE_SECRET` | Тот же секрет, что у воркера. |
| `AUTO_CREATE_THREAD` | `true` — автоматически создавать ветку комментариев под новостью. |
| `STATE_FILE` | JSON-файл соответствия `message/thread → news_id` (по умолчанию `data/news-map.json`). |

Запуск:

```powershell
cd infra/news-discord-bot
npm ci
npm run build
npm start
```

PM2:

```powershell
cd infra/news-discord-bot
npm install -g pm2
pm2 start dist/index.js --name escapebook-news-discord --time
pm2 save
pm2 startup
```

Docker (обязателен volume для `STATE_FILE`, иначе после рестарта бот потеряет
соответствия и будет искать их через `GET /api/news`):

```powershell
cd infra/news-discord-bot
docker build -t escapebook-news-discord .
docker run -d --name escapebook-news-discord --restart unless-stopped `
  --env-file .env -v escapebook-news-discord-data:/app/data `
  escapebook-news-discord
```

Бот:

- игнорирует сообщения ботов;
- слушает только `NEWS_CHANNEL_ID` и ветки, у которых `parentId` — этот канал;
- при посте отправляет текст, автора и первое вложение (если ≤ 5 МБ);
- после успешного ingest создаёт ветку `"Комментарии: <название новости>"`;
- сообщения в ветке отправляет в `POST /api/news/:id/comments` с `thread_id`.

### 16.5. Telegram-бот

Каталог: `infra/news-telegram-bot`.

1. @BotFather → `/newbot` → токен.
2. Добавьте бота **администратором** в канал `@escapebook_news` (бот должен
   получать `channel_post`).
3. Если для этого токена ранее ставился webhook, удалите его, иначе polling
   вернёт `409 Conflict`:

   ```
   https://api.telegram.org/bot<TOKEN>/deleteWebhook?drop_pending_updates=false
   ```

4. Скопируйте `.env.example` в `.env`:

| Переменная | Назначение |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | Токен от @BotFather. |
| `TELEGRAM_NEWS_CHAT_ID` | `@escapebook_news` или числовой ID `-100…`. |
| `WORKER_URL` | URL `escapebook-news` без `/` на конце. |
| `BRIDGE_SECRET` | Тот же секрет, что у воркера. |

Запуск:

```powershell
cd infra/news-telegram-bot
npm ci
npm run build
npm start
```

PM2:

```powershell
cd infra/news-telegram-bot
pm2 start dist/index.js --name escapebook-news-telegram --time
pm2 save
```

Docker:

```powershell
cd infra/news-telegram-bot
docker build -t escapebook-news-telegram .
docker run -d --name escapebook-news-telegram --restart unless-stopped `
  --env-file .env escapebook-news-telegram
```

Бот слушает `channel_post` и `message` только в указанном канале, игнорирует
ботов, берёт `text` или `caption`, автора — `from.username` или
`"Администрация"`. Для фото/документа вызывает `getFile`; если размер > 5 МБ,
медиа не передаётся. URL файла Telegram содержит токен бота и **не логируется**.

> В этой версии Telegram-бот только публикует новости. Комментарии из
> discussion-группы в `news_comments` не синхронизируются (фаза 4 этого не
> требует); комментарии поддерживаются со стороны Discord.

### 16.6. Проверка

```powershell
# Health
curl.exe https://escapebook-news.<account>.workers.dev/health

# Лента
curl.exe https://escapebook-news.<account>.workers.dev/api/news

# Ingest вручную
curl.exe -X POST https://escapebook-news.<account>.workers.dev/api/news/ingest `
  -H "content-type: application/json" `
  -H "x-bridge-secret: <BRIDGE_SECRET>" `
  -d '{"source":"manual","author":"Администрация","text":"Тест #глава"}'
```

Типичные ошибки:

| Симптом | Причина |
| --- | --- |
| `401 unauthorized` | `BRIDGE_SECRET` у бота и воркера не совпадает (или не задан в воркере). |
| `{ok:true,skipped:true}` | Сообщение уже импортировано (дубликат по message id). |
| `image_url` всегда `null` | Не задан `R2_PUBLIC_URL`, медиа > 5 МБ или R2 недоступен. |
| Ветка не создаётся | У бота нет права **Create Public Threads**. |
| Telegram `409 Conflict` | У бота установлен webhook; удалите его (см. 16.5). |
| Комментарий не находится | Потерян `STATE_FILE` и `GET /api/news` не содержит `discord_message_id`; проверьте volume/права на `data/`. |

### 16.7. Обсуждение новостей: тред Discord ↔ пост Telegram

Сквозная синхронизация комментариев живёт в **telegram-bridge-worker**
(`escapebook-tg-bridge`), а не в `escapebook-news`: именно у него есть оба
токена (`DS_BOT_TOKEN`, `TG_BOT_TOKEN`), поэтому он может создать тред Discord
и опубликовать пост в Telegram.

```
#news (Discord) ──► HF listener ──► POST /bridge/news-publish
                                         │ news + news_threads
                                         ├─► тред «💬 Обсуждение: <title>»
                                         │   + приветствие от бота
                                         ├─► пост в канале публикации
                                         │   (без inline-кнопок: работает
                                         │    нативная «Комментировать»)
                                         └─► приветствие в группе обсуждения
                                             ответом на пост

тред Discord ──► HF listener ──► POST /bridge/discord-thread-comment
                                         └─► цитата `> **ник**: текст` ответом на пост
                                             в ГРУППЕ ОБСУЖДЕНИЯ (не в канале)

ответ в обсуждении на пост ─────► /telegram/webhook ──► тред Discord
ответ в обсуждении на комментарий ► /telegram/webhook ──► ответ в том же треде
```

Два Telegram-чата разделены намеренно:

| Переменная | Роль |
| --- | --- |
| `TG_NEWS_CHANNEL_ID` | **канал публикации**: только сами посты, без своей разметки — чтобы Telegram показывал нативную кнопку «Комментировать» |
| `TG_NEWS_DISCUSSION_ID` | **группа обсуждения**: приветствие под постом и все синхронизированные комментарии; в ней же живут ответы, которые воркер превращает в сообщения в треде Discord |

Если `TG_NEWS_DISCUSSION_ID` не задан, комментарии уходят в канал публикации —
поведение остаётся рабочим, но в канале появляется лишний шум.

#### 16.7.1. Схема БД (применить вручную)

`infra/shared/schema.sql` уже содержит новые объекты для чистой установки.
**Существующая** база требует одноразовой миграции — выполните в
Cloudflare Dashboard → **D1** → `escapebook-db` → **Console** (по одному запросу):

```sql
CREATE TABLE IF NOT EXISTS news_threads (
  news_id TEXT PRIMARY KEY,
  discord_thread_id TEXT NOT NULL UNIQUE,
  discord_post_message_id TEXT NOT NULL UNIQUE,
  telegram_post_message_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nt_thread ON news_threads(discord_thread_id);
CREATE INDEX IF NOT EXISTS idx_nt_tg ON news_threads(telegram_post_message_id);
CREATE INDEX IF NOT EXISTS idx_nt_ds_post ON news_threads(discord_post_message_id);

ALTER TABLE message_map_tg_to_ds ADD COLUMN discord_thread_id TEXT;

CREATE INDEX IF NOT EXISTS idx_map_tg_thread ON message_map_tg_to_ds(discord_thread_id);

-- Копия поста канала в привязанной группе обсуждения: у копии свой
-- message_id, поэтому приветствие и комментарии отвечают на неё.
CREATE TABLE IF NOT EXISTS news_auto_forwards (
  channel_message_id TEXT PRIMARY KEY,
  discussion_message_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_naf_discussion ON news_auto_forwards(discussion_message_id);
```

Или одной командой:

```powershell
npx wrangler d1 execute escapebook-db --remote --file=infra/news-sync/migrations/002_news_threads.sql
npx wrangler d1 execute escapebook-db --remote --file=infra/news-sync/migrations/003_news_auto_forwards.sql
```

> `duplicate column name: discord_thread_id` = миграция уже применена.

Проверка: `PRAGMA table_info(message_map_tg_to_ds);` — в выводе должна быть
строка `discord_thread_id`. Пока колонки нет, в логах видно
`news: update skipped: ... no such column: discord_thread_id`; воркер при этом
не падает и сохраняет хотя бы пару id, но вложенные ответы
Telegram → Discord не маршрутизируются.

Миграция нужна один раз: `ALTER` в SQLite не поддерживает `IF NOT EXISTS`,
поэтому повторный запуск даст `duplicate column name`.

#### 16.7.2. Переменные и секреты

`[vars]` в `infra/telegram-bridge-worker/wrangler.toml` (и Dashboard — деплой
перезаписывает Variables):

| Переменная | Значение |
| --- | --- |
| `DS_GUILD_ID` | `1233021889757057085` — для ручных ссылок `discord.com/channels/<guild>/<thread>`; в публикации не используется (кнопок в посте нет) |
| `DS_NEWS_CHANNEL_ID` | `1233818221421924354` — канал `#news` |
| `TG_NEWS_CHANNEL_ID` | `-1003164874846` — канал публикации новостей |
| `TG_NEWS_DISCUSSION_ID` | `-1006011267247` — группа обсуждения (комментарии и ответы) |

Secrets (только Dashboard):

| Секрет | Требование |
| --- | --- |
| `DS_BOT_TOKEN` | права **Create Public Threads**, **Send Messages in Threads**, **Manage Messages** в `#news` |
| `TG_BOT_TOKEN` | админ канала публикации (посты + редактирование) и участник группы обсуждения |
| `BRIDGE_SECRET` | только если задан; тогда его же должен отправлять Space |

> **Privacy mode.** Чтобы воркер видел обычные ответы в группе обсуждения
> (а не только команды и реплаи боту), отключите privacy mode у бота
> (BotFather → `/setprivacy` → **Disable**) **или** выдайте боту права
> администратора в группе. Иначе направление «ответ в Telegram → Discord»
> будет молчать.

HuggingFace Space (`Selakoz/escapebook-discord-listener`) → Secrets:

| Переменная | Значение |
| --- | --- |
| `DS_NEWS_CHANNEL_ID` | `1233818221421924354` (если не задана — используется этот же дефолт) |

#### 16.7.3. Роуты

**`POST /bridge/news-publish`** (заголовок `x-bridge-secret`, если секрет задан) —
основной роут публикации:

```json
{
  "source": "discord",
  "discord_message_id": "123456789012345678",
  "author": "nick",
  "title": "Патч 0.1.0",
  "text": "Патч 0.1.0 #обновление",
  "image_url": null,
  "tags": ["#обновление"]
}
```

Ответ: `{ok:true, news_id, discord_thread_id, telegram_post_message_id}`.
Повторная публикация того же `discord_message_id` возвращает те же id с
`skipped:true` и не создаёт второй тред. Если тред создать не удалось:
`500 {ok:false, reason:"thread_failed", news_id}` (новость в D1 остаётся —
повторный вызов доведёт публикацию до конца).

Поведение:
1. Дедупликация по `discord_message_id` / `telegram_message_id` в таблице `news`.
2. Вставка новости (как у `escapebook-news`, та же схема).
3. Недостающая сторона создаётся зеркалом: для `discord` — пост в
   `TG_NEWS_CHANNEL_ID`, для `telegram` — пост в Discord.
4. Тред `💬 Обсуждение: <первые 50 символов title>` от поста в Discord
   (`auto_archive_duration` 10080, при отказе — 1440).
5. В созданный тред Discord сразу уходит то же приветствие: «Комментарии под
   постом синхронизированы между Discord и Telegram. / Будьте уважительными и
   не нарушайте правила общения.»
6. В группу обсуждения `TG_NEWS_DISCUSSION_ID` уходит приветствие — через
   2 секунды после поста и ответом на **автопересланную копию** поста:
   тот же текст.
7. **К посту в канале НЕ добавляется inline-клавиатура.** Никакого
   `reply_markup`, `inline_keyboard` или `editMessageReplyMarkup`: своя кнопка
   отключает нативную кнопку Telegram «Комментировать», которая появляется
   у поста только тогда, когда он привязан к группе обсуждения и не несёт
   чужой разметки.

> **Приветствие в обеих платформах.** Обсуждение одно, поэтому текст правил
> одинаковый: сообщение от бота в треде Discord и сообщение от бота в группе
> Telegram. Listener игнорирует ботов, так что приветствие из Discord не
> пересылается обратно в Telegram (эха нет).

> **Разделение чатов строгое.** `TG_NEWS_CHANNEL_ID` — только сами посты
> (канал публикации). `TG_NEWS_DISCUSSION_ID` — приветствие и все
> синхронизированные комментарии. Если отправлять комментарии в канал,
> нативная кнопка «Комментировать» перестаёт вести в обсуждение, а в канале
> появляется мусор.

> **Почему приветствие с паузой.** Telegram создаёт автопересылку поста в
> привязанную группу асинхронно. Без паузы (`WELCOME_DELAY_MS = 2000`)
> приветствие оказывается выше поста. Кроме того, у копии поста в группе
> СВОЙ `message_id`, поэтому reply на id поста канала отклоняется
> (`message to be replied not found`). Воркер ищет копию по записи
> `is_automatic_forward` в `message_map_tg_to_ds` (`discord_message_id` = id
> поста канала) и отвечает уже на неё; если копию не успели увидеть —
> отправляет приветствие без цитаты, но всё равно после поста.

> Приветствие отправляется один раз — при первом создании записи в
> `news_threads`. Повторный `news-publish` того же поста возвращает
> `skipped:true` и ничего не дублирует.

**`POST /bridge/news-ingest`** — тот же движок с «мягким» ответом
(`{ok:true, news_id, skipped}`), сохранён для обратной совместимости со старым
listener-ом и внешними вызовами.

**`POST /bridge/discord-thread-comment`**:

```json
{
  "thread_id": "123456789012345678",
  "comment_id": "123456789012345679",
  "author": "nick#0001",
  "author_nick": "Nick",
  "mc_nickname": "Steve",
  "text": "Спасибо за патч!",
  "attachments": []
}
```

`mc_nickname` необязателен: пока HF-listener его не передаёт, формат остаётся
`> **{author_nick}**: {text}`. Если поле пришло — `> **{author_nick}** ({mc_nickname}): {text}`.

Ответ: `{ok:true, telegram_comment_id, telegram_message_id}` (оба поля
одинаковы: первое — из ТЗ, второе — для совместимости) либо
`404 {reason:"unknown_thread", error:"Thread not found in news_threads"}`
(тред не относится к новостям — сообщение игнорируется).

Сообщение уходит в **группу обсуждения** `TG_NEWS_DISCUSSION_ID` ответом на пост
новости в формате `> **{author_nick}**: {text}` и записывается в обе таблицы
соответствий: `message_map_ds_to_tg` (комментарий → TG) и
`message_map_tg_to_ds` (TG → комментарий, с `discord_thread_id` для вложенных
ответов).

> **На что именно reply.** `reply_to_message_id` относится к чату группы, а
> `news_threads.telegram_post_message_id` — id поста в канале. Поэтому воркер
> сначала ищет копию поста в `news_auto_forwards` (`channel_message_id` →
> `discussion_message_id`) и отвечает на неё. Если копию ещё не видели —
> пробует id канала, и при отказе Telegram повторяет отправку без reply, чтобы
> комментарий не потерялся.

> Если пост не привязан к группе (или удалён), Telegram отклоняет
> `reply_to_message_id`; воркер повторяет отправку без reply, чтобы комментарий
> не потерялся.

#### 16.7.4. Маршрутизация ответов Telegram

`/telegram/webhook` перед старой логикой проверяет:

1. ответ на пост новости: `reply_to_message.message_id` либо, если это ответ
   на автопересланную в группу копию, `reply_to_message.forward_origin.message_id`
   (устаревший дубль — `forward_from_message_id`) → сообщение в тред новости;
2. иначе ответ на `message_map_tg_to_ds.telegram_message_id` с непустым
   `discord_thread_id` → ответ на зеркало комментария в том же треде;
3. иначе — прежняя логика основного чата (без изменений).

Ответы обрабатываются в группе обсуждения. Обычная переписка в ней (без reply)
не публикуется как новость и не уходит в игровой чат: группа исключена из
основного маршрута, иначе каждый разговор попадал бы в Discord-канал игры.

Пост в канале публикации приходит как `channel_post` и создаёт новость (в
основной чат он не пересылается). Ответ в новостном чате/обсуждении на
неизвестное сообщение игнорируется.

> **Автопересылка поста.** В привязанной группе у копии поста свой
> `message_id`, поэтому одного поиска по `telegram_post_message_id` мало.
> При приходе `is_automatic_forward` воркер пишет пару
> `channel_message_id → discussion_message_id` в `news_auto_forwards` (и дубль
> в `message_map_tg_to_ds`). Строки в `news_threads` в этот момент может ещё не
> быть: автопересылка приходит раньше, чем воркер сохранит публикацию — это
> нормально, карта от этого не зависит. Ответы ищутся и по копии, и по
> `forward_origin`, так что работают независимо от порядка апдейтов.
>
> **Копия приходит от бота.** Автопересылка в группе отправлена не вашим
> ботом, а служебным `GroupAnonymousBot` (id `1087968824`, `is_bot = true`,
> `sender_chat` = канал новостей). Поэтому общая защита «игнорировать
> сообщения ботов» делает исключение для `is_automatic_forward` — иначе карта
> копий никогда бы не заполнялась, а приветствие уходило без reply.
>
> Приветствие ждёт копию не «слепо»: после 2 секунд оно проверяет
> `news_auto_forwards` каждые 500 мс (но не дольше 5 секунд суммарно). Если
> копия так и не появилась — приветствие уходит без reply, но всё равно после
> поста.
>
> **Почему не `getUpdates`.** Пока у бота установлен вебхук, метод
> `getUpdates` возвращает `409 Conflict: can't use getUpdates method while
> webhook is active`. Опрашивать Telegram из воркера нельзя — пришлось бы
> снимать вебхук и ломать всё направление TG → Discord. Воркер вместо этого
> опрашивает собственную таблицу `news_auto_forwards`, которую заполняет
> вебхук.

> **Вложенные ответы** требуют колонку
> `message_map_tg_to_ds.discord_thread_id` (см. 16.7.1). Без неё работает
> только первый уровень: ответы на пост новости. Ничего не уходит «в последний
> тред наугад» — при отсутствии контекста сообщение пропускается.

#### 16.7.5. Проверка

```powershell
# 1. Публикация новости (id реального сообщения из #news)
curl.exe -X POST https://escapebook-tg-bridge.<account>.workers.dev/bridge/news-publish `
  -H "content-type: application/json" -H "x-bridge-secret: <BRIDGE_SECRET>" `
  -d '{"source":"discord","discord_message_id":"123456789012345678","author":"nick","title":"Тест новости","text":"Тест новости","tags":[]}'

# 2. Комментарий в треде (thread_id — из ответа выше)
curl.exe -X POST https://escapebook-tg-bridge.<account>.workers.dev/bridge/discord-thread-comment `
  -H "content-type: application/json" -H "x-bridge-secret: <BRIDGE_SECRET>" `
  -d '{"thread_id":"<discord_thread_id>","comment_id":"999","author":"nick","author_nick":"Nick","text":"Проверка","attachments":[]}'
```

Ожидаемо: пост в канале публикации **без inline-кнопок** (снизу видна
нативная кнопка Telegram «Комментировать»), тред `💬 Обсуждение: …` в Discord
с приветствием от бота первым сообщением, приветствие от бота в группе
обсуждения примерно через 2 секунды — ответом на копию поста, а комментарий —
цитатой ответом на пост в группе обсуждения.

Типичные ошибки:

| Симптом | Причина |
| --- | --- |
| `403 Missing Permissions` при создании треда | У бота нет **Create Public Threads** / **Send Messages in Threads** |
| `400 auto_archive_duration` | Сервер не поддерживает 10080 — воркер сам повторит с 1440 |
| Нет нативной кнопки «Комментировать» | Канал не привязан к группе обсуждения (Настройки канала → Обсуждение) или кто-то добавил в пост свою inline-клавиатуру |
| Приветствия нет в группе | Не задан `TG_NEWS_DISCUSSION_ID` или бот не участник группы |
| `no such column: discord_thread_id` | Не применён `ALTER` (см. 16.7.1); ответы TG→DS не маршрутизируются |
| `unknown_thread` | Тред создан не воркером (например, старым `news-discord-bot`) — удалите старую ветку или запустите publish повторно |
| `thread_failed` | Бот не видит канал `#news` или не может создавать треды |
| Комментарии в канале, а не в группе | Не задан `TG_NEWS_DISCUSSION_ID` — используется канал публикации |
| Комментарий без reply на пост | Копии поста нет в `news_auto_forwards` (см. 16.7.1): смотрите `auto_forward candidate` / `auto_forward saved` в логах; `reason: origin_chat_mismatch` = переслали не из `#news` |
| Две ветки на одну новость | Одновременно работают `news-discord-bot` и новый путь: отключите `AUTO_CREATE_THREAD` у Node-бота |
| Новость не появилась | Не задан `TG_NEWS_CHANNEL_ID` / `DS_NEWS_CHANNEL_ID` или `news_threads` не создана (см. 16.7.1) |

#### 16.7.6. Упоминания Discord → Telegram

HF-listener заменяет Discord-разметку упоминаний на читаемый текст **до**
отправки в воркер, поэтому она работает во всех трёх направлениях: основной
чат, пост в `#news`, комментарий в треде новости.

| Discord | Telegram |
| --- | --- |
| `<@123456789>` и `<@!123456789>` | `@display_name` (из `message.mentions`, иначе из гильдии) |
| `<@&123456789>` | `@role_name` (из `message.role_mentions`, иначе из гильдии) |
| неизвестный пользователь/роль | `@user_<id>` / `@role_<id>` — текст не теряется |

`@everyone` и `@here` приходят обычным текстом и не трогаются. Функция —
`parse_discord_mentions` в `infra/discord-listener/app.py`.

> **Медиа новостей.** `escapebook-news` копирует картинки в R2; новый путь
> сохраняет `image_url` как есть (URL Discord/Telegram со временем истекает).
> Для постоянных картинок публикуйте новость через `escapebook-news` или
> добавьте R2-биндинг в bridge-worker.

> **Кто публикует.** Новый путь дублирует возможности `news-discord-bot` и
> `news-telegram-bot`. Держите включённым что-то одно: либо Node-боты
> (лента сайта + R2), либо listener + bridge-worker (обсуждения).






## 17. Диагностика моста Discord → Telegram (DS→TG)

Симптом: сообщения из Discord не появляются в Telegram, при этом Telegram → Discord
работает. Направления независимы:

| Направление | Кто выполняет | Что нужно |
| --- | --- | --- |
| TG → DS | Cloudflare Worker → Discord REST API (`DS_BOT_TOKEN`) | Worker + секреты Cloudflare |
| DS → TG | HF Space (`discord.py`) → Worker → Telegram Bot API | Worker + **живой** Space + Message Content Intent |

Исправный TG→DS ничего не говорит о DS→TG: ломается левая часть цепочки
(Space), а не воркер.

**Фактический адрес Space: `Selakoz/escapebook-discord-listener`** (не
`fireman777sasha/...` — такого пользователя на HF нет).

### 17.1. Проверка воркера (30 секунд, без секретов)

```powershell
curl.exe -i -X POST https://escapebook-tg-bridge.<account>.workers.dev/bridge/ds-to-tg `
  -H "Content-Type: application/json" `
  -d '{"ds_id":"1","ds_username":"probe","ds_nick":"Probe","text":"probe","message_id":"111111111111111111","attachments":[],"reference_message_id":null}'
```

| Ответ | Значение |
| --- | --- |
| `{"ok":true}` | Воркер исправен: `TG_CHAT_ID` задан, `TG_BOT_TOKEN` валиден, сообщение **реально ушло** в Telegram. Проблема в Space. |
| `{"ok":false,"reason":"tg_chat_id_not_configured"}` | `TG_CHAT_ID` пуст — см. раздел 14. |
| `{"ok":false,"reason":"telegram_send_failed"}` | Токен бота/права в чате; в Real-time Logs будет `telegram sendMessage failed: <status> <description>`. |
| `401 {"ok":false,"reason":"unauthorized"}` | В воркере задан `BRIDGE_SECRET`, а заголовок не совпал. |
| `{"ok":true,"skipped":true,"duplicate":true}` | Тот же `message_id` уже обрабатывался (дедупликация 5 минут). Повторите с другим `message_id`. |

> Тестовый POST отправляет настоящее сообщение в Telegram-группу — это
> единственный способ проверить всю цепочку воркера за один запрос.

### 17.2. Space: SDK, ZeroGPU и порт 7860

Space собран как **Gradio** (`sdk: gradio`, `app_file: app.py`) на бесплатном
**ZeroGPU** (`zero-a10g`). Из этого следуют два жёстких ограничения:

1. **Приложение обязано слушать порт 7860.** Без слушающего порта HF через
   30 минут убивает контейнер: `Runtime error — Launch timed out, workload was
   not healthy after 30 min`. Мост успевает подключиться к Discord и работает
   недолго, потом просто исчезает — ровно наблюдаемый симптом.
2. **ZeroGPU требует хотя бы один `@spaces.GPU`-обработчик, зарегистрированный
   в Gradio.** Сканер обходит зарегистрированные обработчики (`.click` /
   `.submit`), а не модуль: декоратор на функции, не привязанной к UI, ошибку
   `No @spaces.GPU function detected during startup` **не снимает**. Приложение
   без Gradio тоже не проходит.

Поэтому `app.py` поднимает минимальный `gr.Blocks` на `0.0.0.0:7860` с кнопкой
«GPU check» (пустая `@spaces.GPU(duration=1)`-функция, никогда не вызывается
сама) и текстовым статусом моста. Discord-клиент работает в фоновом потоке,
потому что Gradio 6 при старте поднимает Node/SSR-сервер и требует **главный**
поток (`signal only works in main thread`). Если Gradio недоступен (локальный
запуск, обычный Docker), вместо UI поднимается JSON health-endpoint на том же
порту, так что порт занят всегда.

Бесплатный аккаунт **не может** переключить такой Space на `cpu-basic`
(Dashboard отвечает: «Without a PRO subscription, you can't downgrade this Space
to cpu-basic»), поэтому ZeroGPU — единственный бесплатный вариант и обходить
требование `@spaces.GPU` нельзя.

### 17.3. Что должно быть в логах Space

`Dockerfile` не используется; `requirements.txt` содержит только `discord.py`,
`requests`, `python-dotenv`, а Gradio приходит из SDK. `log()` печатает с
`flush=True` (в Docker stdout буферизуется, иначе логи выглядят пустыми).

```
🔎 Worker reachable: GET /bridge/ds-to-tg -> HTTP 405
🚀 Starting Discord client...
🖥️ Gradio UI starting on :7860
* Running on local URL:  http://0.0.0.0:7860
✅ Discord bot is ready: <bot> (id ...)
📡 Monitoring channel ID: <id>
🧩 message_content intent requested: True
🔗 Worker: https://.../bridge/ds-to-tg
```

На каждое сообщение в канале:

```
📥 #news <ник>: text=24 chars, attachments=0, reply=False
📤 Sending to worker: ...
✅ Bridge OK for message <id>: {"ok":true}
```

### 17.4. Молчание listener: причины и их подпись в логах

| В логах | Причина | Исправление |
| --- | --- | --- |
| `⚠️ Dropped message ... empty text and no attachments` | **Message Content Intent выключен**: Discord отдаёт пустой `message.content` | Discord Developer Portal → Bot → Privileged Gateway Intents → **Message Content Intent = ON**, затем перезапустить Space |
| `⏭️ Ignoring channel <id> (DISCORD_CHANNEL_ID = ...)` | Бот приглашён, но пишет в другой канал (ветка/форум имеют собственный id) | Исправить `DISCORD_CHANNEL_ID` в настройках Space |
| `No @spaces.GPU function detected during startup` | Сломан Gradio-обработчик или удалён `@spaces.GPU` | Вернуть UI из `app.py` (см. 17.2) |
| `Launch timed out, workload was not healthy` | Никто не слушает 7860 | Проверить, что Gradio/health-endpoint стартовал |
| `❌ Gradio launch failed: ...` | Несовместимость версии Gradio (например, убранный аргумент `launch()`) | Смотреть текст ошибки; health-endpoint остаётся на 7860 |
| `❌ DS_BOT_TOKEN is not set` / процесс завершился | Не задан секрет Space | Settings → Variables and secrets |

### 17.5. Переменные Space

| Переменная | Значение |
| --- | --- |
| `DS_BOT_TOKEN` | токен бота (**Secret**) |
| `DISCORD_CHANNEL_ID` | id канала `#news`, только цифры |
| `AUTH_WORKER_URL` | `https://escapebook-tg-bridge.<account>.workers.dev`, **без** завершающего `/` |
| `BRIDGE_SECRET` | только если этот секрет задан у воркера (сейчас у воркера его нет) |

`AUTH_WORKER_URL` называется так исторически — это URL telegram-bridge-worker,
не auth-worker. Имя переменной менять не нужно: переименование потребует правок
в обоих местах.

### 17.6. Обновление Space

Space не деплоится из GitHub Actions: файлы загружаются вручную.

```powershell
hf upload <user>/escapebook-discord-listener infra/discord-listener . --repo-type space
```

После коммита Space пересобирается сам (~40 c). Проверка:

- вкладка **Logs** — строки из 17.3;
- статус `RUNNING` в шапке Space;
- на странице Space виден статус моста (`discord_ready: true`).


### 🔄 Keepalive-воркер для Hugging Face Space (`escapebook-hf-keepalive`)
- **Назначение**: Бесплатные Hugging Face Spaces засыпают после периода неактивности. Этот воркер отправляет GET-запрос каждые 5 минут (`*/5 * * * *`), чтобы поддерживать Space в активном состоянии и обеспечить бесперебойную пересылку Discord → Telegram.
- **Путь**: `infra/hf-keepalive-worker/`
- **Переменные**: `HF_SPACE_URL` хранится строго в `wrangler.toml` в секции `[vars]`. Задание его только в Dashboard приведёт к затиранию при деплое через GitHub Actions.
- **Секреты**: Не требуются.
- **Проверка**: 
  1. Открой `https://escapebook-hf-keepalive.fireman777sasha.workers.dev/ping` → ожидаемый ответ: `{"ok": true, "status": 200, ...}`.
  2. Cloudflare Dashboard → Workers → `escapebook-hf-keepalive` → Logs → Real-time logs → должно появляться `[Keepalive] ... ok=true` каждые 5 минут.

## 18. Синхронизация config.json и баннера в публичный репозиторий

Приватный репозиторий `Selakoz/EscB-Launcher_private` — источник истины, а
публичный `Selakoz/EscB-Launcher` содержит только релизы и файлы, которые нужны
игрокам: `config.json` и `assets/banner.png` (лаунчер читает их по Raw-ссылкам).

Workflow `.github/workflows/sync-public.yml` запускается при пуше в `main`,
если изменился `config.json` или баннер, и копирует **только** эти два файла в
публичный репозиторий:

| Приватный репозиторий | Публичный репозиторий |
| --- | --- |
| `config.json` | `config.json` |
| `Assets/banner.png` (в git путь с заглавной `A`) | `assets/banner.png` |

Исходники, инфраструктура, другие workflow и прочие файлы не синхронизируются.
Существующие deploy-workflow не затрагиваются.

### 18.1. Секрет `PUBLIC_REPO_TOKEN`

Workflow нужен доступ на запись в публичный репозиторий. Создайте
**Personal Access Token** с правом записи в `Selakoz/EscB-Launcher`:

- классический PAT — scope **`repo`**;
- либо fine-grained PAT — доступ только к репозиторию `Selakoz/EscB-Launcher`
  с разрешением **Contents: Read and write**.

Затем добавьте его в **приватный** репозиторий:
Settings → Secrets and variables → Actions → **New repository secret**:

| Имя | Значение |
| --- | --- |
| `PUBLIC_REPO_TOKEN` | PAT с доступом на запись к `Selakoz/EscB-Launcher` |

Без этого секрета шаг `Checkout public repo` завершится ошибкой.

### 18.2. Запуск и проверка

1. Внесите изменение в `config.json` или `Assets/banner.png` и запушьте в `main`.
2. Actions → **Sync public config and banner** → убедитесь, что job `sync`
   завершился успешно.
3. В публичном репозитории появится коммит
   `Sync config/banner from private repo` с обновлёнными `config.json` и
   `assets/banner.png`.
4. Если файлы не изменились, workflow пишет `No changes` и ничего не коммитит.

Для ручного запуска используйте **Run workflow** у этого workflow.