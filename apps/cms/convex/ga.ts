// Google Analytics 4 (every site): read-only OAuth beside Search Console, property pick, and a nightly import of
// organic-search sessions per ISO week into trafficWeekly.sessions (the SEO page's "Organic sessions" series). Uses
// the same Google OAuth client and callback as Search Console (<CONVEX_SITE_URL>/oauth/google/callback); the Google
// Cloud project needs the "Google Analytics Data API" and "Google Analytics Admin API" enabled. Tokens are sealed
// per tenant like Search Console's. Missing data stays null, never 0.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { type ActionCtx, internalAction, internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import { audit } from "./lib/audit";
import { aadFor, hintOf, open, seal } from "./lib/crypto";
import { siteAction, siteMutation, siteQuery } from "./lib/functions";
import { notify, siteAudienceWith } from "./lib/notify";

export const GA_SCOPE = "https://www.googleapis.com/auth/analytics.readonly";
const PROVIDER = "google-analytics" as const;
const WEEKS = 12;
type TResult = { ok: true; url?: string } | { ok: false; reason: string };

const configured = () => !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
const redirectUri = () => `${process.env.CONVEX_SITE_URL}/oauth/google/callback`;
const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const randomUrlSafe = (n = 32) => b64u(crypto.getRandomValues(new Uint8Array(n)));
const sha256UrlSafe = async (s: string) => b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));

async function connectionOf(ctx: { db: QueryCtx["db"] }, siteId: Id<"sites">) {
	return (await ctx.db.query("oauthConnections").withIndex("by_site_provider", (q) => q.eq("siteId", siteId).eq("provider", PROVIDER)).take(1))[0] ?? null;
}

export const status = siteQuery({
	permission: "seo.view",
	args: {},
	handler: async (ctx, { siteId }) => {
		const c = await connectionOf(ctx, siteId);
		return { configured: configured(), status: c?.status ?? null, email: c?.email ?? null, propertyUri: c?.propertyUri ?? null, propertyName: c?.propertyName ?? null, lastImportAt: c?.lastImportAt ?? null, lastImportedDate: c?.lastImportedDate ?? null, lastErrorCode: c?.lastErrorCode ?? null };
	},
});

export const beginOAuth = siteMutation({
	permission: "searchConsole.connect",
	args: {},
	handler: async (ctx, { siteId }): Promise<TResult> => {
		if (!configured()) return { ok: false, reason: "Google OAuth isn't set up on this deployment yet (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET)" };
		const state = randomUrlSafe();
		const verifier = randomUrlSafe(48);
		const stateHash = await sha256UrlSafe(state);
		const sealed = await seal(verifier, aadFor(siteId, "oauth-state", stateHash));
		await ctx.db.insert("oauthStates", { stateHash, siteId, userId: ctx.access.user._id, provider: PROVIDER, codeVerifierEncrypted: sealed.ciphertext, redirectTo: `/s/${ctx.access.site.slug}/settings?tab=site`, expiresAt: Date.now() + 10 * 60_000 });
		const q = new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID!, redirect_uri: redirectUri(), response_type: "code", scope: `openid email ${GA_SCOPE}`, access_type: "offline", prompt: "consent", include_granted_scopes: "false", state, code_challenge: await sha256UrlSafe(verifier), code_challenge_method: "S256" });
		return { ok: true, url: `https://accounts.google.com/o/oauth2/v2/auth?${q}` };
	},
});

async function putSecret(ctx: MutationCtx, site: Doc<"sites">, ownerKind: "oauth-access" | "oauth-refresh", ownerId: string, value: string, prev?: Id<"secrets">) {
	const sealed = await seal(value, aadFor(site._id, ownerKind, ownerId));
	const id = await ctx.db.insert("secrets", { workspaceId: site.workspaceId, siteId: site._id, ownerKind, ownerId, ciphertext: sealed.ciphertext, keyVersion: sealed.keyVersion, hint: hintOf(value), createdAt: Date.now() });
	if (prev) await ctx.db.delete(prev);
	return id;
}

export const storeTokens = internalMutation({
	args: { siteId: v.id("sites"), userId: v.id("users"), accessToken: v.string(), refreshToken: v.optional(v.string()), expiresIn: v.number(), scopes: v.array(v.string()), email: v.optional(v.string()) },
	handler: async (ctx, a) => {
		const site = (await ctx.db.get(a.siteId))!;
		const user = (await ctx.db.get(a.userId))!;
		const prev = await connectionOf(ctx, a.siteId);
		const hasScope = a.scopes.includes(GA_SCOPE);
		const id = prev?._id ?? (await ctx.db.insert("oauthConnections", { workspaceId: site.workspaceId, siteId: site._id, provider: PROVIDER, status: "connected", scopes: [], connectedBy: user._id, updatedAt: Date.now() }));
		const accessTokenSecretId = await putSecret(ctx, site, "oauth-access", id, a.accessToken, prev?.accessTokenSecretId);
		const refreshTokenSecretId = a.refreshToken ? await putSecret(ctx, site, "oauth-refresh", id, a.refreshToken, prev?.refreshTokenSecretId) : prev?.refreshTokenSecretId;
		await ctx.db.patch(id, { status: hasScope ? "connected" : "missing_scope", scopes: a.scopes, ...(a.email ? { email: a.email } : {}), accessTokenSecretId, ...(refreshTokenSecretId ? { refreshTokenSecretId } : {}), accessTokenExpiresAt: Date.now() + a.expiresIn * 1000, lastErrorCode: undefined, connectedBy: user._id, updatedAt: Date.now() });
		await audit(ctx, { workspaceId: site.workspaceId, siteId: site._id, actor: user, action: hasScope ? "connected Google Analytics" : "Google Analytics scope missing", target: site.domain, detail: hasScope ? "Read-only · organic sessions" : "Grant read access to Analytics and try again" });
		return { ok: hasScope };
	},
});

export const tokenInput = internalQuery({
	args: { siteId: v.id("sites") },
	handler: async (ctx, { siteId }) => {
		const c = await connectionOf(ctx, siteId);
		if (!c || c.status === "revoked") return null;
		const read = async (id?: Id<"secrets">) => {
			const s = id ? await ctx.db.get(id) : null;
			return s && s.siteId === siteId ? { ciphertext: s.ciphertext, aad: aadFor(siteId, s.ownerKind, s.ownerId) } : null;
		};
		return { status: c.status, propertyUri: c.propertyUri ?? null, expiresAt: c.accessTokenExpiresAt ?? 0, access: await read(c.accessTokenSecretId), refresh: await read(c.refreshTokenSecretId) };
	},
});

export const refreshed = internalMutation({
	args: { siteId: v.id("sites"), accessToken: v.string(), expiresIn: v.number() },
	handler: async (ctx, { siteId, accessToken: tok, expiresIn }) => {
		const c = await connectionOf(ctx, siteId);
		const site = await ctx.db.get(siteId);
		if (!c || !site) return;
		const accessTokenSecretId = await putSecret(ctx, site, "oauth-access", c._id, tok, c.accessTokenSecretId);
		await ctx.db.patch(c._id, { accessTokenSecretId, accessTokenExpiresAt: Date.now() + expiresIn * 1000, updatedAt: Date.now() });
	},
});

export const markState = internalMutation({
	args: { siteId: v.id("sites"), status: v.union(v.literal("connected"), v.literal("reconnect_required")), code: v.optional(v.string()) },
	handler: async (ctx, { siteId, status, code }) => {
		const c = await connectionOf(ctx, siteId);
		const site = await ctx.db.get(siteId);
		if (!c || !site || c.status === status) return;
		await ctx.db.patch(c._id, { status, ...(code ? { lastErrorCode: code } : {}), updatedAt: Date.now() });
		if (status === "reconnect_required") await notify(ctx, { workspaceId: site.workspaceId, siteId, userIds: await siteAudienceWith(ctx, site, "searchConsole.connect"), tone: "block", title: "Google Analytics access expired", body: "Reconnect it in Settings · until then visits show as data gaps.", href: "/settings", dedupeKey: `ga-expired:${siteId}` });
	},
});

async function accessToken(ctx: Pick<ActionCtx, "runQuery" | "runMutation">, siteId: Id<"sites">): Promise<{ token: string; propertyUri: string | null } | null> {
	const t = await ctx.runQuery(internal.ga.tokenInput, { siteId });
	if (!t || !t.access) return null;
	if (t.expiresAt - Date.now() > 120_000) return { token: await open(t.access.ciphertext, t.access.aad), propertyUri: t.propertyUri };
	if (!t.refresh) {
		await ctx.runMutation(internal.ga.markState, { siteId, status: "reconnect_required", code: "no_refresh_token" });
		return null;
	}
	const res = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID!, client_secret: process.env.GOOGLE_CLIENT_SECRET!, grant_type: "refresh_token", refresh_token: await open(t.refresh.ciphertext, t.refresh.aad) }) });
	if (!res.ok) {
		await ctx.runMutation(internal.ga.markState, { siteId, status: "reconnect_required", code: `refresh_${res.status}` });
		return null;
	}
	const body = (await res.json()) as { access_token: string; expires_in: number };
	await ctx.runMutation(internal.ga.refreshed, { siteId, accessToken: body.access_token, expiresIn: body.expires_in });
	return { token: body.access_token, propertyUri: t.propertyUri };
}

/** Google's message for a failed call, short (e.g. "Google Analytics Data API has not been used in project … "). */
async function googleError(res: Response): Promise<string> {
	try {
		const j = (await res.json()) as { error?: { message?: string } };
		return (j.error?.message ?? `${res.status}`).slice(0, 220);
	} catch {
		return `${res.status}`;
	}
}

// ─── Property ────────────────────────────────────────────────────────────────

export const listProperties = siteAction({
	permission: "searchConsole.connect",
	args: {},
	handler: async (ctx, { siteId }): Promise<{ ok: true; properties: { uri: string; name: string; account: string; website: string | null }[]; suggested: string | null } | { ok: false; reason: string }> => {
		const t = await accessToken(ctx, siteId);
		if (!t) return { ok: false, reason: "Google Analytics isn't connected (or access expired) · connect it again" };
		const res = await fetch("https://analyticsadmin.googleapis.com/v1beta/accountSummaries?pageSize=200", { headers: { Authorization: `Bearer ${t.token}` } });
		if (!res.ok) return { ok: false, reason: `Google answered: ${await googleError(res)}` };
		const body = (await res.json()) as { accountSummaries?: { displayName?: string; propertySummaries?: { property: string; displayName?: string }[] }[] };
		const props = (body.accountSummaries ?? []).flatMap((a) => (a.propertySummaries ?? []).map((p) => ({ uri: p.property, name: p.displayName ?? p.property, account: a.displayName ?? "" })));
		// The website each property measures (its web data stream), to suggest the one for this site.
		const domain = await ctx.runQuery(internal.gsc.domainOf, { siteId });
		const properties = await Promise.all(
			props.slice(0, 25).map(async (p) => {
				const r = await fetch(`https://analyticsadmin.googleapis.com/v1beta/${p.uri}/dataStreams`, { headers: { Authorization: `Bearer ${t.token}` } }).catch(() => null);
				const streams = r && r.ok ? ((await r.json()) as { dataStreams?: { webStreamData?: { defaultUri?: string } }[] }).dataStreams ?? [] : [];
				return { ...p, website: streams.map((s) => s.webStreamData?.defaultUri).find(Boolean) ?? null };
			}),
		);
		const host = (u: string | null) => (u ?? "").replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "").toLowerCase();
		const suggested = properties.find((p) => host(p.website) === domain)?.uri ?? properties.find((p) => p.name.toLowerCase().includes(domain.split(".")[0]!))?.uri ?? null;
		return { ok: true, properties, suggested };
	},
});

export const setProperty = siteMutation({
	permission: "searchConsole.connect",
	args: { propertyUri: v.string(), propertyName: v.optional(v.string()) },
	handler: async (ctx, { siteId, propertyUri, propertyName }): Promise<TResult> => {
		const c = await connectionOf(ctx, siteId);
		if (!c || c.status !== "connected") return { ok: false, reason: "Connect Google Analytics first" };
		if (!/^properties\/\d+$/.test(propertyUri)) return { ok: false, reason: "That isn't a Google Analytics 4 property" };
		await ctx.db.patch(c._id, { propertyUri, ...(propertyName ? { propertyName: propertyName.slice(0, 120) } : {}), lastErrorCode: undefined, updatedAt: Date.now() });
		await audit(ctx, { workspaceId: ctx.access.site.workspaceId, siteId, actor: ctx.access.user, action: "picked Google Analytics property", target: propertyName ?? propertyUri });
		await ctx.scheduler.runAfter(0, internal.ga.importSite, { siteId });
		return { ok: true };
	},
});

export const disconnect = siteAction({
	permission: "searchConsole.connect",
	args: {},
	handler: async (ctx, { siteId }): Promise<TResult> => {
		const t = await ctx.runQuery(internal.ga.tokenInput, { siteId });
		if (t?.refresh) await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(await open(t.refresh.ciphertext, t.refresh.aad))}`, { method: "POST" }).catch(() => undefined);
		await ctx.runMutation(internal.ga.dropConnection, { siteId });
		return { ok: true };
	},
});

export const dropConnection = internalMutation({
	args: { siteId: v.id("sites") },
	handler: async (ctx, { siteId }) => {
		const c = await connectionOf(ctx, siteId);
		if (!c) return;
		for (const id of [c.accessTokenSecretId, c.refreshTokenSecretId]) if (id) await ctx.db.delete(id);
		await ctx.db.patch(c._id, { status: "revoked", accessTokenSecretId: undefined, refreshTokenSecretId: undefined, updatedAt: Date.now() });
		// Sessions already imported stay (they were real); new weeks show as gaps.
	},
});

// ─── Import (nightly) ────────────────────────────────────────────────────────

/** "202647" (GA4 isoYearIsoWeek) → "2026-W47" (trafficWeekly.isoWeek). */
export const gaWeek = (s: string) => (/^\d{6}$/.test(s) ? `${s.slice(0, 4)}-W${s.slice(4)}` : null);

export const importSite = internalAction({
	args: { siteId: v.id("sites") },
	handler: async (ctx, { siteId }) => {
		const t = await accessToken(ctx, siteId);
		if (!t || !t.propertyUri) return;
		// Organic search sessions per ISO week, the last 12 weeks through yesterday (re-read each night: GA4 finalises late).
		const res = await fetch(`https://analyticsdata.googleapis.com/v1beta/${t.propertyUri}:runReport`, {
			method: "POST",
			headers: { Authorization: `Bearer ${t.token}`, "Content-Type": "application/json" },
			body: JSON.stringify({ dateRanges: [{ startDate: `${WEEKS * 7}daysAgo`, endDate: "yesterday" }], dimensions: [{ name: "isoYearIsoWeek" }], metrics: [{ name: "sessions" }], dimensionFilter: { filter: { fieldName: "sessionDefaultChannelGroup", stringFilter: { value: "Organic Search" } } }, limit: 100 }),
		});
		if (res.status === 401) {
			await ctx.runMutation(internal.ga.markState, { siteId, status: "reconnect_required", code: "import_401" });
			return;
		}
		if (!res.ok) throw new Error(await googleError(res));
		const body = (await res.json()) as { rows?: { dimensionValues: { value: string }[]; metricValues: { value: string }[] }[] };
		const weeks = (body.rows ?? []).map((r) => ({ isoWeek: gaWeek(r.dimensionValues[0]!.value), sessions: Number(r.metricValues[0]!.value) })).filter((w): w is { isoWeek: string; sessions: number } => !!w.isoWeek && Number.isFinite(w.sessions));
		await ctx.runMutation(internal.ga.writeWeeks, { siteId, weeks, weeksBack: WEEKS });
	},
});

/** Writes sessions per week (a week GA4 reports nothing for, inside the window, is a real 0: the property was read). */
export const writeWeeks = internalMutation({
	args: { siteId: v.id("sites"), weeks: v.array(v.object({ isoWeek: v.string(), sessions: v.number() })), weeksBack: v.number() },
	handler: async (ctx, { siteId, weeks, weeksBack }) => {
		const site = await ctx.db.get(siteId);
		const c = await connectionOf(ctx, siteId);
		if (!site || !c) return;
		const got = new Map(weeks.map((w) => [w.isoWeek, w.sessions]));
		// Every ISO week in the window: reported sessions, or 0 when GA4 had no organic sessions that week.
		const keys: string[] = [];
		for (let i = 0; i < weeksBack; i++) keys.push(isoWeekOf(new Date(Date.now() - (i * 7 + 1) * 86_400_000)));
		for (const wk of new Set(keys)) {
			const sessions = got.get(wk) ?? 0;
			const row = (await ctx.db.query("trafficWeekly").withIndex("by_site_week", (q) => q.eq("siteId", siteId).eq("isoWeek", wk)).take(1))[0];
			if (row) await ctx.db.patch(row._id, { sessions });
			else await ctx.db.insert("trafficWeekly", { siteId, isoWeek: wk, sessions, impressions: null, projected: 0 });
		}
		await ctx.db.patch(c._id, { lastImportAt: Date.now(), lastImportedDate: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10), updatedAt: Date.now(), ...(c.lastErrorCode ? { lastErrorCode: undefined } : {}) });
		const total = weeks.reduce((n, w) => n + w.sessions, 0);
		await audit(ctx, { workspaceId: site.workspaceId, siteId, actor: { system: "Google Analytics" }, action: "imported Google Analytics sessions", target: site.domain, detail: `${total} organic sessions over ${weeksBack} weeks` });
	},
});

function isoWeekOf(d: Date): string {
	const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
	const day = (t.getUTCDay() + 6) % 7;
	t.setUTCDate(t.getUTCDate() - day + 3);
	const firstThu = new Date(Date.UTC(t.getUTCFullYear(), 0, 4));
	const week = 1 + Math.round(((t.getTime() - firstThu.getTime()) / 86_400_000 - 3 + ((firstThu.getUTCDay() + 6) % 7)) / 7);
	return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

export const importFailed = internalMutation({
	args: { siteId: v.id("sites"), message: v.string() },
	handler: async (ctx, { siteId, message }) => {
		const c = await connectionOf(ctx, siteId);
		const site = await ctx.db.get(siteId);
		if (!c || !site) return;
		await ctx.db.patch(c._id, { lastErrorCode: `import_failed: ${message}`, updatedAt: Date.now() });
		await audit(ctx, { workspaceId: site.workspaceId, siteId, actor: { system: "Google Analytics" }, action: "Google Analytics import failed", target: site.domain, detail: message });
		await notify(ctx, { workspaceId: site.workspaceId, siteId, userIds: await siteAudienceWith(ctx, site, "searchConsole.connect"), tone: "block", title: "Google Analytics import failed", body: `Visits stop updating until it runs again (tonight, automatically). ${message}`, href: "/seo", dedupeKey: `ga-import:${siteId}:${new Date().toISOString().slice(0, 10)}` });
	},
});

export const connectedSites = internalQuery({
	args: {},
	handler: async (ctx) => (await ctx.db.query("oauthConnections").take(500)).filter((c) => c.provider === PROVIDER && c.status === "connected" && c.propertyUri).map((c) => c.siteId),
});

export const importAll = internalAction({
	args: {},
	handler: async (ctx) => {
		for (const siteId of await ctx.runQuery(internal.ga.connectedSites, {})) {
			for (let attempt = 0; attempt < 2; attempt++) {
				try {
					await ctx.runAction(internal.ga.importSite, { siteId });
					break;
				} catch (e) {
					const msg = (e as Error).message;
					console.log(`ga import ${siteId} (try ${attempt + 1}): ${msg}`);
					if (attempt === 0) await new Promise((r) => setTimeout(r, 60_000));
					else await ctx.runMutation(internal.ga.importFailed, { siteId, message: msg.slice(0, 200) });
				}
			}
		}
	},
});
