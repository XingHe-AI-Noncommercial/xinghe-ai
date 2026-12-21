# 曲目大厅（xinghe-ai）· Cloudflare Pages 部署

曲目投稿 + 音乐大厅周榜。前端静态页 + Pages Functions + D1。

## 项目结构
```
public/            # 静态站点（index.html）
functions/         # Pages Functions（API + 域守卫）
  _lib.js          # 共享：分值/限额/周计算/结算
  _middleware.js   # 域守卫
  api/tracks.js    # 榜单 + 投稿
  api/engage.js    # 播放/点赞/收藏/投币（每日限额）
  api/me.js        # 今日额度
migrations/0001_init.sql   # D1 建表
```

## 部署步骤

1. **上传代码**：推送到 GitHub 仓库 `XingHe-AI-Noncommercial/xinghe-ai`（main 分支）。

2. **创建 Pages 项目**：Cloudflare Dashboard → Workers & Pages → Create → Pages →
   Connect to Git → 选 `xinghe-ai` 仓库。
   - Build command：**留空**（无构建）
   - Build output directory：**`public`**
   - 部署。

3. **创建 D1 数据库**：Workers & Pages → D1 → Create database，名字随意（如 `xinghe_hall`）。

4. **运行迁移**：D1 数据库 → Console，粘贴 `migrations/0001_init.sql` 全文执行（已去掉全部注释，直接贴即可）。
   若库里已有数据、不想清空，只执行末尾 `settings` 建表 + 插入那两条。
   **若之前已建过表**（tracks 没有 `title_ja` / `vocalist` 列），再执行一次 `migrations/0002_add_meta.sql`（ALTER 补列）。
   **若 tracks 还没有 `status` 列**，再执行一次 `migrations/0003_add_status.sql`（ALTER 补列，已有曲目自动为 `approved` 继续显示，不动数据）。
- **迁移 0004**：tracks 增加 `vote_banned`（0/1），管理员可对单首禁票（含播放），用于违规/刷票停摆；旧库需执行 `migrations/0004_add_vote_banned.sql`

5. **绑定 D1**：Pages 项目 → Settings → Functions → D1 database bindings →
   Add binding，**Variable name 填 `DB`**（代码里读 env.DB），选中刚才的数据库 → Save。

6. **配置后台密码**：Pages 项目 → Settings → Environment variables → Secrets →
   Add secret，名称 **`ADMIN_PASSWORD`**，值是开发者后台登录密码（只配这一个，登录 Cookie 用它签名）。
   管理端在 `/admin`，登录后可看互动数据、开关投票、**审核投稿（同意 / 删除）**、**曲目管理（删除）**。

7. **重新部署**：Deployments → 重新部署（让绑定与 Secret 生效）。

8. **绑定自定义域名**（可选）：Pages → Custom domains → 添加 `xingheai.dpdns.org`。
   域守卫在 `functions/_middleware.js` 的 `ALLOWED`，默认允许 `xingheai.dpdns.org` 与
   `www.xingheai.dpdns.org`，`*.pages.dev` 与 localhost 始终放行；换域名就改这个数组。

## 规则速查
- 每人每天：播放 10 · 点赞 5 · 收藏 3 · 投币 1
- 分值：1播放=100000 · 1点赞=35000 · 1收藏=20000 · 1投币=10000
- 总分 = 播放 + 点赞×2 + 收藏×3 + 投币×4
- 周榜：周一 00:00（UTC）为一周起点；历史周自动结算到 `weekly_stats`
- 榜单字段：本周排名 / 上周排名 / 周环比 / 在榜周数 / 在榜最高排名 / 升降(▲▼—N)
- 投稿字段：中文名 * · 日语名 · P主 * · 歌姬 · 链接 * · 介绍（日语名 / 歌姬可选）

## 开发者模式（测试票 / 批量投稿）

- **测试票**：开发者在 `/admin` 登录过的话，回到大厅会显示「开发者 · 测试票无限」标签。点任何互动按钮会先问「是否用测试票」：选测试票只模拟点击后果（播放会跳链接、点赞等给提示），**不写入数据、不加分、不占每日额度**；取消则走正常流程。
- **投稿免审**：开发者本人投稿自动上架，无需在后台点同意。
- **批量投稿**：`/admin` 顶部「批量投稿」，每行一首，用 `|` 分隔：
  `中文名|日语名|P主|歌姬|链接`（日语名/歌姬可留空；链接须 http(s)://）。导入的曲目直接上架。

## 常见问题（补充）

- **测试票/免审不生效**：必须在同一个域名下先登录过 `/admin`（Cookie 是 HttpOnly 的），并且配了 `ADMIN_PASSWORD`。
- **批量导入的曲目为什么不在 TOP20**：0 分曲目只出现在大厅「所有投稿」标签页（TOP20 只列有分的）。
