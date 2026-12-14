import { DurableObject } from "cloudflare:workers";
import { isSmsRoute, handleSms } from "./sms-api.js";

const PORT = 8080;
const IDLE_MS = 2 * 60 * 1000;
const routes = new Set([
  "/", "/index.html", "/style.css", "/shared.js", "/activity.js", "/inbox.js",
  "/api/stats", "/api/activity", "/health"
]);

export class InboxPreview extends DurableObject {
  async ensureReady() {
    const container = this.ctx.container;
    if (!container.running) {
      container.start({
        image: container.images.base,
        instance: "lite",
        enableInternet: true
      });
    }
    await container.setInactivityTimeout(IDLE_MS);
    const port = container.getTcpPort(PORT);
    const deadline = Date.now() + 25000;
    do {
      try {
        const check = await port.fetch("http://container/health", {
          signal: AbortSignal.timeout(1000)
        });
        await check.body?.cancel();
        if (check.ok) return;
      } catch {
        // A newly started VM may not yet be listening.
      }
      await scheduler.wait(250);
    } while (Date.now() < deadline && container.running);
    throw new Error("Container not ready");
  }

  async fetch(request) {
    const container = this.ctx.container;
    if (!container.running) this.ready = false;
    if (!this.ready) {
      this.starting ??= this.ensureReady()
        .then(() => { this.ready = true; })
        .finally(() => { this.starting = null; });
      await this.starting;
    }
    const { pathname, search } = new URL(request.url);
    return container.getTcpPort(PORT).fetch("http://container" + pathname + search);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (isSmsRoute(url.pathname)) return handleSms(request, env);
    if (!routes.has(url.pathname)) return new Response("Not found", { status: 404 });
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
    }
    // No client cookies, authorization headers or unrelated queries enter the container.
    let path = url.pathname;
    if (path === "/api/stats") {
      const window = url.searchParams.get("window") ?? "24h";
      if (!["1h", "24h", "7d"].includes(window)) return new Response("Bad window", { status: 400 });
      path += "?window=" + window;
    }
    try {
      const response = await env.INBOX.getByName("preview").fetch("https://preview.internal" + path);
      if (request.method !== "HEAD") return response;
      await response.body?.cancel();
      return new Response(null, { status: response.status, headers: response.headers });
    } catch {
      return new Response("Service temporarily unavailable", {
        status: 503, headers: { "Retry-After": "10", "Cache-Control": "no-store" }
      });
    }
  }
};
