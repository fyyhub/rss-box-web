/**
 * Cloudflare Worker: TVBox 软件分享站
 * - 定时抓取 https://tg.i-c-a.su/rss/TVBoxjkou?limit=50
 * - 仅保留描述中包含 https://t.me/tvboxjk/<id> 链接的 item
 * - 解析后写入 KV，供前端列表页读取
 * - 详情页按需抓取 https://tg.i-c-a.su/rss/tvboxjk/?id=<id>&limit=1 取下载直链
 */

const KV_KEY = "apps:list";
const KV_DL_PREFIX = "app:dl:";
const KV_DL_TTL = 60 * 60 * 24 * 7; // 7 天

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/" || url.pathname === "/index.html") {
        return htmlResponse(renderListPage());
      }
      if (url.pathname === "/api/list") {
        const list = await getList(env);
        return jsonResponse(list.map(withProxiedThumb));
      }
      if (url.pathname === "/api/refresh") {
        const data = await refreshList(env);
        return jsonResponse({ ok: true, count: data.length });
      }
      if (url.pathname === "/img" || url.pathname === "/dl") {
        return proxyMedia(url);
      }
      const m = url.pathname.match(/^\/app\/(\d+)\/?$/);
      if (m) {
        return htmlResponse(renderDetailPage(m[1]));
      }
      const a = url.pathname.match(/^\/api\/app\/(\d+)\/?$/);
      if (a) {
        const id = a[1];
        const list = await getList(env);
        const meta = list.find((x) => String(x.id) === id) || null;
        const download = await fetchDownload(id, env);
        if (download && download.url) {
          const fname = decodeURIComponent(
            new URL(download.url).pathname.split("/").pop() || "app.apk"
          );
          download.proxyUrl = proxyDl(download.url, fname);
          download.filename = fname;
        }
        return jsonResponse({
          meta: meta ? withProxiedThumb(meta) : null,
          download,
        });
      }
      return new Response("Not Found", { status: 404 });
    } catch (e) {
      return new Response("Error: " + e.message, { status: 500 });
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(refreshList(env));
  },
};

/* -------------------- 数据抓取 / 解析 -------------------- */

async function getList(env) {
  const cached = await env.RSS_KV.get(KV_KEY, { type: "json" });
  if (cached && Array.isArray(cached.items)) return cached.items;
  return await refreshList(env);
}

async function refreshList(env) {
  const res = await fetch(env.SOURCE_RSS, {
    headers: { "User-Agent": "Mozilla/5.0 TVBoxRSSWorker/1.0" },
    cf: { cacheTtl: 60 },
  });
  if (!res.ok) throw new Error("fetch source failed: " + res.status);
  const xml = await res.text();
  const items = parseItems(xml)
    .map(extractApp)
    .filter((x) => x && x.id);
  // 按 pubDate 降序
  items.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  // 去重（同一个 tvboxjk id 只保留最新的一条）
  const seen = new Set();
  const dedup = [];
  for (const it of items) {
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    dedup.push(it);
  }
  await env.RSS_KV.put(
    KV_KEY,
    JSON.stringify({ items: dedup, updatedAt: Date.now() }),
    { expirationTtl: 60 * 60 * 24 * 7 }
  );
  return dedup;
}

function parseItems(xml) {
  const items = [];
  const re = /<item\b[^>]*>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = re.exec(xml)) !== null) items.push(m[1]);
  return items;
}

function tag(block, name) {
  const re = new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`, "i");
  const m = block.match(re);
  if (!m) return "";
  return decodeXml(m[1].trim());
}

function attr(block, name, attrName) {
  const re = new RegExp(`<${name}\\b([^>]*)\\/?>`, "i");
  const m = block.match(re);
  if (!m) return "";
  const a = new RegExp(`${attrName}="([^"]*)"`, "i").exec(m[1]);
  return a ? a[1] : "";
}

function decodeXml(s) {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function extractApp(itemXml) {
  const description = tag(itemXml, "description");
  const link = tag(itemXml, "link");
  const guid = tag(itemXml, "guid");
  const pubDate = tag(itemXml, "pubDate");
  const titleRaw = tag(itemXml, "title");

  // 必须包含 t.me/tvboxjk/<id> 形式的下载页链接
  const dl = description.match(/https?:\/\/t\.me\/tvboxjk\/(\d+)/i);
  if (!dl) return null;
  const id = dl[1];

  // 缩略图
  const thumb =
    (description.match(/<img[^>]+src="([^"]+)"/i) || [])[1] ||
    attr(itemXml, "enclosure", "url");

  // 名称：优先取描述中第一段加粗文本，否则用 title
  let name = "";
  const boldName =
    description.match(/<b>\s*([^<]{2,80}?)\s*<\/b>/i) ||
    description.match(/软件名称[:：]\s*<b>([^<]+)<\/b>/i);
  if (boldName) name = boldName[1].trim();
  if (!name) {
    name = titleRaw
      .replace(/^\[[^\]]+\]\s*/, "")
      .replace(/\s*\[\.\.\.\].*$/, "")
      .trim();
  }

  // 标签 (#xxx)
  const tags = [];
  const tagRe = /#([\u4e00-\u9fa5A-Za-z0-9_]+)/g;
  let tm;
  const seen = new Set();
  while ((tm = tagRe.exec(description)) !== null) {
    if (!seen.has(tm[1])) {
      seen.add(tm[1]);
      tags.push(tm[1]);
    }
  }

  // 简介文本（去标签）
  const summary = stripTags(description)
    .replace(/\s+/g, " ")
    .replace(/📇\s*下载地址.*$/i, "")
    .trim()
    .slice(0, 240);

  const ts = Date.parse(pubDate) || 0;

  return {
    id,
    name,
    thumb,
    tags,
    summary,
    pubDate,
    ts,
    sourceLink: link || guid,
    downloadPage: `https://t.me/tvboxjk/${id}`,
  };
}

function stripTags(s) {
  return s.replace(/<[^>]+>/g, "");
}

async function fetchDownload(id, env) {
  // 先查 KV 缓存
  const kvKey = KV_DL_PREFIX + id;
  const cached = await env.RSS_KV.get(kvKey, { type: "json" });
  if (cached && cached.url) return cached;

  const u = `${env.DETAIL_RSS}?id=${encodeURIComponent(id)}&limit=1`;
  const res = await fetch(u, {
    headers: { "User-Agent": "Mozilla/5.0 TVBoxRSSWorker/1.0" },
    cf: { cacheTtl: 300 },
  });
  if (!res.ok) return null;
  const xml = await res.text();
  const items = parseItems(xml);
  if (!items.length) return null;
  const block = items[0];
  const url = attr(block, "enclosure", "url");
  const type = attr(block, "enclosure", "type");
  const length = attr(block, "enclosure", "length");
  const desc = tag(block, "description");
  // fallback：从描述里抓第一个 .apk 链接
  let fileUrl = url;
  if (!fileUrl) {
    const m = desc.match(/href="([^"]+\.apk[^"]*)"/i);
    if (m) fileUrl = m[1];
  }
  const out = {
    url: fileUrl || null,
    type: type || "application/octet-stream",
    size: length ? Number(length) : 0,
    pageUrl: tag(block, "link"),
    cachedAt: Date.now(),
  };
  // 仅当解析到直链时才写入 KV，避免把空结果钉死 7 天
  if (out.url) {
    await env.RSS_KV.put(kvKey, JSON.stringify(out), {
      expirationTtl: KV_DL_TTL,
    });
  }
  return out;
}

/* -------------------- 媒体代理（绕过 Referer 限制） -------------------- */

const ALLOWED_HOSTS = new Set(["tg.i-c-a.su"]);

async function proxyMedia(reqUrl) {
  const target = reqUrl.searchParams.get("u");
  if (!target) return new Response("missing u", { status: 400 });
  let t;
  try {
    t = new URL(target);
  } catch {
    return new Response("bad url", { status: 400 });
  }
  if (!ALLOWED_HOSTS.has(t.hostname)) {
    return new Response("host not allowed", { status: 403 });
  }
  const upstream = await fetch(t.toString(), {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
      Accept: "*/*",
      // 关键：不带任何 Referer
    },
    redirect: "follow",
    cf: { cacheEverything: true, cacheTtl: 3600 },
  });
  const headers = new Headers();
  const ct = upstream.headers.get("content-type");
  if (ct) headers.set("content-type", ct);
  const cl = upstream.headers.get("content-length");
  if (cl) headers.set("content-length", cl);
  headers.set("cache-control", "public, max-age=86400");
  // 下载时建议浏览器保存为附件
  if (reqUrl.pathname === "/dl") {
    const name =
      reqUrl.searchParams.get("n") ||
      decodeURIComponent(t.pathname.split("/").pop() || "download");
    headers.set(
      "content-disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(name)}`
    );
  }
  return new Response(upstream.body, {
    status: upstream.status,
    headers,
  });
}

function proxyImg(u) {
  if (!u) return "";
  return "/img?u=" + encodeURIComponent(u);
}
function proxyDl(u, name) {
  if (!u) return "";
  const n = name ? "&n=" + encodeURIComponent(name) : "";
  return "/dl?u=" + encodeURIComponent(u) + n;
}

function withProxiedThumb(it) {
  return { ...it, thumb: it.thumb ? proxyImg(it.thumb) : "" };
}

/* -------------------- 响应 / 页面 -------------------- */

function jsonResponse(data) {
  return new Response(JSON.stringify(data), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=300",
    },
  });
}

function htmlResponse(html) {
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "public, max-age=300",
    },
  });
}

const BASE_CSS = `
:root{--bg:#0f1115;--card:#171a21;--card2:#1f2330;--fg:#e8eaed;--muted:#9aa3b2;--accent:#5b8def;--accent2:#7a5cf0;--border:#262a36}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:var(--bg);color:var(--fg);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline}
.container{max-width:1100px;margin:0 auto;padding:24px 16px 64px}
.header{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:20px;flex-wrap:wrap}
.title{font-size:22px;font-weight:700;background:linear-gradient(90deg,var(--accent),var(--accent2));-webkit-background-clip:text;background-clip:text;color:transparent}
.subtitle{color:var(--muted);font-size:13px;margin-top:4px}
.search{flex:1;min-width:220px;max-width:360px}
.search input{width:100%;padding:9px 12px;border-radius:10px;border:1px solid var(--border);background:var(--card);color:var(--fg);outline:none;font-size:14px}
.search input:focus{border-color:var(--accent)}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:14px}
.card{background:var(--card);border:1px solid var(--border);border-radius:14px;overflow:hidden;display:flex;flex-direction:column;transition:transform .15s,border-color .15s}
.card:hover{transform:translateY(-2px);border-color:var(--accent)}
.card a.cover{display:block;aspect-ratio:16/10;background:#0a0c11;overflow:hidden}
.card img{width:100%;height:100%;object-fit:cover;display:block}
.card .body{padding:12px 14px 14px;display:flex;flex-direction:column;gap:8px;flex:1}
.card .name{font-size:15px;font-weight:600;line-height:1.35;color:var(--fg);min-height:40px}
.card .meta{display:flex;flex-wrap:wrap;gap:6px}
.tag{font-size:11px;padding:2px 8px;border-radius:999px;background:var(--card2);color:var(--muted);border:1px solid var(--border)}
.card .date{font-size:12px;color:var(--muted)}
.card .actions{display:flex;gap:8px;margin-top:auto}
.btn{flex:1;text-align:center;padding:8px 10px;border-radius:9px;font-size:13px;border:1px solid var(--border);color:var(--fg);background:var(--card2)}
.btn.primary{background:linear-gradient(90deg,var(--accent),var(--accent2));border-color:transparent;color:#fff;font-weight:600}
.btn.primary:hover{text-decoration:none;opacity:.92}
.empty,.loading{padding:48px 0;text-align:center;color:var(--muted)}
.footer{margin-top:36px;color:var(--muted);font-size:12px;text-align:center}
.back{color:var(--muted);font-size:13px}

/* Detail */
.detail{display:grid;grid-template-columns:280px 1fr;gap:24px}
@media (max-width:720px){.detail{grid-template-columns:1fr}}
.detail .cover{width:100%;aspect-ratio:16/10;border-radius:14px;overflow:hidden;background:#0a0c11;border:1px solid var(--border)}
.detail .cover img{width:100%;height:100%;object-fit:cover;display:block}
.detail h1{margin:0 0 6px;font-size:22px}
.detail .summary{color:#cdd3df;line-height:1.7;white-space:pre-wrap;margin:12px 0;font-size:14px}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.kv{display:grid;grid-template-columns:90px 1fr;gap:6px 14px;color:var(--muted);font-size:13px;margin-top:8px}
.kv b{color:var(--fg);font-weight:500}
.dl-box{margin-top:18px;padding:14px;border:1px solid var(--border);border-radius:12px;background:var(--card)}
.dl-box .big{display:inline-block;padding:11px 22px;border-radius:10px;background:linear-gradient(90deg,var(--accent),var(--accent2));color:#fff;font-weight:600}
.dl-box .big:hover{opacity:.92;text-decoration:none}
`;

function layout(title, body) {
  return `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${escapeHtml(title)}</title>
<style>${BASE_CSS}</style>
</head><body><div class="container">${body}
<div class="footer">数据源：t.me/TVBoxjkou · 由 Cloudflare Worker 每日自动更新</div>
</div></body></html>`;
}

function renderListPage() {
  const body = `
<div class="header">
  <div>
    <div class="title">影视软件 / TVBox 分享站</div>
    <div class="subtitle">每日同步 Telegram 频道，点击卡片查看详情并下载</div>
  </div>
  <div class="search"><input id="q" placeholder="搜索软件名 / 标签..."/></div>
</div>
<div id="list" class="loading">正在加载...</div>
<script>
const $list = document.getElementById('list');
const $q = document.getElementById('q');
let DATA = [];

function fmtDate(s){
  const d = new Date(s); if (isNaN(d)) return '';
  return d.toISOString().slice(0,10);
}
function render(items){
  if (!items.length){ $list.className='empty'; $list.textContent='暂无数据'; return; }
  $list.className='grid';
  $list.innerHTML = items.map(it => {
    const tags = (it.tags||[]).slice(0,3).map(t=>'<span class="tag">#'+escapeHtml(t)+'</span>').join('');
    return \`
    <div class="card">
      <a class="cover" href="/app/\${it.id}">
        \${it.thumb ? '<img loading="lazy" src="'+escapeHtml(it.thumb)+'" alt=""/>' : ''}
      </a>
      <div class="body">
        <div class="name">\${escapeHtml(it.name||'未命名')}</div>
        <div class="meta">\${tags}</div>
        <div class="date">\${fmtDate(it.pubDate)}</div>
        <div class="actions">
          <a class="btn primary" href="/app/\${it.id}">详情 / 下载</a>
        </div>
      </div>
    </div>\`;
  }).join('');
}
function escapeHtml(s){return String(s||'').replace(/[&<>"]/g, c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));}
function applyFilter(){
  const kw = $q.value.trim().toLowerCase();
  if (!kw) return render(DATA);
  render(DATA.filter(it => (it.name||'').toLowerCase().includes(kw) || (it.tags||[]).some(t=>t.toLowerCase().includes(kw))));
}
$q.addEventListener('input', applyFilter);
fetch('/api/list').then(r=>r.json()).then(d => { DATA = d; render(DATA); })
  .catch(e => { $list.className='empty'; $list.textContent='加载失败：'+e.message; });
</script>`;
  return layout("影视软件分享站", body);
}

function renderDetailPage(id) {
  const body = `
<div class="header">
  <div>
    <div class="title">软件详情</div>
    <a class="back" href="/">← 返回列表</a>
  </div>
</div>
<div id="detail" class="loading">加载中...</div>
<script>
const id = ${JSON.stringify(id)};
function escapeHtml(s){return String(s||'').replace(/[&<>"]/g, c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));}
function fmtSize(n){ if(!n) return ''; const u=['B','KB','MB','GB']; let i=0; while(n>=1024&&i<u.length-1){n/=1024;i++} return n.toFixed(2)+' '+u[i]; }
fetch('/api/app/'+id).then(r=>r.json()).then(({meta,download})=>{
  const el = document.getElementById('detail');
  if (!meta){ el.className='empty'; el.innerHTML='未找到该软件信息。<br/><a href="/">返回列表</a>'; return; }
  el.className='';
  const tags = (meta.tags||[]).map(t=>'<span class="tag">#'+escapeHtml(t)+'</span>').join(' ');
  const dlHref = download && (download.proxyUrl || download.url);
  const dlHtml = dlHref
    ? '<a class="big" href="'+escapeHtml(dlHref)+'" rel="noopener" download="'+escapeHtml(download.filename||'')+'">⬇ 下载安装包'+(download.size?' ('+fmtSize(download.size)+')':'')+'</a>'
    : '<div style="color:var(--muted)">未能解析到下载直链，请前往原帖：<a href="'+escapeHtml(meta.downloadPage)+'" target="_blank">'+escapeHtml(meta.downloadPage)+'</a></div>';
  el.innerHTML = \`
    <div class="detail">
      <div>
        <div class="cover">\${meta.thumb?'<img src="'+escapeHtml(meta.thumb)+'" alt=""/>':''}</div>
      </div>
      <div>
        <h1>\${escapeHtml(meta.name||'未命名')}</h1>
        <div class="row">\${tags}</div>
        <div class="kv">
          <span>发布时间</span><b>\${escapeHtml(meta.pubDate||'')}</b>
          <span>原始来源</span><b><a href="\${escapeHtml(meta.sourceLink)}" target="_blank" rel="noopener">\${escapeHtml(meta.sourceLink)}</a></b>
          <span>下载页</span><b><a href="\${escapeHtml(meta.downloadPage)}" target="_blank" rel="noopener">\${escapeHtml(meta.downloadPage)}</a></b>
        </div>
        <div class="summary">\${escapeHtml(meta.summary||'')}</div>
        <div class="dl-box">\${dlHtml}</div>
      </div>
    </div>\`;
}).catch(e=>{
  document.getElementById('detail').textContent='加载失败：'+e.message;
});
</script>`;
  return layout("软件详情", body);
}

function escapeHtml(s) {
  return String(s || "").replace(/[&<>"]/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
  }[c]));
}
