// Shenzhen Hiking Board API — Cloudflare Worker + Durable Object (strongly consistent shared storage)
// No secrets in frontend: this Worker is the only writer; delete/cancel require per-record tokens
// issued at creation and kept in the creator's browser localStorage.

const ALLOWED_ORIGINS = new Set(["https://stephenfor2123.github.io"]);

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  const allowed = ALLOWED_ORIGINS.has(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return {
    allowed,
    headers: {
      "Access-Control-Allow-Origin": allowed ? origin : "https://stephenfor2123.github.io",
      "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type,X-Delete-Token",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin",
    },
  };
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || "") && !Number.isNaN(Date.parse(v + "T00:00:00Z"));
const isTime = (v) => /^\d{2}:\d{2}$/.test(v || "");
const isId = (v) => /^[a-z0-9-]{2,60}$/.test(v || "");

function validateLeg(leg) {
  if (!leg || typeof leg !== "object") return null;
  const out = {
    mountainId: str(leg.mountainId, 60),
    routeId: str(leg.routeId, 200),
    date: str(leg.date, 10),
    meetTime: str(leg.meetTime, 5),
    meetPoint: str(leg.meetPoint, 60),
  };
  if (!isId(out.mountainId) || !/^[a-z0-9-]+(\+[a-z0-9-]+)*$/.test(out.routeId)) return null;
  if (!isDate(out.date) || !isTime(out.meetTime) || !out.meetPoint) return null;
  return out;
}

export class BoardStore {
  constructor(ctx) {
    this.ctx = ctx;
  }

  async load() {
    let s = await this.ctx.storage.get("state");
    if (!s) {
      s = { schedules: [], nextScheduleId: 1, nextSignupId: 1, rate: {} };
    }
    return s;
  }

  async save(s) {
    await this.ctx.storage.put("state", s);
  }

  rateOk(s, ip, kind, limit, windowMs) {
    const now = Date.now();
    const key = kind + ":" + ip;
    const arr = (s.rate[key] || []).filter((t) => now - t < windowMs);
    if (arr.length >= limit) {
      s.rate[key] = arr;
      return false;
    }
    arr.push(now);
    s.rate[key] = arr;
    // prune old keys occasionally
    if (Object.keys(s.rate).length > 500) {
      for (const k of Object.keys(s.rate)) {
        s.rate[k] = s.rate[k].filter((t) => now - t < 3600000);
        if (!s.rate[k].length) delete s.rate[k];
      }
    }
    return true;
  }

  publicSchedule(sc) {
    const { deleteToken, ...rest } = sc;
    return {
      ...rest,
      signups: sc.signups.map(({ deleteToken: _t, wechat, ...sg }) => sg),
    };
  }

  async fetch(request) {
    const { allowed, headers } = corsHeaders(request);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    const url = new URL(request.url);
    const path = url.pathname;
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const s = await this.load();

    if (request.method === "GET" && path === "/api/board") {
      const schedules = [...s.schedules]
        .sort((a, b) => `${a.date} ${a.meetTime}`.localeCompare(`${b.date} ${b.meetTime}`))
        .map((sc) => this.publicSchedule(sc));
      return json({ schedules }, 200, headers);
    }

    if (!allowed && request.headers.get("Origin")) {
      return json({ error: "来源不允许" }, 403, headers);
    }

    let body = {};
    if (request.method === "POST") {
      try { body = await request.json(); } catch { return json({ error: "请求格式不对" }, 400, headers); }
      if (!body || typeof body !== "object") return json({ error: "请求格式不对" }, 400, headers);
    }

    if (request.method === "POST" && path === "/api/schedules") {
      if (!this.rateOk(s, ip, "create", 5, 3600000)) { await this.save(s); return json({ error: "创建太频繁了，稍后再试" }, 429, headers); }
      if (s.schedules.length >= 200) return json({ error: "日程数量已达上限" }, 400, headers);
      const legsRaw = Array.isArray(body.legs) && body.legs.length ? body.legs : [body];
      if (legsRaw.length > 10) return json({ error: "组合段数太多了" }, 400, headers);
      const legs = legsRaw.map(validateLeg);
      if (legs.some((l) => !l)) return json({ error: "日程信息不完整，请检查日期、集合时间和集合点" }, 400, headers);
      const capacity = Number(body.capacity);
      if (!Number.isInteger(capacity) || capacity < 1 || capacity > 200) return json({ error: "人数上限要在 1–200 之间" }, 400, headers);
      const first = legs[0];
      const sc = {
        id: s.nextScheduleId++,
        legs,
        mountainId: first.mountainId,
        routeId: first.routeId,
        date: first.date,
        meetTime: first.meetTime,
        meetPoint: first.meetPoint,
        capacity,
        title: str(body.title, 60),
        note: str(body.note, 200),
        organizer: str(body.organizer, 20),
        joined: 0,
        signups: [],
        deleteToken: crypto.randomUUID(),
        createdAt: new Date().toISOString(),
      };
      s.schedules.push(sc);
      await this.save(s);
      return json({ id: sc.id, deleteToken: sc.deleteToken }, 201, headers);
    }

    const joinMatch = path.match(/^\/api\/schedules\/(\d+)\/join$/);
    if (request.method === "POST" && joinMatch) {
      if (!this.rateOk(s, ip, "join", 20, 3600000)) { await this.save(s); return json({ error: "报名太频繁了，稍后再试" }, 429, headers); }
      const sc = s.schedules.find((x) => x.id === Number(joinMatch[1]));
      if (!sc) return json({ error: "这场日程已不存在" }, 404, headers);
      const nickname = str(body.nickname, 20);
      const wechat = str(body.wechat, 30);
      const partySize = Number(body.partySize);
      if (!nickname) return json({ error: "先填个昵称，大家才知道谁来了" }, 400, headers);
      if (!Number.isInteger(partySize) || partySize < 1 || partySize > 10) return json({ error: "人数要在 1–10 之间" }, 400, headers);
      sc.joined = sc.signups.reduce((n, x) => n + x.partySize, 0);
      if (sc.joined + partySize > sc.capacity) {
        return json({ error: sc.joined >= sc.capacity ? "这场已经满员了" : `只剩 ${sc.capacity - sc.joined} 个名额` }, 400, headers);
      }
      const sg = {
        id: s.nextSignupId++,
        nickname,
        wechat,
        partySize,
        createdAt: new Date().toISOString(),
        deleteToken: crypto.randomUUID(),
      };
      sc.signups.push(sg);
      sc.joined += partySize;
      await this.save(s);
      return json({ id: sg.id, deleteToken: sg.deleteToken }, 201, headers);
    }

    const delSchedule = path.match(/^\/api\/schedules\/(\d+)$/);
    if (request.method === "DELETE" && delSchedule) {
      const idx = s.schedules.findIndex((x) => x.id === Number(delSchedule[1]));
      if (idx < 0) return json({ ok: true }, 200, headers);
      if (request.headers.get("X-Delete-Token") !== s.schedules[idx].deleteToken) {
        return json({ error: "只有创建这场日程的浏览器能删除它" }, 403, headers);
      }
      s.schedules.splice(idx, 1);
      await this.save(s);
      return json({ ok: true }, 200, headers);
    }

    const delSignup = path.match(/^\/api\/signups\/(\d+)$/);
    if (request.method === "DELETE" && delSignup) {
      for (const sc of s.schedules) {
        const idx = sc.signups.findIndex((x) => x.id === Number(delSignup[1]));
        if (idx >= 0) {
          if (request.headers.get("X-Delete-Token") !== sc.signups[idx].deleteToken) {
            return json({ error: "只有报名时用的浏览器能取消这条报名" }, 403, headers);
          }
          sc.signups.splice(idx, 1);
          sc.joined = sc.signups.reduce((n, x) => n + x.partySize, 0);
          await this.save(s);
          return json({ ok: true }, 200, headers);
        }
      }
      return json({ ok: true }, 200, headers);
    }

    return json({ error: "not found" }, 404, headers);
  }
}

export default {
  async fetch(request, env) {
    const stub = env.BOARD.get(env.BOARD.idFromName("main"));
    return stub.fetch(request);
  },
};
