# 招募系统 · Cloudflare Workers + D1

蔚蓝档案风格的抽卡招募系统。后端全部运行在 Cloudflare Workers，数据存在 D1，前端页面内联在 Worker 里。

- 服务端负责：概率计算、扣石头、签到、pity、卡池过滤、抽卡流水
- 前端只显示服务端下发的概率字符串（如 `0.300%`），不参与任何计算
- 第 100 抽必出彩后按 `up_rate` 升 4★；十连最差为九白一蓝；普通/档案 pity 独立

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

### 2. 建表并写入种子数据

打开本仓库 `dashboard/init.sql`，把**全部内容**复制粘贴到 D1 的查询框，点 **Execute / Run** 执行。

执行成功后应看到 `users`、`user_pity`、`pools`、`characters`、`draw_logs`、`admins`、`admin_sessions` 等表，以及 2 个种子卡池、1 个管理员账号。

> SQL 可以重复执行（都用了 `IF NOT EXISTS` / `INSERT OR IGNORE`），不会重复写入。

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
│   └── admin/index.html# 管理端（登录 / 卡池配置 / 抽卡流水 / 改密码）
├── wrangler.toml       # 命令行方式配置（网页方式不需要）
└── package.json
```

> `dashboard/worker.js` 由 `src/*.js` 与 `public/*.html` 合并内联而来。若修改了多模块源码，需重新生成单文件版；仅网页开发可直接改 `dashboard/worker.js`。

---

## 四、接口一览

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/public/pools` | 当期卡池列表（公开，只返回 enabled=1 且在时间窗内的池） |
| GET | `/api/me` | 玩家资料（stones / pity / 签到 / 点数） |
| POST | `/api/auth/signin` | 每日签到 +24000，可同时改昵称 |
| POST | `/api/gacha/draw` | 抽卡 `{poolId, count:1\|10}`，服务端计算并返回结果 |
| POST | `/api/admin/login` | 管理端登录 |
| POST | `/api/admin/logout` | 退出登录 |
| GET | `/api/admin/session` | 会话校验 |
| GET | `/api/admin/pools` | 全部卡池（含停用） |
| POST | `/api/admin/pools` | 新增/更新卡池，概率填 `0.300%` 形式 |
| POST | `/api/admin/pools/:id/toggle` | 启用/停用卡池 |
| GET | `/api/admin/draws?limit=100` | 抽卡流水 |
| POST | `/api/admin/password` | 修改管理员密码 |

## 五、关键规则

- 卡池列表只来自 `/api/public/pools`，只返回当期池；不显示历史池、未开启池、enabled=0 的池。
- 概率由服务端按 ppm 存储并格式化后下发，前端只显示。
- 普通/档案 pity 各自独立，切换卡池不重置、不互相影响。
- 抽卡结果、石头、签到日期、流水都写进 D1，前端 localStorage 不保存这些数据。
- 玩家身份用匿名 HttpOnly Cookie（`ba_uid`），无需注册。

## 六、兼容性说明

Worker 使用 ES module 语法 `export default { async fetch(request, env) {} }`，只调用 Web APIs（fetch、Web Crypto、Response），不使用 Node.js 内置模块；`compatibility_date = 2026-12-11`，无需 `nodejs_compat`。D1 使用 `env.DB.prepare(sql).bind(...).all()/.run()/.batch()`，均为当前 Workers 绑定 API。Cloudflare Dashboard 的 Quick Edit 基于 VS Code for Web，支持多模块与即时 Edge 预览；本项目的单文件版不需要多模块即可运行。
