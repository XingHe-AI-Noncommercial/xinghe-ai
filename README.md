# 招募系统 · Cloudflare Workers + D1

蔚蓝档案风格的抽卡招募系统。后端全部运行在 Cloudflare Workers，数据存在 D1，前端页面内联在 Worker 里。

> **开源许可证：MIT** —— 本项目遵循 [MIT License](./LICENSE)，可自由使用、修改、分发，需保留版权与许可证声明。详见仓库根目录 `LICENSE` 文件。

- 服务端负责：概率计算、扣石头、签到、pity、卡池过滤、抽卡流水
- 前端只显示服务端下发的概率字符串（如 `0.300%`），不参与任何计算
- 每 200 抽必出蓝转彩（5★）；连续 100 抽未出 UP 触发 UP 硬保底；十连最差为九白一蓝；普通/档案 pity 独立

本 README 以**纯网页开发（Cloudflare Dashboard）**为主——不需要本地终端、不需要 npm、不需要 GitHub。文末附本地命令行方式与 WorkBuddy 体验版说明。

---

## 〇、WorkBuddy 体验版（已上线，可直接打开）

无需 Cloudflare / GitHub，可直接访问（Node.js + 内置 SQLite，业务逻辑与本仓库完全一致）：

- 分享链接：`https://aad5df8f5dded64cc.app.workbuddy.host/?sharecode=ZHS3VGXE22`
- 玩家端：打开链接根路径 `/`
- 管理端：链接后加 `/admin/`，账号 `admin` / 密码 `Admin@123456`

实现文件：`server.mjs`（Node http 服务 + SQLite 模拟 D1）+ `dashboard/worker.js`（复用业务逻辑）+ `dashboard/init.sql`。数据库文件落在 `data/recruit.db`。

```bash
# 本地自行启动（Node 22+，零依赖）
PORT=3000 node server.mjs
```

> 注意：体验版数据存在沙箱本地文件，`data/` 被清理或环境重置后会回到种子状态；它是功能演示，不适合当作长期生产库。生产请用下面的 Cloudflare D1 方案。

---

## 一、网页开发（推荐，全程在浏览器完成）

适用场景：只有浏览器、无法用命令行、无法访问 GitHub。所有操作都在 Cloudflare Dashboard 里点选完成。

### 1. 新建 D1 数据库

1. 登录 https://dash.cloudflare.com → 左侧 **Workers & Pages** → **D1** → **Create database**。
2. 名称填 `ba-recruit-db`，区域随意，点创建。
3. 创建后进入数据库详情页，切到 **Console / 查询**（Execute query）标签。

### 2. 建表并写入种子数据（通常可跳过）

**现在 Worker 会自动建表**：把 `dashboard/worker.js` 部署并绑定 D1 后，第一次访问网站时，Worker 会检测数据库，若为空就自动建好全部表和种子数据（普通/档案/周年庆三个卡池、16 个全局角色 + 2 个周年 UP 角色、占位管理员）。**所以你一般不需要手动执行任何 SQL**，直接跳到第 3 步即可。已验证：空数据库首次请求后自动建表，中文卡池名/UP 正常显示。

**老库升级也会自动获得周年庆池**：周年池用独立的 `festival_seeded` 标记补全，老库更新后首次访问即自动插入周年池配置与专属 UP 角色；该标记只写一次，管理员手动删除后不会复活。

**老数据库会自动升级**：如果你是从旧版本更新（比如线上报 `no such column: pool_id`），无需手动改表。Worker 首次请求会自动给 `characters` 表补上 `pool_id` 列、补齐新增表和索引，并保留原有数据，幂等安全。已用旧版 schema 端到端验证：旧角色保留、新种子写入、抽卡/背包正常。

只有当你想**手动预置**数据库时，才需要下面的步骤：打开 `dashboard/init.sql`，把全部内容粘贴到 D1 查询框，点 Execute。`init.sql` 是纯 ASCII（中文以 `CAST(X'…' AS TEXT)` 十六进制写入，查询结果仍是中文），且以 `CREATE TABLE` 开头、无注释，SQL 可重复执行不会重复写入。

**如果手动执行时提示 `No SQL statements detected.` 或 `near "": syntax error at offset 0`**：这两个错误都是**粘贴带进了不可见字符**（零宽空格 U+200B / BOM），或光标停在空白处导致 D1 没读到语句——不是 SQL 本身的问题（文件已验证干净且可执行）。最省事的解法就是**跳过手动执行**：Worker 会自动建表。若坚持手动执行，请：

1. 确认粘贴位置是 **D1 数据库 → Console / 查询（Execute query）**，不是 Worker 代码框。
2. 粘贴后全选（`Ctrl/Cmd + A`）删除，改用**键盘重新输入**第一行 `CREATE TABLE`，或用 `dashboard/init-en.sql`（最朴素写法，无中文/CAST/注释，角色名与卡池名为英文，界面文案仍是中文）。
3. 注意：从聊天窗口/网页复制的文本可能含不可见字符，尽量从 zip 里直接用文本编辑器打开复制。

### 3. 新建 Worker 并粘贴代码

1. **Workers & Pages** → **Create** → **Workers** → **Create Worker**（可先保留默认的 Hello World）。
2. 进入 Worker 后点 **Edit code / Quick Edit**，打开网页版编辑器。
3. 选中默认代码全部删掉，把本仓库 `dashboard/worker.js` 的**全部内容**粘贴进去。
4. 点 **Deploy / Save and deploy**。

> 这个单文件已把三个 JS 模块合并、两个 HTML 页面内联，所以网页里只需这一个文件，不依赖静态资源上传。

### 4. 给 Worker 绑定 D1 数据库

1. 进入该 Worker → **Settings** → **Bindings** → **Add binding** → **D1 database**。
2. Variable name 必须填 **`DB`**（代码里用的是 `env.DB`，名字写错会报错）。
3. D1 database 选第 1 步创建的 `ba-recruit-db`，保存。
4. 绑定后重新 **Deploy** 一次使配置生效。

### 5. 打开并初始化

- 玩家端：`https://<你的worker名>.<你的账号>.workers.dev/`
- 管理端：同域名后加 `/admin/`

首次登录管理端：账号 `admin`，密码 `Admin@123456`。**登录后立即在页面底部「修改管理员密码」改掉。**

到管理端把两个种子卡池的结束时间改成真实时间窗（种子默认到 2100 年，仅为让部署后立即可用）。

### 网页开发的日常修改

- 改逻辑或页面：进 Worker 的 **Edit code**，直接改 `dashboard/worker.js` 对应的内容，Deploy 即生效（有即时预览，不影响线上流量）。
- 改数据：进 D1 的 **Console** 用 SQL 改，或用管理端 `/admin/` 的界面配置卡池。
- 每次改完 D1 绑定或变量，记得重新 Deploy。

---

## 二、本地命令行开发（可选）

需要 Node.js 18+。适合想用 Wrangler 本地热更新、Git 版本管理的情况。

```bash
cd ba-recruit-cf
npm install

# 本地 D1 迁移（本地不需要真实 UUID）
npx wrangler d1 migrations apply ba-recruit-db --local

# 启动本地服务
npm run dev
# http://localhost:8787/    玩家端
# http://localhost:8787/admin/  管理端
```

本地数据库在 `.wrangler/state/`，不提交 Git。

部署：

```bash
npx wrangler d1 create ba-recruit-db          # 把输出的 UUID 填进 wrangler.toml 的 database_id
npx wrangler d1 migrations apply ba-recruit-db --remote
npx wrangler login && npm run deploy
```

此方式用 `src/` 多模块 + `public/` 静态资源（`[assets]` 绑定），与网页单文件版功能一致，二选一即可。

### 若用 Cloudflare Workers Builds（连接 GitHub 自动部署）

常见报错 `/bin/sh: 1: public: not found`，原因是把 **Build command 错填成了 `public`**。正确配置：

| 字段 | 正确值 |
|---|---|
| Build command | **留空**（平台会自动执行 `npm clean-install`） |
| Deploy command | `npx wrangler deploy` |
| Root directory | 留空（仓库根目录即项目根，`public/` 是静态资源目录，不是根目录） |

另一个必改项：`wrangler.toml` 里 `database_id = "REPLACE_WITH_YOUR_D1_DATABASE_ID"` 是占位符，部署到 `wrangler deploy` 会因 D1 绑定无效而失败。先 `npx wrangler d1 create ba-recruit-db` 拿到真实 UUID 填进去，再推送/部署。若无法访问 GitHub 修改该文件，请改用第一节的纯网页方式（把 `dashboard/worker.js` 粘贴进 Quick Edit，并在设置里绑定 D1 变量 `DB`）。

---

## 三、目录结构

```
ba-recruit-cf/
├── dashboard/
│   ├── worker.js       # 单文件版：合并模块 + 内联 HTML，供 Dashboard 粘贴
│   └── init.sql        # 建表 + 种子数据，供 D1 控制台执行
├── src/
│   ├── index.js        # Worker 入口：路由 + 公开接口 + 管理端接口
│   ├── gacha.js        # 服务端抽卡算法（ppm / 100 抽保底 / 十连九白一蓝）
│   └── crypto.js       # Web Crypto：PBKDF2 密码、会话令牌、Cookie
├── migrations/
│   └── 0001_init.sql   # 与 dashboard/init.sql 内容相同（Wrangler 迁移用）
├── public/
│   ├── index.html      # 玩家端（招募选择页 → 抽卡页 → 演出）
│   ├── admin/index.html# 管理端（登录 / 卡池配置 / 抽卡流水 / 改密码）
│   ├── manifest.webmanifest # PWA 清单（可安装为 Web 应用、竖屏启动）
│   ├── sw.js           # Service Worker（离线缓存壳，API 不缓存）
│   ├── icon-192.png / icon-512.png / apple-touch-icon.png # PWA 图标
├── wrangler.toml       # 命令行方式配置（网页方式不需要）
└── package.json
```

> `dashboard/worker.js` 由 `src/*.js`、`public/*.html` 及 PWA 资源（manifest / sw / 图标）合并内联而来。若修改了多模块源码，需重新生成单文件版；仅网页开发可直接改 `dashboard/worker.js`。

---

## 四、接口一览

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/public/pools` | 当期卡池列表（公开，只返回 enabled=1 且在时间窗内的池） |
| GET | `/api/public/announcement` | 顶部公告横幅文字（公开，管理员设置；空则前端隐藏） |
| GET | `/api/public/leaderboards` | 今日三榜（赚钱/抽卡/欧皇各取今日前5）+ `me` 我的今日战绩；北京时间自然日 |
| GET | `/api/me` | 玩家资料（stones / pity / 签到 / 点数 / needsName），身份由 IP 派生 |
| POST | `/api/me` | 首次/修改取用户名 `{nickname}`（≤20字），新玩家 needsName=true 时前端强制先填 |
| POST | `/api/auth/signin` | 每日签到 +24000，可同时改昵称 |
| POST | `/api/minigame/play` | 小游戏结算 `{game:'rps'\|'dice'\|'flip', choice?/guess?/moves?}`；猜拳/骰子服务端随机判定，翻牌按步数校验；通关 +600 stones，不限次数 |
| POST | `/api/gacha/draw` | 抽卡 `{poolId, count:1\|10, selectedUp?}`，`selectedUp` 为档案/周年池定向 UP 名；服务端计算结果，角色进背包；返回 `reveal`(签名光色 gold/blue)、`blueToGold`、`guaranteed`(百抽保底) |
| GET | `/api/inventory` | 我的背包：`items`(逐张) + `grouped`(按角色名合并，含 count/ids) + byStar |
| DELETE | `/api/inventory/:id` | 删除背包中某个角色 |
| GET | `/api/inventory/export?format=txt\|json` | 导出我的背包 |
| POST | `/api/admin/login` | 管理端登录 |
| POST | `/api/admin/register` | 首次注册管理员（全站仅一个） |
| POST | `/api/admin/logout` | 退出登录 |
| GET | `/api/admin/session` | 会话校验 |
| GET/POST | `/api/admin/announcement` | 读取 / 设置顶部公告横幅 `{text}`（最多 300 字） |
| GET/POST | `/api/admin/pools` | 卡池列表 / 新增更新 |
| POST | `/api/admin/pools/:id/toggle` | 启用/停用卡池 |
| DELETE | `/api/admin/pools/:id` | 删除卡池（不影响背包角色） |
| GET | `/api/admin/draws?limit=200` | 抽卡统计（按玩家+日期+卡池聚合：总抽/各星级/UP/最后时间） |
| GET/POST | `/api/admin/characters?poolId=` | 角色列表 / 新增更新（所有池所有星级） |
| DELETE | `/api/admin/characters/:id` | 单选删除角色 |
| DELETE | `/api/admin/characters/all` | 一键清空全部角色（所有池、所有星级） |
| POST | `/api/admin/characters/import` | 一键导入角色（特殊格式 JSON 数组） |
| GET | `/api/admin/ai-prompt` | 特殊格式提示词（供 AI 生成角色 JSON，管理端可一键复制） |
| POST | `/api/admin/test-stones` | 发放测试额度 `{amount, uid?, nickname?}`，可指定用户名（不可重复），单次上限 48000 |
| GET | `/api/admin/inventory?uid=` | 背包管理（全部或指定玩家） |
| DELETE | `/api/admin/inventory/:id` | 管理端删除背包角色 |
| GET | `/api/admin/export?type=characters\|inventory&format=json\|txt` | 导出角色/背包 |
| POST | `/api/admin/password` | 修改管理员密码 |
| GET/POST | `/api/admin/rates` | 管理员专属爆率 `{poolId, r5?, r4?, r3?, r2?, upRate?, clear?}`；仅管理员自己抽卡生效，不影响普通玩家 |

## 五、关键规则

- 卡池列表只来自 `/api/public/pools`，只返回当期池；不显示历史池、未开启池、enabled=0 的池。
- **本次更新一次性重置**：Worker 首次请求会清空所有玩家数据（石头/背包/pity/抽卡流水/小游戏收入/测试额度）并删除全部卡池，让所有卡池回到「卡池未定」——管理端不新建并启用卡池，玩家端就一直显示「卡池未定」且无法抽卡。此重置由 `app_meta.data_reset_tag` 标记**只执行一次**，重启/再次部署不会重复清空玩家后来产生的数据；管理员账号密码、角色库不受影响。SQL 结构无任何改动。
- **今日三榜**：玩家端首页三个榜单入口（💰赚钱 / 🎴抽卡 / 🍀欧皇），各取**北京时间今日成绩前 5 名**。**赚钱榜=今日所有实际所得石头 = 小游戏奖励 + 签到(24000) + 管理员发放**（抽卡不算收入）；**抽卡榜=今日抽卡张数（抽 1 次也计入）**；**欧皇榜=今日每张抽卡按星级权重累加计分**（5★=5 > 4★=4 > 3★=3 > 2★=2 > 1★=1，分高者靠前，5★ 限定即最高权重）。带「我的今日战绩」并高亮自己，列出赚钱明细（小游戏+签到+发放）与欧皇分。按 `date(created_at/1000,'unixepoch','+8 hours')` 判定今日，跨天自动清零。
- 概率由服务端按 ppm 存储并格式化后下发，前端只显示。
- **蔚蓝档案官方卡池模拟器**：顶部左上角「BA」按钮切换。**不点按钮即为开发者卡池**；点击后进入 BA 官方模式，可选 **国服 / 日服 / 国际服**，提供「常驻招募」「FES 招募」两池，**概率与官方完全一致**（常驻 3★ 3% / 2★ 18.5% / 1★ 78.5%，UP 3★ 0.7%；FES 3★ 6% / 2★ 18.5% / 1★ 75.5%），十连第 10 位保底 2★+，200 抽天井必得 UP。该模式为**免费模拟**（不消耗石头/体力，结果不入背包/榜单）。
- **学生名单自动同步**：BA 模式名单从 SchaleDB 自动同步（按服务器过滤 `IsReleased`、按 `StarGrade` 分层），24 小时缓存；配置 **3 个备用源**（GitHub raw → jsDelivr 镜像 → SchaleDB 官网），全部失败回退内置名单。卡池条可点「同步」手动刷新（5 分钟内不重复拉取）。开发者卡池概率仍由管理端单独配置，与 BA 模式互不影响。
- **BA 卡池秒开**：进入 BA 模式、切换服务器、BA 抽卡都**只读缓存/内置名单，不再等待多源网络同步**（实测接口 2–11ms）。前端点击「BA」立即用占位卡池渲染（官方概率文案直接显示、UP 名标注「名单加载中…」），真实名单在**后台异步静默同步**，成功后自动替换，失败也不影响已进入的页面。
- **管理员专属爆率（仅自己生效）**：管理端每个卡池设置的概率影响所有玩家；另新增一组「**我的专属爆率**」（勾选启用 + 5★/4★/3★/2★/彩升4★），存于 `app_meta.admin_rates`，**仅管理员登录态抽卡时覆盖该卡池概率，普通玩家始终用卡池全局概率**。管理员玩家端招募页会显示金色「我的专属爆率（仅自己生效）」标注，普通玩家看不到也不受影响；可随时「清除专属」回退。BA 官方卡池概率固定为官方值，不受此设置影响。不改 `pools` 表结构、不动管理员账号密码。
- **背包随机 UID**：`inventory` 新增 `char_uid` 列，每张抽到的角色生成独立随机 16 位十六进制 UID（与玩家 UID 无关），背包展开与 TXT/JSON 导出均显示；老数据由一次性迁移（`app_meta.char_uid_filled_v1`）回填。
- **测试额度发放修复**：指定 UID 但格式非法、或指定用户名不存在时**明确报错**，不再静默回退发给管理员自己；留空才发给当前 IP 玩家。可给任意玩家（按用户名或 UID）发放，不限管理员本人。
- **整体界面（全面模仿《蔚蓝档案》招募界面）**：浅色系（淡蓝/淡粉渐变 + 三角几何底纹）。顶部为「招募成员」栏（返回箭头、标题 + ?、资源胶囊：体力/青辉石 stones/设置/主页）；左侧为**竖排卡池 banner 列表**（彩色渐变缩略 banner，点击切换）；中央为**大 banner 展示区**（角色名大字水印 + 光环 + 「招募概率 UP!」标签 + UP 角色卡 + CV/星级）；底部为卡池信息、双 UP 选择、概率说明，以及蓝色「招募1次」/金色「招募10次」斜切按钮与招募点数。全部为纯文字/CSS 绘制，不填图片。
- **抽卡演出（逐帧对照《蔚蓝档案》真实招募录像重做）**，五个阶段：
  1. **加载**：浅蓝三角几何底纹 + 旋转青色光环徽章 +「招 募 中」。
  2. **签字批准 + 光色预告 + 蓝转红/蓝转彩**：浅蓝斜纹 + 彩虹光斑背景，双角色头像带红色光环举卡签名板，「请 签 字 批 准 ！」，可拖动签字或点「跳过签名」。签名时背景光色由服务端预告本轮结果：**彩光 = 本轮有 4★/5★，蓝光 = 本轮无高星**。若触发转场，签字完成后播放流畅过渡：蓝光同心圆旋转收束 → 中心爆闪 → 扩散成转场色并浮现大字，随后揭晓翻盘的高星卡（可跳过）。
     - **蓝转红**：蓝光翻盘出 **4★（红卡）**，转场为红色光晕 + 红渐变「蓝 转 红 ！」，概率 **5%**。
     - **蓝转彩**：蓝光翻盘出 **5★（彩卡/限定）**，转场为彩光 + 彩虹大字「蓝 转 彩 ！」，概率 **1%**（很稀有）。
     - **保底**：**累计抽数每跨过一个 200 的倍数必触发一次蓝转彩（5★）**（服务端用现有 `total_pulls` 判定，SQL 结构不变）；若池内无 5★ 角色则降级为蓝转红。转场属额外赠送，不重置/不计入 pity。
     - **概率两次下调**：先 18%→8% / 7%→3%，再调到 **蓝转红 5%、蓝转彩 1%**、彩保底 200 抽；卡池基础 4★ 概率经一次性迁移（`app_meta.rate_adjust_v1`）减半（老库/新库各执行一次）。管理员账号密码与表结构均未改动。概率已在招募页显著公示。
  3. **卡背待翻**：**蓝紫渐变舞台 + 交叉几何碎片飘动**，10 张**白色文件卡背面**（回形针 + 蓝色标签条 + 准星圆环 + 横线填写区），按稀有度泛光；右上角「跳过 ≫」。
  4. **逐张揭晓 + 稀有爆发**：按抽卡顺序一张张翻开文件卡展示角色名/星级（1★白 / 2★蓝 / 3★紫 / 4★红 / 5★彩）；出 4★/5★ 时触发**金色同心圆环 + △▲△ 三角 +「新品登场」金光爆发**，5★/限定另走彩虹光专场。
  5. **结果页**：**深色夜幕渐变 + 三角底纹 + 横向金色光带扫过**，金色带星「特 别 招 募 ！」标题，两排各 5 张白色文件卡（回形针 + 准星 + New 角标 + 稀有度边框/背景 + 深色星级底板 + UP/限定徽章），金卡/彩虹卡发光。左下「确认」返回，右下「再来一次」再花 1200 stones 十连（先弹 BA 风格「通知」确认框，石头不足会提示）。
  - 仍保留卡池、消耗/余额、保底进度与招募点数信息，其他功能（背包/榜单/小游戏/公告等）一个未删。全程可「跳过 ≫」一键翻开全部卡面直达结算。
- **手机模式（方向锁定，默认强制竖屏）**：顶部栏手机图标按钮可开关，开启后旁边出现**方向切换按钮**（横屏图标 ⇄ 竖屏图标）。**默认强制竖屏**（手机实测竖屏体验更佳）：开启后横屏时全屏显示「请旋转手机至竖屏」提示（带旋转动画），点「仍要横屏查看」可临时放行；竖屏或桌面自动隐藏。点方向按钮可切换为强制横屏（此时竖屏会提示旋转至横屏），方向偏好存本地（`ba_phone_orient`）。若已将本页安装为 Web 应用（standalone），浏览器支持时会调用屏幕方向 API 锁定对应方向，否则回退到提示层。桌面默认不触发提示。
- **PWA（安装为 Web 应用）**：`public/` 内含 `manifest.webmanifest`（`display:standalone`、`orientation:portrait`、名称/主题色/图标/「开始招募」快捷方式）、`sw.js`（缓存壳让页面离线可打开；**`/api/*` 数据接口始终实时直连、不缓存**）、192/512/apple-touch 图标。浏览器支持时顶部会显示安装图标，也可从菜单「添加到主屏幕 / 安装应用」安装。PWA 快捷方式 `/?pwa=1&go=gacha` 直达招募页。
- **首次使用引导**：移动端首次进入且非 PWA 独立模式时，弹出「建议先添加到主屏幕」引导，说明手机上竖屏体验更佳、系统已做竖屏适配与方向锁定，以及普通浏览器地址栏无法隐藏会占屏导致按钮遮挡/演出挤压，并给出三步安装说明；支持「一键安装」（系统提示可用时）或「仍用浏览器打开」。用户选择后写入 localStorage，不再重复弹出。
- **手机分辨率适配**：竖屏（窄屏）为推荐模式，卡池 banner 变横向滚动、主体缩放、顶部栏自动换行，避免窄屏挤压；横屏（低高度）仍自动压缩顶部栏/banner/按钮间距。手机模式见上条。
- **每日体力**：每人每天 **999** 体力（北京时间自然日重置），**单抽或十连均只消耗 1 点**。顶部资源栏「⚡ 体力」胶囊实时显示 `剩余/999`，耗尽后招募按钮禁用并提示「请明天再来」。**管理员体力无限（显示 ∞）**、不校验不扣除。体力存于现有 `app_meta` 键值表（`stamina_<uid>` = `{day,used}`），**不改任何表结构、不动管理员账号密码**。结果页「今日还能抽」按 stones 与体力的较小值计算。
- **右上角 GitHub 直达**：顶部栏 GitHub 猫图标按钮，点击在新标签页打开仓库 `https://github.com/XingHe-AI-Noncommercial/xinghe-ai`。
- **角色权重（各卡概率）**：`characters` 表有 `weight` 列（默认 100），管理端可对每张卡单独设置；同星级内按各卡权重比例抽取，权重 0 永不被抽到。此设置影响所有玩家，老库升级自动补列。
- **顶部公告横幅**：管理端「顶部公告横幅」区设置文字（最多 300 字，支持换行），玩家端页面最上方以「公告」标志 + 文字显示；留空则自动隐藏。存于 `app_meta.announcement`。
- 普通/档案/周年庆 pity 各自独立，切换卡池不重置、不互相影响。
- **保底计数 = 「连续未抽到 UP 的抽数」**：页面显示的「距下次 UP 保底 = 100 − 当前池 pity」每抽递减，**只有抽到 UP 角色（4★UP 或 5★限定/定向命中）才清零重新计**；出普通 1★/2★/3★/非UP 4★ 不会重置，数字稳定递减，不再忽大忽小。连续 100 抽仍未出 UP 时第 100 抽触发硬保底强制出彩并清零（防止极端非酋、避免 pity 卡在 100 反复触发）。三池独立计。页面已标注「仅抽到 UP 才重置 · 各池独立计」。
- 保底数字统一取服务端返回的 `pity`（按 `pool.type`），避免自定义卡池因 `id≠type` 读错进度。
- **周年庆/FES 卡池**（`type=festival`）：4★ 初始种子 1.200%（首次访问经迁移减半至 0.600%，可在管理端调整）；当期两个 FES UP，玩家进入后**从两位 UP 中选一位定向提升**（`upRate` 生效概率，默认 80%），另一位仍可能歪出。沿用 **200 抽必出蓝转彩（5★）**、连续 100 抽未出 UP 硬保底、十连保底九白一蓝。周年池在老库升级后自动获得一次，删除后不复活。
- **档案池双 UP 定向**：档案池（`type=archive`）同样支持进入后从两位 UP 中选一位提升概率；不选则按原逻辑均匀随机。
- 界面为**纯文字展示**（无立绘图片填充）：卡池 UP、抽卡翻牌、彩卡专场均以角色名 + 星级文字呈现。背包可点遮罩空白处或按 `Esc` 关闭。
- 抽卡结果、石头、签到日期、流水都写进 D1，前端 localStorage 不保存这些数据。
- **玩家身份由 IP 派生**（`CF-Connecting-IP` → SHA-256 → uid），石头/背包按 IP 保存：同一 IP 始终是同一个玩家，无需注册或 Cookie。
- **首次取用户名**：新玩家首次进入强制弹出输入框取昵称（存 `users.nickname`），填完才能招募；`needsName` 标志区分是否已取过，之后可在签名等处显示。老玩家不受影响。
- **小游戏赚石头**：玩家端「🎮 小游戏赚石头」入口含猜拳、翻牌、掷骰三个玩法，每通过一次得 **600 stones、不限次数**。猜拳/掷骰由服务端密码学随机判定（防伪造），翻牌为前端配对、完成回报步数由服务端校验；发奖与审计写 `minigame_logs` 表（老库自动建表，无需手动 SQL）。
- **抽卡结果聚合展示**：管理端「抽卡统计」按玩家+日期+卡池分组，不再逐条平铺；玩家端背包按角色名合并显示张数（每种角色一条），可展开逐张删除，避免翻不到底。导出 TXT/JSON 仍为逐张完整记录。
- **角色自定义**：管理端可为每个卡池定义 1–5★ 全部角色（`pool_id=global` 表示全局）；某卡池未定义某星级时，回退到全局同星级角色。每张卡可设 `weight` 权重控制抽到概率（见上）。管理端星级下拉可直接选 **5★（彩色）**，保存后自动置为限定并进入 5★ 概率通道。
- **背包**：每次抽卡的角色写入 `inventory` 表并保存角色名/星级/来源卡池快照；玩家可删除自己的、管理端可删除任意；**删除卡池不会删除背包中的角色**。背包可导出 TXT/JSON。
- **测试额度**：管理端每次最多发放 48000 石头（超过自动截断），可重复发放，有 `stone_grants` 审计表记录；可按**用户名**（用户名不可重复，需玩家已取过名）或 UID 指定目标，留空则发到管理员当前 IP 玩家；发放记入今日赚钱榜。
- **限定角色 = 5★**：管理端可把任意角色勾选为「限定」（`characters.is_limited=1`，老库自动补列），或直接把星级设为 5★（自动视为限定）。卡池新增 `r5`（5★独立概率，默认 0 关闭，管理端可配置），5★ 命中时必从**全库所有限定/5★角色**中按权重抽取，与当前池星级覆盖无关。抽到 5★ 显示彩色五星与「限定」标注，是欧皇榜最高权重。限定/5★ 角色只走 5★ 通道，不作为普通 1–4★ 重复出现。
- **卡池 UP 从现有角色中选择**：管理端卡池配置的 UP 不再是手填 JSON，而是从当前已有角色多选（最多 2 个），支持 5★ 彩色徽章；已删除角色会以占位形式保留，避免旧配置丢失。
- **普通/档案池补回**：一次性重置曾清空全部卡池，本版用 `app_meta.pools_restored_v3` 标记补种缺失的普通/档案/周年庆三池（`INSERT OR IGNORE`，不覆盖已有配置）；之后管理员主动删除不会复活。
- **管理员登录态**：管理员通过 `ba_admin_session` Cookie 自动登录（管理端与玩家端通用）。登录状态下玩家端昵称自动注册为专属保留名 **XingHe-AI**（普通玩家不可注册此名，且用户名全站不可重复），石头显示为 **∞ 且抽卡不扣费**。这不改动管理员账号/密码逻辑。
- **周年庆池修复**：一次性数据重置曾误删周年庆池，本版在重置后用 `app_meta.festival_restored_v2` 标记补种一次；之后管理员若主动删除周年庆池不再复活。
- **角色删除**：管理端支持单选删除（单个角色）和一键清空全部角色（带二次确认）。清空后不会因 Worker 重启而自动恢复默认角色（种子只写一次）。
- **一键导入（特殊格式）**：提示词为通用模板，含 `{{THEME}}` 主题、`{{COUNT}}` 角色数量、`{{LIMITED}}` 5★ 数量、`{{POOL_ID}}` 卡池ID 四个可替换值；管理端填好后点「复制提示词（自动替换变量）」即可直接发给 AI。生成的特殊格式 JSON 数组粘贴到导入框点「一键导入角色」即可。格式为 `[{"name":"星野","star":4,"is_up":1,"is_limited":0,"pool_id":"global","weight":100}]`，`star` 支持 1/2/3/4/5；`is_limited`、`pool_id`、`weight` 可省略（省略时分别为 0、输入框填写的卡池ID、默认权重 100）。
- 管理员账号仍为注册制、全站仅一个，账号/密码逻辑未改动。

## 六、兼容性说明

Worker 使用 ES module 语法 `export default { async fetch(request, env) {} }`，只调用 Web APIs（fetch、Web Crypto、Response），不使用 Node.js 内置模块；`compatibility_date = 2026-12-11`，无需 `nodejs_compat`。D1 使用 `env.DB.prepare(sql).bind(...).all()/.run()/.batch()`，均为当前 Workers 绑定 API。Cloudflare Dashboard 的 Quick Edit 基于 VS Code for Web，支持多模块与即时 Edge 预览；本项目的单文件版不需要多模块即可运行。

## 七、许可证

本项目遵循 **MIT 开源协议**（MIT License），完整许可证文本见仓库根目录 [`LICENSE`](./LICENSE) 文件。

```
MIT License

Copyright (c) 2026 XingHe-AI

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

即：可自由使用、复制、修改、合并、发布、分发、再许可及出售本软件副本，唯一要求是保留上述版权声明与许可证声明；软件按「原样」提供，不作任何担保。
