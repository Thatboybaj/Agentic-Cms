// HTTP routes (api-map §11). Each webhook resolves the tenant from the provider payload, never from the query string (I7).
import { httpRouter } from "convex/server";
import { Webhook } from "svix";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { httpAction } from "./_generated/server";
import { verifyState, verifyWebhook } from "./lib/github";
import { verifyPolar } from "./billing";

const http = httpRouter();

/** Clerk → Convex sync. Signed by svix with CLERK_WEBHOOK_SIGNING_SECRET; unsigned or tampered bodies are refused. */
export const clerkWebhook = httpAction(async (ctx, req) => {
	const secret = process.env.CLERK_WEBHOOK_SIGNING_SECRET;
	if (!secret) return new Response("Webhook not configured", { status: 500 });
	const id = req.headers.get("svix-id");
	const timestamp = req.headers.get("svix-timestamp");
	const signature = req.headers.get("svix-signature");
	if (!id || !timestamp || !signature) return new Response("Missing signature", { status: 400 });
	const body = await req.text();
	let event: { type: string; data: unknown };
	try {
		// svix ≥2.10 verify() throws on a bad signature and returns nothing; parse only after it passes.
		new Webhook(secret).verify(body, { "svix-id": id, "svix-timestamp": timestamp, "svix-signature": signature });
		event = JSON.parse(body) as typeof event;
	} catch {
		return new Response("Invalid signature", { status: 400 });
	}
	const result = await ctx.runMutation(internal.clerkSync.apply, { deliveryId: id, type: event.type, data: event.data });
	return Response.json(result);
});

http.route({ path: "/clerk/webhook", method: "POST", handler: clerkWebhook });

/**
 * Template bundle files for the live preview: /tpl/<manifestId>/<path>. These are the site's own public CSS, images
 * and fonts; HTML is served as text/plain so a bundle page can never run here (the preview renders the sample itself,
 * in a sandboxed iframe without scripts).
 */
export const templateFile = httpAction(async (ctx, req) => {
	const rest = new URL(req.url).pathname.replace(/^\/tpl\//, "");
	const slash = rest.indexOf("/");
	if (slash < 1) return new Response("Not found", { status: 404 });
	const manifestId = rest.slice(0, slash);
	const path = rest
		.slice(slash + 1)
		.split("/")
		.map((p) => decodeURIComponent(p))
		.join("/");
	if (!path || path.includes("..")) return new Response("Not found", { status: 404 });
	const f = await ctx.runQuery(internal.templates.fileFor, { manifestId, path });
	if (!f) return new Response("Not found", { status: 404 });
	const blob = await ctx.storage.get(f.storageId);
	if (!blob) return new Response("Not found", { status: 404 });
	const type = f.contentType.startsWith("text/html") ? "text/plain; charset=utf-8" : f.contentType;
	return new Response(blob, { headers: { "Content-Type": type, "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff", "Access-Control-Allow-Origin": "*" } });
});

http.route({ pathPrefix: "/tpl/", method: "GET", handler: templateFile });

/** GitHub App Setup URL: verifies the signed state, records the installation for that site, sends the developer back. */
export const githubSetup = httpAction(async (ctx, req) => {
	const url = new URL(req.url);
	const front = process.env.FRONTEND_URL ?? "";
	const secret = (await ctx.runQuery(internal.appConfig.github, {}))?.webhookSecret;
	const installationId = url.searchParams.get("installation_id");
	const state = url.searchParams.get("state");
	if (!secret || !installationId || !/^\d+$/.test(installationId) || !state) return new Response("Missing or invalid installation", { status: 400 });
	const s = await verifyState(secret, state);
	if (!s) return new Response("This install link expired or was tampered with · start again from the CMS", { status: 400 });
	const r = await ctx.runMutation(internal.gitHooks.recordInstall, { siteId: s.siteId as Id<"sites">, userId: s.userId as Id<"users">, installationId });
	if (!r) return new Response("Site not found", { status: 404 });
	return Response.redirect(`${front}/s/${encodeURIComponent(r.slug)}/onboarding?installation=${installationId}`, 302);
});

/** GitHub webhooks: HMAC over the raw body; replays deduped by delivery id; tenant from installation + repo only. */
export const githubWebhook = httpAction(async (ctx, req) => {
	const secret = (await ctx.runQuery(internal.appConfig.github, {}))?.webhookSecret;
	if (!secret) return new Response("Webhook not configured", { status: 500 });
	const body = await req.text();
	if (!(await verifyWebhook(secret, body, req.headers.get("x-hub-signature-256")))) return new Response("Invalid signature", { status: 401 });
	const deliveryId = req.headers.get("x-github-delivery");
	const event = req.headers.get("x-github-event");
	if (!deliveryId || !event) return new Response("Missing delivery headers", { status: 400 });
	if (event === "ping") return Response.json({ ok: true });
	let payload: unknown;
	try {
		payload = JSON.parse(body);
	} catch {
		return new Response("Bad JSON", { status: 400 });
	}
	const r = await ctx.runMutation(internal.gitHooks.onEvent, { deliveryId, event, payload });
	return Response.json(r);
});

/** Google OAuth callback (Search Console): single-use state, PKCE exchange, scope check, sealed tokens. */
export const googleCallback = httpAction(async (ctx, req) => {
	const url = new URL(req.url);
	const front = process.env.FRONTEND_URL ?? "";
	const state = url.searchParams.get("state");
	const code = url.searchParams.get("code");
	if (!state) return new Response("Missing state", { status: 400 });
	const s = await ctx.runMutation(internal.gsc.consumeState, { state });
	if (!s) return new Response("This sign-in link expired or was already used · start again from the CMS", { status: 400 });
	if (!code) return Response.redirect(`${front}${s.redirectTo}${s.redirectTo.includes("?") ? "&" : "?"}gsc=denied`, 302);
	const res = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ code, client_id: process.env.GOOGLE_CLIENT_ID ?? "", client_secret: process.env.GOOGLE_CLIENT_SECRET ?? "", redirect_uri: `${process.env.CONVEX_SITE_URL}/oauth/google/callback`, grant_type: "authorization_code", code_verifier: s.verifier }) });
	if (!res.ok) return Response.redirect(`${front}${s.redirectTo}${s.redirectTo.includes("?") ? "&" : "?"}gsc=failed`, 302);
	const t = (await res.json()) as { access_token: string; refresh_token?: string; expires_in: number; scope?: string; id_token?: string };
	let email: string | undefined;
	try {
		email = t.id_token ? (JSON.parse(atob(t.id_token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as { email?: string }).email : undefined;
	} catch {
		email = undefined;
	}
	const tokens = { siteId: s.siteId, userId: s.userId, accessToken: t.access_token, ...(t.refresh_token ? { refreshToken: t.refresh_token } : {}), expiresIn: t.expires_in, scopes: (t.scope ?? "").split(" ").filter(Boolean), ...(email ? { email } : {}) };
	// One Google callback for both connections: the state says which one asked.
	const ga = s.provider === "google-analytics";
	const r = ga ? await ctx.runMutation(internal.ga.storeTokens, tokens) : await ctx.runMutation(internal.gsc.storeTokens, tokens);
	return Response.redirect(`${front}${s.redirectTo}${s.redirectTo.includes("?") ? "&" : "?"}${ga ? "ga" : "gsc"}=${r.ok ? "connected" : "missing-scope"}`, 302);
});

/** LinkedIn OAuth callback (company-page posting): single-use state, code exchange, sealed tokens. */
export const linkedinCallback = httpAction(async (ctx, req) => {
	const url = new URL(req.url);
	const front = process.env.FRONTEND_URL ?? "";
	const state = url.searchParams.get("state");
	const code = url.searchParams.get("code");
	if (!state) return new Response("Missing state", { status: 400 });
	const s = await ctx.runMutation(internal.social.consumeState, { state });
	if (!s) return new Response("This sign-in link expired or was already used · start again from the CMS", { status: 400 });
	if (!code) return Response.redirect(`${front}${s.redirectTo}?li=denied`, 302);
	const res = await fetch("https://www.linkedin.com/oauth/v2/accessToken", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: `${process.env.CONVEX_SITE_URL}/oauth/linkedin/callback`, client_id: process.env.LINKEDIN_CLIENT_ID ?? "", client_secret: process.env.LINKEDIN_CLIENT_SECRET ?? "" }) });
	if (!res.ok) return Response.redirect(`${front}${s.redirectTo}?li=failed`, 302);
	const t = (await res.json()) as { access_token: string; expires_in: number; refresh_token?: string; refresh_token_expires_in?: number; scope?: string };
	const r = await ctx.runMutation(internal.social.storeTokens, { siteId: s.siteId, userId: s.userId, accessToken: t.access_token, expiresIn: t.expires_in, ...(t.refresh_token ? { refreshToken: t.refresh_token } : {}), ...(t.refresh_token_expires_in ? { refreshExpiresIn: t.refresh_token_expires_in } : {}), scopes: (t.scope ?? "").split(/[ ,]+/).filter(Boolean) });
	return Response.redirect(`${front}${s.redirectTo}?li=${r.ok ? "connected" : "missing-scope"}`, 302);
});

/** Polar subscription webhooks (Standard Webhooks signature; replays deduped). */
export const polarWebhook = httpAction(async (ctx, req) => {
	const secret = process.env.POLAR_WEBHOOK_SECRET;
	if (!secret) return new Response("Webhook not configured", { status: 500 });
	const body = await req.text();
	const id = req.headers.get("webhook-id");
	if (!(await verifyPolar(secret, { id, timestamp: req.headers.get("webhook-timestamp"), signature: req.headers.get("webhook-signature") }, body))) return new Response("Invalid signature", { status: 403 });
	let event: { type?: string; data?: unknown };
	try {
		event = JSON.parse(body) as typeof event;
	} catch {
		return new Response("Bad JSON", { status: 400 });
	}
	const r = await ctx.runMutation(internal.billing.onPolarEvent, { deliveryId: id!, type: event.type ?? "", data: event.data ?? null });
	return Response.json(r);
});

http.route({ path: "/polar/webhook", method: "POST", handler: polarWebhook });
http.route({ path: "/oauth/google/callback", method: "GET", handler: googleCallback });
http.route({ path: "/oauth/linkedin/callback", method: "GET", handler: linkedinCallback });
/** Manifest flow step 1: a page that posts the App manifest to GitHub (the developer then clicks Create there). */
export const githubManifestStart = httpAction(async (_ctx, req) => {
	const state = new URL(req.url).searchParams.get("state") ?? "";
	const key = process.env.CMS_SECRETS_KEY_V1;
	if (!key || !(await verifyState(key, state))) return new Response("This link expired · start again from the CMS", { status: 400 });
	const base = process.env.CONVEX_SITE_URL;
	const manifest = {
		name: process.env.GITHUB_APP_NAME || "Agentic CMS BAYNOR", // GitHub App names are unique across GitHub: one per deployment
		url: base,
		description: "Opens one branch and pull request per post. Writes only to the content and image folders; never pushes to the base branch.",
		hook_attributes: { url: `${base}/github/webhook`, active: true },
		redirect_url: `${base}/github/manifest/callback`,
		setup_url: `${base}/github/setup`,
		setup_on_update: true,
		public: false,
		default_permissions: { contents: "write", pull_requests: "write", checks: "read", statuses: "read", metadata: "read" },
		default_events: ["check_run", "check_suite", "pull_request", "status"],
	};
	const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
	const html = `<!doctype html><html><head><meta charset="utf-8"><title>Create the GitHub App</title></head><body style="font-family:system-ui;padding:40px"><p>Opening GitHub to create the CMS app…</p><form id="f" method="post" action="https://github.com/settings/apps/new?state=${encodeURIComponent(state)}"><input type="hidden" name="manifest" value="${esc(JSON.stringify(manifest))}"><button type="submit">Continue to GitHub</button></form><script>document.getElementById("f").submit()</script></body></html>`;
	return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
});

/** Manifest flow step 2: GitHub returns a one-time code; Convex converts it to the App credentials and seals them. */
export const githubManifestCallback = httpAction(async (ctx, req) => {
	const url = new URL(req.url);
	const front = process.env.FRONTEND_URL ?? "";
	const key = process.env.CMS_SECRETS_KEY_V1;
	const code = url.searchParams.get("code");
	const s = key ? await verifyState(key, url.searchParams.get("state") ?? "") : null;
	if (!s || !code || !/^[a-z0-9]+$/i.test(code)) return new Response("This link expired or was tampered with · start again from the CMS", { status: 400 });
	const res = await fetch(`https://api.github.com/app-manifests/${code}/conversions`, { method: "POST", headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "agentic-cms" } });
	if (!res.ok) return new Response(`GitHub couldn't finish creating the app (${res.status}) · start again from the CMS`, { status: 502 });
	const app = (await res.json()) as { id: number; slug: string; pem: string; webhook_secret: string | null };
	if (!app.webhook_secret) return new Response("GitHub returned no webhook secret · start again", { status: 502 });
	await ctx.runMutation(internal.appConfig.storeGithub, { appId: String(app.id), slug: app.slug, privateKey: app.pem, webhookSecret: app.webhook_secret });
	const slug = await ctx.runQuery(internal.appConfig.siteSlug, { siteId: s.siteId as Id<"sites"> });
	return Response.redirect(`${front}/s/${encodeURIComponent(slug ?? "")}/onboarding?app=created`, 302);
});

http.route({ path: "/github/manifest/start", method: "GET", handler: githubManifestStart });
http.route({ path: "/github/manifest/callback", method: "GET", handler: githubManifestCallback });
http.route({ path: "/github/setup", method: "GET", handler: githubSetup });
http.route({ path: "/github/webhook", method: "POST", handler: githubWebhook });

export default http;
