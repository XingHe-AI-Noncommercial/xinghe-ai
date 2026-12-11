# 招募系统 · Cloudflare Workers + D1 正式版

蔚蓝档案风格的玩家端招募页 + 管理端，后端跑在 Cloudflare Workers，数据存 D1。
**概率计算、扣石头、pity 计数、卡池过滤全部在服务端完成**；前端只显示服务端下发的百分比字符串。

## 目录结构

```
ba-recruit-cf/
├── src/
│   ├── index.js        # Worker 入口：路由 + 公开接口 + 管理端接口
│   ├── gacha.js        # 服务端抽卡算法（ppm 概率 / 100 抽保底 / 十连九白一蓝）
│   └── crypto.js       # Web Crypto：PBKDF2 密码、会话令牌、Cookie
├── migrations/
│   └── 0001_init.sql   # D1 表结构 + 种子角色 + 种子卡池 + 默认管理员
├── public/
│   ├── index.html      # 玩家端（招募选择页 → 抽卡页 → 演出）
│   └── admin/index.html# 管理端（登录 / 卡池配置 / 抽卡流水 / 改密码）
├── wrangler.toml       # Workers + Assets + D1 绑定配置
└── package.json
```

## 关键规则

- `GET /api/public/pools` 只返回 `enabled=1 AND start_at<=now AND end_at>now` 的池，不会泄露历史池、未开启池或停用池。
- 概率以 ppm（百万分之一）存 D1，下发给前端时已格式化为 `0.300%` 这类字符串，前端不参与任何计算。
- 普通 / 档案两个类型各自独立 pity，切换卡池不重置、不互相影响。
- 第 100 抽必出「彩」，再按 `up_rate` 升为 4★；**十连最差结果为九白一蓝（至少 1 张 2★）**。
- 抽卡结果、石头余额、签到日期、抽卡流水都写进 D1，前端 localStorage 不再保存这些数据。
- 玩家身份目前用匿名 HttpOnly Cookie（`ba_uid`），无需注册；正式业务可替换为登录体系。

## 本地开发

需要 Node.js 18+。

```bash
cd ba-recruit-cf
npm install

# 1) 创建本地 D1 并执行迁移（用数据库名即可，本地不需要真实 UUID）
npx wrangler d1 migrations apply ba-recruit-db --local

# 2) 启动本地服务
npm run dev
# 打开 http://localhost:8787/
# 管理端 http://localhost:8787/admin/
```

本地数据库文件在 `.wrangler/state/`，不会提交到 Git。

## 部署到 Cloudflare

### 1. 创建 D1 数据库

```bash
npx wrangler d1 create ba-recruit-db
```

命令会输出一段配置，把其中的 `database_id`（UUID）填进 `wrangler.toml`：

```toml
[[d1_databases]]
binding = "DB"
database_name = "ba-recruit-db"
database_id = "粘贴这里的UUID"
```

### 2. 同步表结构到远程 D1

```bash
npx wrangler d1 migrations apply ba-recruit-db --remote
```

### 3. 登录 Cloudflare 并部署

```bash
npx wrangler login
npm run deploy
```

部署成功后得到 `https://ba-recruit.<你的账号>.workers.dev`。
静态首页、管理端页面由 `[assets] directory = "./public"` 托管，`/api/*` 由 Worker 处理。

### 4. 立即改掉默认管理员密码

登录 `/admin/`，账号 `admin`，密码 `Admin@123456`，在页面底部「修改管理员密码」处更改。
到管理端把两个种子卡池的结束时间改成真实时间窗（种子默认到 2100 年，仅为了让部署后立即可用）。

## 推送到 GitHub 并自动部署到 Cloudflare

方式 A：Cloudflare Workers Builds 原生 Git 集成（推荐，不需要 API Token）

1. 在 GitHub 新建仓库（例如 `ba-recruit-cf`），把本项目推送上去：

   ```bash
   cd ba-recruit-cf
   git init
   git add .
   git commit -m "init: cloudflare workers + d1 recruit system"
   git branch -M main
   git remote add origin https://github.com/<你的用户名>/ba-recruit-cf.git
   git push -u origin main
   ```

2. Cloudflare Dashboard → **Workers & Pages** → **Create** → **Connect to Git**，选择该仓库。
3. 配置构建：
   - Build command：`npm install`
   - Deploy command：`npm run deploy`
   - Root directory：项目根目录（若仓库里项目在子目录，就填子目录）
4. 保存后，每次 `git push` 都会自动构建部署，PR 也会有检查状态和预览 URL。
5. 首次连接需要在 GitHub 安装并授权 **Cloudflare Workers & Pages** App。

方式 B：GitHub Actions 外部 CI

在 GitHub 仓库 Settings → Secrets and variables → Actions 添加：

- `CLOUDFLARE_API_TOKEN`：Cloudflare API Token（权限需包含 Workers Script 编辑、D1 编辑）
- `CLOUDFLARE_ACCOUNT_ID`：Cloudflare Account ID

然后加一个 `.github/workflows/deploy.yml`，用 `cloudflare/wrangler-action@v3` 执行 `wrangler deploy`。
数据库迁移需要单独在 action 里执行 `wrangler d1 migrations apply ba-recruit-db --remote`，或者手动执行一次。

## 接口一览

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/public/pools` | 当期卡池列表（公开） |
| GET | `/api/me` | 玩家资料（ stones / pity / 签到 / 点数 ） |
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

## 兼容性说明

Worker 使用 ES module 语法 `export default { async fetch(request, env) {} }`，只调用 Web APIs（fetch、Web Crypto、Response），
不使用 Node.js 内置模块；`compatibility_date` 设为 `2026-12-11`，无需 `nodejs_compat` flag。
D1 使用 `env.DB.prepare(sql).bind(...).all()/.run()` 与 `env.DB.batch()`，均为当前 Workers 绑定 API。
