

## 启动

兼容 Node.js 12.20.2 / npm 6.14.11 及以上版本。MySQL 驱动和兼容依赖使用固定版本，锁文件采用 npm 6 可读取的 v1 格式；先执行 npm ci 安装依赖。

在此文件所在的文件夹打开终端，执行：

    npm ci
    npm start

未配置 .env 时保留 SQLite 本地模式。使用 MySQL 请按下节配置后启动。

然后访问 http://127.0.0.1:4173 。这是本地预览地址，未部署到公网。

代码语法检查：

    npm run check

可通过 PORT、HOST 环境变量指定端口与绑定地址；默认只监听本机 127.0.0.1。

通过宝塔 / Nginx 反向代理部署时，建议设置 `PUBLIC_ORIGIN=https://实际站点域名`（协议、域名及非默认端口，不含路径），并在代理中保留 `proxy_set_header Host $http_host;`。显式配置的 PUBLIC_ORIGIN 始终用于严格来源校验；未配置时，也允许现代浏览器标记为 `Sec-Fetch-Site: same-origin` 的同源请求经过 Host 改写的代理，但仍必须通过会话 CSRF 令牌校验，不信任任意 X-Forwarded-Host。其他域名应重定向到主域名。进程环境变量优先于 `.env`，修改后重启 Node 项目。

若账号面板显示来源校验失败，核对以上地址配置后点击“重试同步 / 获取最新记录”。待同步记录会留在本机，登录前显示服务器返回的具体原因；令牌过期时重试会重新连接会话，并在保留账号归属边界的前提下合并同步。无需清除浏览器存储。


### npm audit 与 Node 12 兼容边界

安装输出中的 funding 是资助提示；vulnerabilities 是依赖审计结果，不等于应用启动失败。当前为兼容 Node 12.20.2 固定 mysql2@3.14.4，npm 官方审计会报告两项已知问题：

- [GHSA-3f6p-5ww8-9rcr](https://github.com/advisories/GHSA-3f6p-5ww8-9rcr)：高危，恶意数据库端可要求切换为 mysql_clear_password，导致非 TLS 连接发送明文密码；上游从 3.22.0 修复。
- [GHSA-rgwj-5xj2-c3m3](https://github.com/advisories/GHSA-rgwj-5xj2-c3m3)：中危，启用 MySQL 协议压缩时可能因恶意压缩包耗尽内存；上游从 3.23.1 修复。

Collector 的连接池显式拒绝 mysql_clear_password 认证切换，并禁用 MySQL 协议压缩和 COMPRESS 协商；正常的 caching_sha2_password / mysql_native_password 认证继续使用驱动实现。远程数据库仍应启用 DB_SSL=true 并正确校验服务器证书。该防护仅覆盖通过本应用 MySQLArchiveStore 建立的连接，不会保护同进程其他代码自行创建的驱动连接。

**这是应用侧缓解，不是上游依赖升级，npm audit 仍会显示上述两项。** 官方 mysql2@3.23.1 和 3.24.6 均含 Node 12 无法解析的可选链语法，尽管其包元数据仍声明 node >=8；已用 Node 12.20.2 的真实加载验证。不要直接运行 npm audit fix 或 npm audit fix --force，以免升级后无法启动，也不要使用 --no-audit 隐藏问题。需要使用官方已修补驱动并清除这两项审计告警时，须先迁移到受维护的 Node 运行时，再升级 mysql2 并完成 MySQL 8.0.24 与登录／收藏回归。

## 日夜双主题

- 顶栏太阳／月亮按钮切换：日间采用和纸、朱印与御签的日式占卜视觉；夜间采用星月、金线与牌面的西方塔罗视觉。两套插画均随站点本地提供，不依赖第三方字体或图片服务。
- 夜间以轻量 CSS 表现点点繁星与缓慢闪烁；开启系统“减少动态效果”时停止装饰动画。主要标题、正文和表单文字按 CSS 视口宽度自适应，不按物理像素或设备型号硬编码，保留浏览器缩放。
- 首次访问跟随系统明暗偏好；手动选择后优先使用所选主题，刷新或重新打开仍保留，并同步同源的其他标签页。浏览器禁止本地存储时仍可临时切换。
- 主题仅保存在当前浏览器，与账号、收藏档案、筛选和导入导出分开；切换不重载页面、不清空搜索或未提交表单。全站主视觉、正文、导航、卡片、按钮、弹窗与插画文字统一使用本机宋体（SimSun / Songti SC / STSong / Noto Serif CJK SC）；正文、标签、下拉框、原生选项和按钮共用同一字号，标题保留统一层级。顶栏搜索以日夜按钮的字号和上下留白为基准，两个外框均为 44px 高；手机正文和控件使用 1rem，保留浏览器缩放。列表模式第一行并列中英文名，第二行显示类型、版本及获取方式。
- 首页新增随主题变化的“浅草御签／塔罗占卜”入口，支持抽取、重抽和查看文化参考。结果只保留在当前弹窗，关闭即清除，不写入收藏档案，不请求第三方服务。
- 日间参考[浅草寺官方 FAQ](https://www.senso-ji.jp/faq/)所述“观音百签”传统，使用七档本站模拟权重（17/35/5/4/3/6/30），不代表寺院实际签筒配比，也不对应原签号或签诗。
- 夜间仅从 22 张大阿卡纳中等概率抽取一张，正逆位各半，采用 Rider–Waite–Smith 编号（愚者 0、力量 VIII、正义 XI）。参考 [V&A 塔罗历史](https://www.vam.ac.uk/articles/tarot-cards)和 [RWS 馆藏记录](https://collections.vam.ac.uk/item/O1028247)。
- 签语、解读和符号牌面均由本站原创，仅作文化体验和自我反思，不提供现实预测，也不改变游戏掉率。随机优先使用浏览器 Web Crypto，不可用时采用本机伪随机。

## MySQL 接入

目标版本为 MySQL 8.0.24，同时支持更高版本，数据库使用 utf8mb4 / InnoDB。账号、密码哈希、会话、收藏档案、心愿单、计划、偏好和图鉴资料均保存在数据库；浏览器保留离线副本。前端仍通过同源 Node HTTP API 访问，数据库凭据仅保存在服务端。

1. 用数据库管理员账号创建专用库和应用用户（请替换密码；远程部署时将 localhost 改为实际应用来源主机）：

   ```sql
   CREATE DATABASE eorzea_archive CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
   CREATE USER 'eorzea'@'localhost' IDENTIFIED BY 'replace-with-a-strong-password';
   GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES
     ON eorzea_archive.* TO 'eorzea'@'localhost';
   ```

2. 将 .env.example 复制为 .env，推荐填写与 FF14WEB 兼容的 canonical 变量 DB_HOST、DB_PORT、DB_NAME、DB_USER、DB_PASSWORD，保留 DATABASE_CLIENT=mysql。旧 MYSQL_HOST、MYSQL_PORT、MYSQL_DATABASE、MYSQL_USER、MYSQL_PASSWORD 与 MYSQL_URL 仍兼容；URL 中的特殊字符需编码。DB_HOST、DB_PORT、DB_USER、DB_PASSWORD、DB_NAME 任一出现（包括空值）即整套使用 DB_* 身份配置，必须同时提供非空 DB_USER 和 DB_NAME，不会混用旧 MYSQL_* 身份或 MYSQL_URL；DB_HOST、DB_PORT 未设置时分别默认 127.0.0.1、3306，DB_PASSWORD 未设置时默认空密码，显式空密码也会保留。未使用 DB_* 身份时，单独 MYSQL_* 身份字段仍优先于 MYSQL_URL。部分数据库配置缺少用户名或库名会失败，不会静默回退 SQLite；未配置数据库变量时仍使用 SQLite。不要将 .env 提交到版本库。
3. 执行 npm ci、npm run db:migrate、npm run db:seed、npm start。正常启动也会自动检查迁移并幂等导入 catalog.json，无需重复手工导入；已存在的用户收藏不会被图鉴更新覆盖。MySQL 建表 SQL 是表前缀模板，应由应用按当前配置展开执行，不要直接 SOURCE 或手工导入 database/mysql/ 中的模板。
4. 执行 npm run db:health，或访问 /api/health；正常结果包含 database: "mysql"。无法连接时启动失败，不会静默回退 SQLite；运行中健康检查失败返回 HTTP 503。

已针对 MySQL 8.0.24 禁用不完整的 query attributes 协议协商，继续使用参数化预处理语句。远程数据库可设置 DB_SSL=true，启用服务器证书校验；私有 CA 用 DB_SSL_CA 指定 PEM 文件，只有启用 TLS 时才可配置 CA，不支持关闭证书校验。DB_CONNECTION_LIMIT 默认 10，DB_CONNECT_TIMEOUT 默认 10000 毫秒；对应 MYSQL_CONNECTION_LIMIT、MYSQL_CONNECT_TIMEOUT、MYSQL_SSL、MYSQL_SSL_CA 仍兼容，DB_* 按字段优先。迁移和种子导入使用数据库命名锁串行执行；档案保存使用同一连接内的事务与行锁，版本过期返回 409，防止多个窗口覆盖彼此的修改。

### 同数据库不同表

若与 FF14WEB 使用同一 MySQL 数据库，本项目使用独立表前缀，例如：

```dotenv
DB_NAME=ffxiv_hunt_control
DB_TABLE_PREFIX=collector_
```

配合 DB_HOST、DB_PORT、DB_USER、DB_PASSWORD 等连接字段使用；推荐为本项目准备独立的服务端数据库凭据。DB_HOST、DB_PORT、DB_USER、DB_PASSWORD、DB_NAME 任一出现（包括空值）时，默认表前缀为 collector_。只使用旧 MYSQL_* 或 MYSQL_URL 的现有身份配置保持空前缀，以继续访问原有数据；单独添加 DB_CONNECTION_LIMIT、DB_CONNECT_TIMEOUT、DB_SSL 或 DB_SSL_CA 等调优配置不会更改此前缀。不会自动改前缀或迁移现有数据。使用 DB_* 身份时，只接受显式 DB_TABLE_PREFIX，否则固定使用 collector_，忽略遗留 MYSQL_TABLE_PREFIX，避免环境残留切换到旧表。使用 legacy 身份时，按 DB_TABLE_PREFIX > MYSQL_TABLE_PREFIX > 空前缀选择。显式 DB_TABLE_PREFIX= 始终保留空字符串。前缀只允许空字符串或匹配 ^[a-z][a-z0-9_]{0,31}$，更改前缀会切换所访问的表，请先确认目标并备份。

默认 local 模式下，同库不同表不共享账号或会话；两站分别注册和登录。需要统一账号时，使用下文显式可选的 FF14WEB 共享认证模式，而不是合并 users 表。部署时使用不同主机名（可为不同子域名），不要只依赖端口或路径分站；Cookie 不按端口隔离。两站各自配置独立 Origin 与 CSRF 防护，保持前端同源访问各自后端，不使用通配 CORS；数据库凭据仅保存在服务端，并按各自实际业务需要授予最小库／表权限。

启动前会核对当前命名空间内可见的既有表结构、键、约束、触发器与入站外键，冲突时在首条建表语句之前拒绝；不会改造或接管 FF14WEB 的 users 表。元数据检查不是无条件的数据库安全隔离证明：MySQL 的信息模式受检查账号权限限制，[查看触发器元数据需要该表的 TRIGGER 权限](https://docs.oracle.com/cd/E17952_01/mysql-8.0-en/information-schema-triggers-table.html)。共库上线前，必须由可见完整拓扑的数据库管理员审计，确保 Collector 表没有触发器、没有来自其他站点的入站外键，也没有跨命名空间的外键；运行期间不得另行添加这些关联。不要为让检查“看得见”而给应用账号扩大另一站点的业务权限，也不要直接在业务库运行 FF14WEB 的完整初始化脚本。

### 可选的 FF14WEB 统一账号

默认 AUTH_MODE=local 继续使用收藏站独立账号。希望两站使用同一套账号时，可启用以下服务端配置；域名和库名必须替换为实际部署值：

```dotenv
AUTH_MODE=ff14web
FF14WEB_ORIGIN=https://hunt.example.com
DATABASE_CLIENT=mysql
DB_HOST=127.0.0.1
DB_PORT=3306
DB_NAME=ffxiv_hunt_control
DB_USER=collector_app
DB_PASSWORD=replace-with-your-database-password
DB_TABLE_PREFIX=collector_
PUBLIC_ORIGIN=https://archive.example.com
NODE_ENV=production
COOKIE_SECURE=true
```

- 两站必须连接同一 MySQL 数据库。FF14WEB 须已完成自己的正常安装并可通过 HTTPS 登录；收藏站不会初始化或修改原站的 users / auth_sessions。共享认证必须使用非空 Collector 表前缀，不支持 SQLite、空前缀或静默回退。生产必须使用固定、无账号密码／路径／查询的 HTTPS 原站 Origin，以及收藏站自己的 HTTPS PUBLIC_ORIGIN 和 Secure Cookie；仅非生产本机调试允许 loopback HTTP。
- 收藏站登录框接受原站用户名或 UID、原站密码和已启用的 6 位二次验证码。后端只向固定 /api/v1/auth/login 发起登录，rememberMe 固定为 false；不复制 bcrypt 密码、不绕过原站 TOTP，不代理注册、QQ 登录、验证码管理或密码重置。这些操作请前往原站完成。
- 原站 users.id 是稳定身份，收藏站建立独立 UUID 档案映射；相同用户名不会接管或合并已有本地账号。旧本地档案保持原样，需由用户先导出，再在目标统一账号中明确导入。只在登录时明确勾选后合并当前非演示访客的收藏，不合并其他已注册账号。
- 收藏站仅保存上游 token 的 SHA-256 引用；原始 access/refresh token 不返回浏览器、不写入收藏站表。每次受保护的档案读写都会只读检查原站真实 auth_sessions、用户存在／active 与到期，并验证本地身份映射。原站“退出所有设备”、删号、停用或会话到期后，收藏站下次访问拒绝旧会话；原站登录服务故障或会话数据库查询失败时返回 503，不把验证错误当作访客继续写入。账号过期降级后，客户端备份旧离线档案，不自动写进新访客。
- 收藏站 Cookie 为本机独立 HttpOnly / SameSite=Lax 会话，有效期不超过原站 access 会话（当前原站为 7 天）；写请求继续要求同源 Origin 与 CSRF。不共享宽域 Cookie、不把凭证放 URL，不启用通配 CORS。退出收藏站只注销当前收藏站会话，不擅自注销原站所有设备。
- **这是统一账号＋绑定真实上游会话，不是跨域自动免登。** 已在原站登录后仍需在收藏站登录一次；原站没有安全身份查询／单次交接接口，本版本不会从原站 localStorage、QQ 票据或不验证身份的用户列表推断登录。也不使用原站 refresh，以免与原站的刷新竞态及重放规则互相影响。
- 原站现有“普通退出”仅清除原站浏览器存储，不撤销服务端凭证；修改密码、启停 TOTP 也不自动吊销旧会话，收藏站不能承诺这些操作立即全站退出。要撤销全部会话请使用原站“退出所有设备”。停用被收藏站发现后当前本地绑定会清退；切回 local 或更换 FF14WEB_ORIGIN 也不会继续接纳此前的外部绑定。

数据库账号在 Collector 十张表的必要权限之外，只需对原站身份和会话列 SELECT，不需要读取密码哈希、TOTP secret 或写入原站表。例如由管理员执行（库名／来源用户为占位，先核对实际部署）：

```sql
GRANT SELECT (id, username, status)
  ON ffxiv_hunt_control.users TO 'collector_app'@'localhost';
GRANT SELECT (token, user_id, expires_at)
  ON ffxiv_hunt_control.auth_sessions TO 'collector_app'@'localhost';
```

注意原站本身以明文保存 access token；具有该列 SELECT 权限的 Collector 数据库凭据属于可信认证组件，必须妥善保护。仅在 Collector 表内保存哈希并不等于该数据库账号没有读取原站凭证的能力。不要扩大到原站密码／验证码列或授予原站写权限；如需更强权限隔离，应由原站提供受保护的身份校验接口，而非放开匿名用户列表。

### 本机已配置的开发实例

本次接入为本工作区准备了独立 MySQL 开发实例，监听 127.0.0.1:13306，应用库为 eorzea_archive、用户为 eorzea；随机密码已写入本机 .env，没有使用生产连接信息。MySQL 程序与持久化数据位于工作区的 work/mysql-8.0.24-runtime，启动方法见该目录的运行说明。该实例用于本机开发，程序和数据不随 GitHub 仓库分发；重启机器后需先启动 MySQL，再在此目录 npm start。发布到服务器时请自行准备 MySQL 8.0.24 或以上，并替换 .env 中的数据库地址和凭据。

### 兼容、迁移与备份

设置 DATABASE_CLIENT=sqlite、DATABASE_PATH=./data/eorzea.sqlite 可继续使用 SQLite 后端。支持内置 SQLite 的 Node 优先使用原生实现，Node 12 使用无需编译的 sql.js；数据库文件格式仍为 SQLite，目录与档案格式保持兼容。SQLite 文件模式只允许一个应用／运维进程同时打开同一文件，事务提交后持久化并保留回滚语义；MySQL 不受此单实例限制。切换后端不会自动搬运另一数据库中的账号和会话；已有收藏可通过网站的 JSON 导出／导入迁移，原 SQLite 文件不会被删除。需要保留整个账号数据库时，应先停写并备份，再按对应表结构迁移。

SQLite 备份前先停止使用同一数据库文件的应用，再执行 npm run db:backup。遇到数据库锁或未完成的 WAL／journal 时，先确认原进程已停止并使用原 SQLite 环境完成恢复与检查；不要直接删除数据库旁的日志文件。MySQL 请用官方客户端建立登录配置后生成一致性备份，避免把密码放进命令行。以下整库备份／恢复示例仅适用于本项目独占的 eorzea_archive 数据库；与 FF14WEB 共库时，须由管理员核对并显式选择本项目当前前缀的表单独备份和恢复，不要对共享库执行整库导入、覆盖恢复或手工全库迁移，以免影响另一站点的业务表：

    mysql_config_editor set --login-path=eorzea --host=127.0.0.1 --port=13306 --user=eorzea --password
    mysqldump --login-path=eorzea --single-transaction --no-tablespaces --set-gtid-purged=OFF --result-file=archive.sql eorzea_archive

独占库恢复示例：在 mysql --login-path=eorzea eorzea_archive 会话中执行 SOURCE /absolute/path/archive.sql;。不要将此整库备份导入 FF14WEB 共享库。恢复到空库时可能需要管理员临时授予 DROP 权限。备份包含账号和会话，应妥善保管。MySQL 模式下 npm run db:backup 会明确提示使用 mysqldump，不会生成误导性的 SQLite 备份文件。

共库且前缀为 collector_ 时，本项目的十张表为 collector_schema_migrations、collector_users、collector_catalog_items、collector_catalog_metadata、collector_exchange_offers、collector_profiles、collector_collection_entries、collector_sessions、collector_external_accounts、collector_external_sessions；自定义前缀时相应替换。mysqldump 必须在数据库名后显式列出这十张表，不能使用整库导出或模糊通配。恢复前核对备份只包含这些表，且目标数据库与表前缀一致；不得导入或覆盖 FF14WEB 的 users、会话或其他业务表。

### 验证

    npm run check
    npm test

默认运行 SQLite 回归；设置 MYSQL_TEST_URL 为一个预先创建、名称含 test 的专用测试库连接 URL 后，npm test 同时执行真实 MySQL 存储与 HTTP 集成测试；可用 MYSQL_TEST_TABLE_PREFIX 指定完整回归使用的表前缀。MYSQL_SHARED_TEST_URL 单独显式启用同库隔离测试，必须指向另建、名称含 test 的独立空测试库，不要复用生产库、实际 FF14WEB 数据库或 MYSQL_TEST_URL 的测试库。测试会写入测试数据；常规 MySQL 回归会幂等导入图鉴并删除自己创建的测试用户，不会 DROP 或 TRUNCATE 表；共享库测试只在开头确认完全空的专用库内建造测试表，结束后删除本轮自己创建的表，不会删除整个数据库。新增 MYSQL_AUTH_TEST_URL 只用于显式启用统一认证集成测试，同样必须指向专用的空 test 库；与其他测试库分别配置，避免现代 Node 并行测试时互相占用。未设置时仅运行无数据库的配置、登录委托和客户端边界测试。

## 已实现

- 按用户思维导图组织 12 类进度，共 3,414 个条目：136 件绝本武器、101 件战职肝武、55 件生产采集工具、355 个坐骑、584 个宠物、107 件鸟甲、886 首乐谱、475 张九宫幻卡、61 件面部配饰、52 件时尚配饰、401 套肖像教材和 201 个表情动作。九类普通收藏使用同步时的 API 全量列表，装备保留既有终阶段范围。
- 可兑换的独占物品列表：174 个条目，按双色宝石、金碟币、同盟徽章、兵团徽章和怪物狩猎的战利品组织。双色宝石包含 5.0、6.0、7.0 共 18 个地区。只将资料源所列获取途径均为对应货币兑换的收藏列入独占清单；活动限定兑换仍保留活动条件。
- 获取方式 → 资料片 → 强化／绝本系列 → 职业按顺序联动，只显示匹配选项，并自动清除失效的下游选择。筛选、搜索和进度统计使用完整目录；图鉴每批显示 96 条，可继续加载，避免数千张卡片同时阻塞页面。
- 全局中文/英文/职业缩写/系列/获取方式搜索，分类切换，已收藏/未收藏、资料片、获取途径、职业与系列筛选，多种排序，以及卡片/列表视图。
- 藏品详情包含 API 的说明、背景、引语、物品编号、交易状态、坐骑属性、宠物萌宠之王数据、幻卡点数、来源关联编号，以及可展开的完整原始 JSON；未提供的字段与 false、0 分开显示。
- 已收藏标记、心愿单、收集计划联动。标记收藏后自动移出心愿单，计划项显示完成状态。
- 本地偏好规划：按分类推荐未收藏目标，支持排除付费与优先心愿单，每次最多生成 3 个目标。
- 档案昵称、服务器备注、本地持久化、JSON 导入导出，以及有二次确认的清空操作。
- 塔罗采用 FF14 幻卡角色与召唤兽肖像，以翻牌与柔光揭晓；浅草御签以落签、轻摆与展开呈现。抽取时保留弹窗、背景与焦点，仅牌面播放动效，解读直接更新；系统开启减少动态效果时直接显示结果。
- 右上角网站修改公告，按日期展示功能更新、体验优化与问题修复；支持空状态、键盘导航、搜索快捷键、对话框焦点管理和减少动态效果。
- 藏品列表、心愿单、计划和详情按地区选择图片来源。背景与主题插画继续随项目提供，字体无需外部服务。

### 境外 WebP 分流

`/api/catalog` 及单项接口优先读取 `CF-IPCountry`，缺少时读取 `X-Country-Code`。中国大陆（CN）、未知地区和无地区码的请求使用本站图片。港澳台和其他已识别的境外地区优先使用 R2，缺图或浏览器加载失败时使用同名本地图。静态 `catalog.json` 始终使用本地图。

- 使用 Cloudflare 代理时，请启用 IP Geolocation 并让反向代理将 `CF-IPCountry` 传至 Node。确保源站仅接收可信代理的地区头，清除客户端自行提交的备用头。
- 使用 Nginx GeoIP2 时，在已配置访客国家码变量的代理段设置 `proxy_set_header CF-IPCountry "";` 和 `proxy_set_header X-Country-Code $geoip2_data_country_code;`。变量名按实际配置替换。未配置地区识别时所有访客仍使用本地图。
- 保留目录接口的 `Cache-Control: no-store`，避免跨地区复用。若代理额外设置 CSP，需允许 `img-src` 加载 `https://pub-e8764ea1aa4149bea4434ab409a5c6a0.r2.dev`。
- 更新图床时运行 `node scripts/import-r2-images.mjs <备份路径>`，检查生成的 `server/r2-images.json` 后随代码部署并重启 Node。只提交公开图片映射，原备份包含上传信息，请留在站点目录外。

## 武器与工具收录范围

- 战斗职业武器共 237 件：101 件历代肝武终阶段物品，覆盖黄道、元灵、优雷卡、义军、曼德维尔、幻影六个系列；136 件绝本武器，覆盖绝巴哈姆特、绝究极神兵、绝亚历山大、绝龙诗、绝欧米茄、绝伊甸、绝妖星乱舞七个系列。
- 生产采集工具共 55 件：五个强化系列各含八种制作职业和采矿工、园艺工、捕鱼人三种采集职业。导图要求的天钢、莫雯、宇宙均已覆盖，卢奇斯与辉煌作为原有补充系列保留。
- 按实际游戏物品独立记录，骑士剑与盾分别计数；本次收录系列终阶段，不包含每个中间强化阶段。后续版本新增阶段需要继续更新数据。
- 本轮新增 240 件真实条目；中文名按游戏物品编号或中文版 FFXIV Collect 核对，保留英文副标题及原始获取文本供检索。原有获取说明中的 117 条英文名称已中文化，任务、副本、商人、地点和货币按游戏表编号核对。详情可查看「中文名依据」。中文文本存在不等于该内容已经在国服开放，版本与可获取状态按国际服资料说明。
- 武器和工具按游戏物品 ID 与 API 匹配，279 件已更新真实社区持有率；13 面 API 未单列的骑士盾保留原资料，持有率使用空值并显示「暂无数据」，不冒充 0%。
- 本轮扩充前的 631 个条目 key 与本地档案格式完整保留；绝本和肝武拆分分类不会重置收藏、心愿或计划。旧 #weapons 地址兼容跳转到战职肝武。



## API 目录同步

在项目目录执行：

    npm run catalog:sync

命令获取九类普通收藏及装备列表的英文／简体中文数据，按分类和 API 编号匹配，保存完整返回字段并映射本地图片；全部校验成功后才原子替换 catalog.json。API 请求失败或本地图片缺失不会替换目录。既有 key、中文自定义名称、收藏档案及已收录的终阶段装备保留；API 缺少的条目保留并标注，不能据此当成删除或零持有率。原始列表缓存在被 Git 忽略的 data/collect-cache；新增条目应先补齐对应本地图片。

使用上次完整 API 缓存重建并校验图标映射：

    npm run catalog:sync -- --offline

重新生成当前目录的本地图片映射及文件大小、SHA-256 校验信息：

    npm run catalog:assets

列表与详情使用 `assets/` 中的本地 WebP 图片，乐谱与肖像教材缺少独立图片时使用现有共享图片；原始在线图片地址继续保存在 API 快照等来源字段中。当前 3,414 个条目映射至 2,243 个本地文件，页面展示无需连接外部图标服务。更新时一并部署 catalog.json 和 assets/，然后重启 Node 进程，使启动时的幂等种子导入和内存目录同时刷新；仅执行 db:seed 不会刷新已经运行的进程。旧浏览器刷新后即可继续使用原收藏记录。

API 未提供的说明或获取途径会明确显示缺失，肖像教材尤为常见；中文翻译不等于国服可获取。社区持有率是用户样本，不能用于推断掉落率或发布时间。

## 数据说明

首次访问会创建有明确标识的演示档案。点击「管理收藏档案 → 清空演示，开始收藏」即可从零记录。未连接游戏账号，不进行角色自动同步。收藏数据先写入当前浏览器的 localStorage，再同步到服务端数据库。注册账号后可在其他浏览器登录同步；未注册访客依赖当前会话 Cookie。离线修改会在恢复连接后重试，请定期导出备份。

副本掉落具有随机性；前置任务、队伍、货币、等级等条件以游戏内为准。九类普通收藏覆盖同步时的 API 列表，特殊装备仅收录终阶段，不代表完整游戏数据库。已有中文别称和用户更名保留，API 名称在详情中另列。

资料同步日期：2026-11-27。普通收藏通过九组英文／简体中文完整列表同步，逐组校验 count、results.length 和双语 ID 集合；本轮新增 2,783 条。沿用既有策略，暂不纳入 mounts-419（2026 圣芒星节）和 minions-560（2027 降神节），具体原因记录在 meta.apiSync.deferred。API 的版本号和 0% 持有率都不是活动开放标志，不据此自动排除其他收藏。

8.0 Evercold 尚未发售，官方公布正式发行日期为 2027-02-23。首页背景已更换为 8.0 官方预告插画；背景版本与已上线条目版本分开标注。

资料来源：

- FFXIV Collect 社区 API：https://ffxivcollect.com/api/ （简体中文参数 language=chs；卡牌接口为 triad/cards）
- API 文档：https://documenter.getpostman.com/view/1779678/TzXzDHM1
- 游戏图标：灰机 Wiki CDN https://huiji-public.huijistatic.com/ff14/ （游戏编号来自原始目录与 API 快照）
- 武器与工具系列/物品编号：FFXIV Collect 源数据 https://github.com/fae-industries/ffxiv-collect/tree/3d73861a4c811c1dc1290b2a003016d53e462d53/lib/tasks/relics
- 新增条目的中文游戏名：https://github.com/thewakingsands/ffxiv-datamining-cn/tree/ae29be8b21a32329e3356709422427540bf7e364 （按游戏表行 ID / 物品 ID 精确匹配，未按英文猜译）
- 背景插画：8.0 Evercold 官方媒体页 https://na.finalfantasyxiv.com/evercold/media/
- 最新补丁记录：https://na.finalfantasyxiv.com/lodestone/topics/detail/27a249e737d7b041332c7018949035b03d62c081
- 8.0 官方发行说明：https://na.finalfantasyxiv.com/evercold/

社区持有率来自 FFXIV Collect 用户样本，不代表掉落率或所有玩家的数据。

本项目为非官方同人原型，与 SQUARE ENIX 无隶属关系。游戏相关图像、名称及商标归各权利人所有。公开上线前请确认素材使用符合官方素材使用条款。

© SQUARE ENIX CO., LTD. All Rights Reserved.

## 文件结构

- index.html：页面入口
- style.css：视觉与响应式样式
- app.js：图鉴、收藏状态、筛选、规划与备份逻辑
- catalog.json：3,414 个条目的结构化资料、完整 API 快照、兑换路径、版本、中文名依据和图片来源
- assets/：背景、主题插画及压缩后的本地藏品图片
- server.mjs / server/：同源静态服务、账号与收藏 API、SQLite / MySQL 存储
- database/mysql/：由应用展开表前缀的 MySQL 幂等建表迁移模板；database/migrations/：SQLite 迁移
- .env.example：MySQL 连接和部署配置示例
- scripts/sync-collect-catalog.mjs / sync-collect-assets.mjs：可重复的数据同步与本地图片映射校验
- tests/：目录同步、双后端存储与真实 HTTP 集成测试

需要运行本项目 Node 后端，由同源静态服务提供本地图片；账号登录与跨设备同步还需要连接数据库。生产部署通过同源反向代理提供 HTTPS，设置 PUBLIC_ORIGIN、NODE_ENV=production 和安全 Cookie。
