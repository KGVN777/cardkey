const http = require("http");
const crypto = require("crypto");
const fs = require("fs");

const SECRET = process.env.CARD_SECRET || "cardkey-demo-secret-2026";
const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || "";
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || "";
const HAS_DB = Boolean(REDIS_URL && REDIS_TOKEN);
const FALLBACK_FILE = "/tmp/cardkey-used.json";
const PORT = process.env.PORT || 3000;

const sign = (s) =>
  crypto.createHmac("sha256", SECRET).update(String(s)).digest("hex").slice(0, 12).toUpperCase();

async function redis(cmd) {
  const r = await fetch(REDIS_URL, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + REDIS_TOKEN,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(cmd),
  });
  const d = await r.json();
  if (d && d.error) throw new Error(d.error);
  return d ? d.result : null;
}

function loadFallback() {
  try {
    return JSON.parse(fs.readFileSync(FALLBACK_FILE, "utf8"));
  } catch {
    return {};
  }
}

function saveFallback(obj) {
  try {
    fs.writeFileSync(FALLBACK_FILE, JSON.stringify(obj));
  } catch {
    /* ignore */
  }
}

/* 占位核销：成功返回 true，已被占用返回 false */
async function claim(id, ttlSeconds) {
  if (HAS_DB) {
    const res = await redis(["SET", "card:" + id, Date.now(), "NX", "EX", Math.max(60, ttlSeconds)]);
    return res === "OK";
  }
  const used = loadFallback();
  if (used[id]) return false;
  used[id] = Date.now();
  saveFallback(used);
  return true;
}

async function stats() {
  if (HAS_DB) {
    const count = await redis(["DBSIZE"]);
    return { totalKeys: Number(count) || 0 };
  }
  return { totalKeys: Object.keys(loadFallback()).length };
}

const PREFIX = "vnhax-";

function genCode(days) {
  const id = crypto.randomBytes(5).toString("hex").slice(0, 9);
  const exp = Date.now() + days * 86400000;
  const expPart = exp.toString(16).padStart(11, "0");
  const sig = sign(id + exp).toLowerCase();
  return { code: PREFIX + id + expPart + sig, exp };
}

async function verifyCode(raw) {
  const input = String(raw || "").trim();
  if (!input.toLowerCase().startsWith(PREFIX)) {
    return { ok: false, msg: "卡密格式不对，应以 vnhax- 开头" };
  }

  const body = input.slice(PREFIX.length).toLowerCase().replace(/[\s-]/g, "");
  if (body.length !== 32) {
    return { ok: false, msg: "卡密长度不对，应为 vnhax- 加 32 位，共 38 位" };
  }

  const id = body.slice(0, 9);
  const exp = parseInt(body.slice(9, 20), 16);
  const sig = body.slice(20, 32);

  if (!exp || sign(id + exp).toLowerCase() !== sig) return { ok: false, msg: "卡密无效，签名校验失败" };
  if (Date.now() > exp) return { ok: false, msg: "卡密已过期" };

  const ttl = Math.floor((exp - Date.now()) / 1000);
  let claimed = false;
  try {
    claimed = await claim(id, ttl);
  } catch (e) {
    return { ok: false, msg: "数据库暂时不可用，请稍后重试" };
  }

  if (!claimed) return { ok: false, msg: "该卡密已被使用过" };
  return {
    ok: true,
    msg: "验证通过，有效期至 " + new Date(exp).toLocaleString("zh-CN"),
    storage: HAS_DB ? "redis" : "local",
  };
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(data || "{}"));
      } catch {
        resolve({});
      }
    });
  });
}

const PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>卡钥匙 · 卡密中心</title>
<style>
:root{--bg:#0f1115;--card:#181b22;--line:#262b36;--txt:#e6e8ee;--sub:#8b93a7;--acc:#4ade80}
*{box-sizing:border-box}
body{margin:0;font-family:-apple-system,"PingFang SC",sans-serif;background:var(--bg);color:var(--txt);padding:24px 18px 48px}
.wrap{max-width:560px;margin:0 auto}
h1{font-size:21px;margin:0 0 6px}
p.sub{color:var(--sub);font-size:13px;margin:0 0 18px}
.tag{display:inline-block;font-size:12px;padding:3px 9px;border-radius:999px;margin-bottom:16px}
.tag.on{background:#14351f;color:#4ade80}
.tag.off{background:#3a2318;color:#fbbf24}
.box{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px;margin-bottom:14px}
label{font-size:13px;color:var(--sub)}
input,select{width:100%;background:#0c0e12;border:1px solid var(--line);color:var(--txt);border-radius:10px;padding:11px 12px;font-size:14px;margin-top:6px;outline:none}
button{width:100%;margin-top:12px;background:var(--acc);color:#08210f;border:0;border-radius:10px;padding:12px;font-size:15px;font-weight:600}
button:active{opacity:.8}
pre{background:#0c0e12;border:1px solid var(--line);border-radius:10px;padding:12px;font-size:13px;white-space:pre-wrap;word-break:break-all;margin:12px 0 0}
.ok{color:var(--acc)}.bad{color:#f87171}
.hint{font-size:12px;color:var(--sub);margin-top:10px}
</style>
</head>
<body>
<div class="wrap">
  <h1>卡钥匙 · 卡密中心</h1>
  <p class="sub">生成与校验卡密，一次性核销</p>
  <div id="tag" class="tag off">检查数据库...</div>

  <div class="box">
    <label>生成卡密</label>
    <select id="days">
      <option value="1">1 天</option>
      <option value="7">7 天</option>
      <option value="30" selected>30 天</option>
      <option value="365">365 天</option>
    </select>
    <input id="count" type="number" min="1" max="20" value="1" placeholder="生成数量">
    <button onclick="gen()">生成</button>
    <pre id="out" style="display:none"></pre>
  </div>

  <div class="box">
    <label>校验卡密</label>
    <input id="code" placeholder="vnhax- 开头的卡密">
    <button onclick="check()">验证</button>
    <pre id="res" style="display:none"></pre>
    <div class="hint">卡密以 vnhax- 开头，共 38 位连续字符。验证通过后即被核销，再次验证会提示已使用。</div>
  </div>
</div>
<script>
async function boot(){
  const r = await fetch('/api/health');
  const d = await r.json();
  const t = document.getElementById('tag');
  if (d.db) { t.className='tag on'; t.textContent='已连接 Redis · 共 '+d.totalKeys+' 条核销记录'; }
  else { t.className='tag off'; t.textContent='未连接数据库 · 仅临时存储'; }
}
async function gen(){
  const days=document.getElementById('days').value;
  const count=document.getElementById('count').value;
  const r=await fetch('/api/gen',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({days:+days,count:+count})});
  const d=await r.json();
  const box=document.getElementById('out');
  box.style.display='block';
  box.textContent=(d.codes||[]).join('\\n')||d.msg;
}
async function check(){
  const code=document.getElementById('code').value;
  const r=await fetch('/api/verify',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code})});
  const d=await r.json();
  const box=document.getElementById('res');
  box.style.display='block';
  box.className=d.ok?'ok':'bad';
  box.textContent=d.msg;
  boot();
}
boot();
</script>
</body>
</html>`;

async function handler(req, res) {
  const url = (req.url || "/").split("?")[0];

  if (req.method === "GET" && (url === "/" || url === "/index.html")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(PAGE);
  }

  if (req.method === "GET" && url === "/api/health") {
    let totalKeys = 0;
    try {
      totalKeys = (await stats()).totalKeys;
    } catch {
      /* ignore */
    }
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({ ok: true, db: HAS_DB, totalKeys }));
  }

  if (req.method === "POST" && url === "/api/gen") {
    const body = await readBody(req);
    const days = Math.min(Math.max(parseInt(body.days) || 30, 1), 3650);
    const count = Math.min(Math.max(parseInt(body.count) || 1, 1), 20);
    const codes = [];
    for (let i = 0; i < count; i++) codes.push(genCode(days).code);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({ ok: true, codes }));
  }

  if (req.method === "POST" && url === "/api/verify") {
    const body = await readBody(req);
    const result = await verifyCode(body.code);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify(result));
  }

  res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ ok: false, msg: "Not Found" }));
}

if (require.main === module) {
  http.createServer(handler).listen(PORT, "0.0.0.0", () => {
    console.log("Server running on port " + PORT + (HAS_DB ? " (redis)" : " (local fallback)"));
  });
}

module.exports = handler;
