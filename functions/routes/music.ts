import { Hono } from "hono";
import type { Env } from "../types/hono";
import { handleNeteaseRequest } from "@utils/music/netease-handler";
import { neteaseRoutes } from "./music/netease";
import { qqmusicRoutes } from "./music/qqmusic";
import { kugouRoutes } from "./music/kugou";
import { kuwoRoutes } from "./music/kuwo";
import { miguRoutes } from "./music/migu";
import { bilibiliRoutes } from "./music/bilibili";
import { billboardRoutes } from "./music/billboard";
import { getFromCache, putToCache } from "@utils/cache";

export const musicRoutes = new Hono<{ Bindings: Env }>();

const API_BASE = "https://music-api.gdstudio.xyz/api.php";
const METING_BASES = [
  "https://meting.sdcom.top/api",
  "https://api.qijieya.cn/meting/",
  "https://api.injahow.cn/meting/",
];
const METING_SERVERS: Record<string, string> = {
  netease: "netease",
  tencent: "tencent",
  kuwo: "kuwo",
  kugou: "kugou",
};
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

async function fetchWithTimeout(url: string, ms = 8000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, {
      headers: { "User-Agent": UA },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

function idFromMetingUrl(u: unknown): string {
  if (typeof u !== "string") return "";
  try {
    return new URL(u).searchParams.get("id") || "";
  } catch {
    return "";
  }
}

/**
 * GD Studio 不可用时的备用接口（Meting 公共实例），
 * 把 Meting 格式转换成前端期望的 GD 格式。
 */
async function metingFallback(
  query: Record<string, string>
): Promise<unknown | null> {
  const server = METING_SERVERS[query.source || ""];
  if (!server) return null;
  const type = query.types;

  for (const base of METING_BASES) {
    try {
      if (type === "search") {
        const url = `${base}?server=${server}&type=search&id=${encodeURIComponent(query.name || "")}`;
        const res = await fetchWithTimeout(url);
        if (!res.ok) continue;
        const list = await res.json();
        if (!Array.isArray(list) || list.length === 0) continue;
        const items = list
          .map((it: any) => {
            const id = idFromMetingUrl(it.url);
            if (!id || id === "undefined") return null;
            return {
              id,
              name: it.title || it.name || "",
              artist: [it.author || it.artist || ""],
              album: it.album || "",
              pic_id: idFromMetingUrl(it.pic) || id,
              url_id: id,
              lyric_id: idFromMetingUrl(it.lrc) || id,
              source: query.source,
              from: "meting-fallback",
            };
          })
          .filter(Boolean);
        if (items.length) return items;
      } else if (type === "url" || type === "pic") {
        const metingType = type === "url" ? "url" : "pic";
        const url = `${base}?server=${server}&type=${metingType}&id=${encodeURIComponent(query.id || "")}`;
        if (type === "pic") return { url };
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        try {
          const res = await fetch(url, {
            headers: { "User-Agent": UA },
            redirect: "manual",
            signal: controller.signal,
          });
          const location = res.headers.get("location");
          if (location) return { url: location, br: 0, size: 0 };
          if (res.ok && res.url && !res.url.includes("meting")) {
            return { url: res.url, br: 0, size: 0 };
          }
        } finally {
          clearTimeout(timer);
        }
      } else if (type === "lyric") {
        const url = `${base}?server=${server}&type=lrc&id=${encodeURIComponent(query.id || "")}`;
        const res = await fetchWithTimeout(url);
        if (!res.ok) continue;
        const text = await res.text();
        if (text && text.includes("[")) return { lyric: text, tlyric: "" };
      } else {
        return null;
      }
    } catch {
      // 试下一个备用实例
    }
  }
  return null;
}

/**
 * 音乐主路由，支持网易云适配器拦截和上游代理
 */
musicRoutes.get("/", async (c) => {
  const query = c.req.query();

  // 1. Backend Adapter: Intercept NetEase requests (Not cached here as it has its own logic)
  if (query.source === "_netease") {
    return handleNeteaseRequest(c, query);
  }

  // 2. Try Cache
  const cachedResponse = await getFromCache(c.req.raw);
  if (cachedResponse) {
    // Return a new response from the cached one to ensure headers are fresh
    return new Response(cachedResponse.body, cachedResponse);
  }

  // 3. Fallback to Upstream Proxy
  const searchParams = new URLSearchParams(query);
  const targetUrl = `${API_BASE}?${searchParams.toString()}`;

  try {
    const res = await fetch(targetUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      },
    });

    if (!res.ok) {
      const fallback = await metingFallback(query);
      if (fallback !== null) return c.json(fallback as any);
      return c.json(
        { error: "Upstream request failed", status: res.status },
        res.status as any
      );
    }

    const data = await res.json();
    if (Array.isArray(data) && data.length === 0) {
      const fallback = await metingFallback(query);
      if (fallback !== null) return c.json(fallback as any);
    }
    const response = c.json(data);

    // 4. Save to Cache (Async)
    c.executionCtx.waitUntil(putToCache(c.req.raw, response.clone(), "api"));

    return response;
  } catch (e: any) {
    console.error("Music proxy error:", e);
    const fallback = await metingFallback(query).catch(() => null);
    if (fallback !== null) return c.json(fallback as any);
    return c.json({ error: e.message }, 500);
  }
});

musicRoutes.route("/netease", neteaseRoutes);
musicRoutes.route("/qqmusic", qqmusicRoutes);
musicRoutes.route("/kugou", kugouRoutes);
musicRoutes.route("/kuwo", kuwoRoutes);
musicRoutes.route("/migu", miguRoutes);
musicRoutes.route("/bilibili", bilibiliRoutes);
musicRoutes.route("/billboard", billboardRoutes);
