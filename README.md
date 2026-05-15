# TVBox 软件分享站 (Cloudflare Worker)

把 Telegram 频道 [TVBoxjkou](https://t.me/s/TVBoxjkou) 的 RSS 包装成一个简单网站：
首页展示软件列表，点击卡片进入详情页，提供 APK 直链下载。完全运行在 **Cloudflare Worker** 上，
通过 **Cron Trigger** 每天定时重新抓取并更新。

## 数据流

1. **数据源**：`https://tg.i-c-a.su/rss/TVBoxjkou?limit=50`
2. **过滤规则**：只保留描述中包含 `https://t.me/tvboxjk/<id>` 链接的 item
3. **存储**：解析后的列表写入 KV (`apps:list`)，前端读取即可
4. **下载直链**：访问详情页时，按需请求 `https://tg.i-c-a.su/rss/tvboxjk/?id=<id>&limit=1`
   从 `<enclosure>` 中提取 APK URL
5. **定时刷新**：`crons = ["0 2 * * *"]`，每日 02:00 UTC 自动重抓

## 路由

| 路径                | 说明                            |
| ------------------- | ------------------------------- |
| `/`                 | 软件列表 HTML 页                |
| `/app/:id`          | 软件详情 HTML 页                |
| `/api/list`         | JSON：软件列表                  |
| `/api/app/:id`      | JSON：单个软件元数据 + 下载直链 |
| `/api/refresh`      | 手动触发重新抓取（调试用）      |

## 部署

```bash
# 1. 安装依赖
npm install

# 2. 登录 Cloudflare（首次）
npx wrangler login

# 3. 创建 KV 命名空间，把返回的 id 填入 wrangler.toml
npx wrangler kv:namespace create RSS_KV

# 4. 部署
npm run deploy

# 5. 首次部署后，手动触发一次抓取（之后由 cron 自动执行）
curl https://<your-worker>.workers.dev/api/refresh
```

## 本地开发

```bash
npm run dev                  # 本地启动 worker
npm run refresh              # 测试 cron 触发
```

> 注：源站 `tg.i-c-a.su` 在国内访问可能不稳定，Worker 部署在 Cloudflare 边缘节点抓取，前端只读 KV，
> 因此用户访问首页不会被源站慢速影响。
