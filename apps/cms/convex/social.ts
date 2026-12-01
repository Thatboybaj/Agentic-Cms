// Social agent, data side (every site): the LinkedIn company-page connection (OAuth, sealed tokens, page pick), the
// weekly digest settings, and the digests themselves (draft → approve/edit/skip → published). The agent and the
// LinkedIn calls live in socialNode.ts. Configure with LINKEDIN_CLIENT_ID and LINKEDIN_CLIENT_SECRET on the Convex
// deployment; the redirect URL is <CONVEX_SITE_URL>/oauth/linkedin/callback. LinkedIn grants company-page posting
// only to apps approved for the Community Management API.
import { v } from "convex/values";
import { estimateRun } from "../src/lib/logic";
import { DIGEST_DEFAULTS, localParts, settingsProblem, type IDigestSettings } from "../src/lib/social";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import { audit } from "./lib/audit";
import { capSite } from "./lib/budget";
import { activeManifest } from "./lib/gateInputs";
import { aadFor, hintOf, seal } from "./lib/crypto";
import { siteMutation, siteQuery } from "./lib/functions";
import { notify, siteAudienceWith } from "./lib/notify";
import { createRun, finishRun as finishRunRow } from "./lib/runs";
import { vDigestSettings } from "./schema";

export const LINKEDIN_SCOPES = ["w_organization_social", "r_organization_admin"];
const PROVIDER = "linkedin" as const;
type TResult = { ok: true; url?: string; id?: string } | { ok: false; reason: string };
const fail = (reason: string): TResult => ({ ok: false, reason });

export const linkedinConfigured = () => !!(process.env.LINKEDIN_CLIENT_ID && process.env.LINKEDIN_CLIENT_SECRET);
export const linkedinRedirect = () => `${process.env.CONVEX_SITE_URL}/oauth/linkedin/callback`;
const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const randomUrlSafe = (n = 32) => b64u(crypto.getRandomValues(new Uint8Array(n)));
const sha256UrlSafe = async (s: string) => b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));

export async function accountOf(ctx: { db: QueryCtx["db"] }, siteId: Id<"sites">) {
	return (await ctx.db.query("socialAccounts").withIndex("by_site_provider", (q) => q.eq("siteId", siteId).eq("provider", PROVIDER)).take(1))[0] ?? null;
}
const settingsOf = (site: Doc<"sites">): IDigestSettings => ({ ...DIGEST_DEFAULTS, ...(site.social?.linkedin ?? {}) });

// ─── Settings + status ───────────────────────────────────────────────────────

export const overview = siteQuery({
	permission: "plan.view",
	args: {},
	handler: async (ctx, { siteId }) => {
		const site = ctx.access.site;
		const a = await accountOf(ctx, siteId);
		const digests = await ctx.db.query("socialPosts").withIndex("by_site_created", (q) => q.eq("siteId", siteId)).order("desc").take(30);
		const live = (await ctx.db.query("posts").withIndex("by_site_state", (q) => q.eq("siteId", siteId).eq("state", "live")).take(500)).length;
		return {
			configured: linkedinConfigured(),
			account: a ? { status: a.status, orgUrn: a.orgUrn ?? null, orgName: a.orgName ?? null, expiresAt: a.accessTokenExpiresAt ?? null, lastErrorCode: a.lastErrorCode ?? null } : null,
			settings: settingsOf(site),
			timezone: site.timezone,
			livePosts: live,
			digests: await Promise.all(
				digests.map(async (d) => ({
					id: d._id as string,
					status: d.status,
					text: d.text,
					items: d.items.map((i) => ({ postId: i.postId as string, title: i.title, url: i.url })),
					images: await Promise.all(d.images.map(async (im) => ({ alt: im.alt, url: await ctx.storage.getUrl(im.storageId) }))),
					forDate: d.forDate,
					trigger: d.trigger,
					createdAt: d.createdAt,
					publishedAt: d.publishedAt ?? null,
					externalUrl: d.externalUrl ?? null,
					error: d.error ?? null,
					approvedBy: d.approvedBy ?? null,
					editedBy: d.editedBy ?? null,
				})),
			),
		};
	},
});

export const setSettings = siteMutation({
	permission: "publishing.set",
	args: { settings: vDigestSettings },
	handler: async (ctx, { siteId, settings }): Promise<TResult> => {
		const { site, user } = ctx.access;
		const s = { ...settings, hashtags: settings.hashtags.map((h) => h.trim().replace(/^#/, "")).filter(Boolean) };
		const bad = settingsProblem(s);
		if (bad) return fail(bad);
		if (s.enabled) {
			const a = await accountOf(ctx, siteId);
			if (!a || a.status !== "connected" || !a.orgUrn) return fail("Connect the LinkedIn company page first");
		}
		await ctx.db.patch(siteId, { social: { ...(site.social ?? {}), linkedin: s } });
		await audit(ctx, { workspaceId: site.workspaceId, siteId, actor: user, action: s.enabled ? "set the LinkedIn digest" : "turned the LinkedIn digest off", target: site.name, detail: s.enabled ? `${s.days.join(", ")} at ${s.hour}:00 · ${s.postsPerDigest} posts · ${s.mode === "auto" ? "publishes automatically" : "waits for approval"}` : "No digests are prepared" });
		return { ok: true };
	},
});

// ─── LinkedIn OAuth ──────────────────────────────────────────────────────────

export const beginOAuth = siteMutation({
	permission: "publishing.set",
	args: {},
	handler: async (ctx, { siteId }): Promise<TResult> => {
		if (!linkedinConfigured()) return fail("LinkedIn isn't set up on this deployment yet (LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET)");
		const state = randomUrlSafe();
		const stateHash = await sha256UrlSafe(state);
		const sealed = await seal(randomUrlSafe(16), aadFor(siteId, "oauth-state", stateHash)); // no PKCE for LinkedIn web apps; the slot stays sealed
		await ctx.db.insert("oauthStates", { stateHash, siteId, userId: ctx.access.user._id, provider: PROVIDER, codeVerifierEncrypted: sealed.ciphertext, redirectTo: `/s/${ctx.access.site.slug}/social`, expiresAt: Date.now() + 10 * 60_000 });
		const q = new URLSearchParams({ response_type: "code", client_id: process.env.LINKEDIN_CLIENT_ID!, redirect_uri: linkedinRedirect(), state, scope: LINKEDIN_SCOPES.join(" ") });
		return { ok: true, url: `https://www.linkedin.com/oauth/v2/authorization?${q}` };
	},
});

export const consumeState = internalMutation({
	args: { state: v.string() },
	handler: async (ctx, { state }) => {
		const stateHash = await sha256UrlSafe(state);
		const row = await ctx.db.query("oauthStates").withIndex("by_stateHash", (q) => q.eq("stateHash", stateHash)).unique();
		if (!row || row.provider !== PROVIDER || row.consumedAt || row.expiresAt < Date.now()) return null;
		await ctx.db.patch(row._id, { consumedAt: Date.now() });
		const redirectTo = /^\/s\/[a-z0-9-]+\/social$/i.test(row.redirectTo) ? row.redirectTo : "/sites";
		return { siteId: row.siteId, userId: row.userId, redirectTo };
	},
});

async function putSecret(ctx: MutationCtx, site: Doc<"sites">, ownerKind: "oauth-access" | "oauth-refresh", ownerId: string, value: string, prev?: Id<"secrets">) {
	const sealed = await seal(value, aadFor(site._id, ownerKind, ownerId));
	const id = await ctx.db.insert("secrets", { workspaceId: site.workspaceId, siteId: site._id, ownerKind, ownerId, ciphertext: sealed.ciphertext, keyVersion: sealed.keyVersion, hint: hintOf(value), createdAt: Date.now() });
	if (prev) await ctx.db.delete(prev);
	return id;
}

export const storeTokens = internalMutation({
	args: { siteId: v.id("sites"), userId: v.id("users"), accessToken: v.string(), expiresIn: v.number(), refreshToken: v.optional(v.string()), refreshExpiresIn: v.optional(v.number()), scopes: v.array(v.string()) },
	handler: async (ctx, a) => {
		const site = (await ctx.db.get(a.siteId))!;
		const user = (await ctx.db.get(a.userId))!;
		const prev = await accountOf(ctx, a.siteId);
		const hasScope = LINKEDIN_SCOPES.every((s) => a.scopes.includes(s));
		const id = prev?._id ?? (await ctx.db.insert("socialAccounts", { workspaceId: site.workspaceId, siteId: site._id, provider: PROVIDER, status: "connected", scopes: [], connectedBy: user._id, updatedAt: Date.now() }));
		const accessTokenSecretId = await putSecret(ctx, site, "oauth-access", id, a.accessToken, prev?.accessTokenSecretId);
		const refreshTokenSecretId = a.refreshToken ? await putSecret(ctx, site, "oauth-refresh", id, a.refreshToken, prev?.refreshTokenSecretId) : prev?.refreshTokenSecretId;
		await ctx.db.patch(id, { status: hasScope ? "connected" : "missing_scope", scopes: a.scopes, accessTokenSecretId, ...(refreshTokenSecretId ? { refreshTokenSecretId } : {}), accessTokenExpiresAt: Date.now() + a.expiresIn * 1000, ...(a.refreshExpiresIn ? { refreshTokenExpiresAt: Date.now() + a.refreshExpiresIn * 1000 } : {}), lastErrorCode: undefined, connectedBy: user._id, updatedAt: Date.now() });
		await audit(ctx, { workspaceId: site.workspaceId, siteId: site._id, actor: user, action: hasScope ? "connected LinkedIn" : "LinkedIn permissions missing", target: site.domain, detail: hasScope ? "Company page posting" : `Granted: ${a.scopes.join(", ") || "none"} · the app needs the Community Management API` });
		return { ok: hasScope };
	},
});

export const tokenInput = internalQuery({
	args: { siteId: v.id("sites") },
	handler: async (ctx, { siteId }) => {
		const a = await accountOf(ctx, siteId);
		if (!a || a.status === "revoked") return null;
		const read = async (id?: Id<"secrets">) => {
			const s = id ? await ctx.db.get(id) : null;
			return s && s.siteId === siteId ? { ciphertext: s.ciphertext, aad: aadFor(siteId, s.ownerKind, s.ownerId) } : null;
		};
		return { status: a.status, orgUrn: a.orgUrn ?? null, expiresAt: a.accessTokenExpiresAt ?? 0, access: await read(a.accessTokenSecretId), refresh: await read(a.refreshTokenSecretId) };
	},
});

export const refreshed = internalMutation({
	args: { siteId: v.id("sites"), accessToken: v.string(), expiresIn: v.number(), refreshToken: v.optional(v.string()) },
	handler: async (ctx, a) => {
		const acc = await accountOf(ctx, a.siteId);
		const site = await ctx.db.get(a.siteId);
		if (!acc || !site) return;
		const accessTokenSecretId = await putSecret(ctx, site, "oauth-access", acc._id, a.accessToken, acc.accessTokenSecretId);
		const refreshTokenSecretId = a.refreshToken ? await putSecret(ctx, site, "oauth-refresh", acc._id, a.refreshToken, acc.refreshTokenSecretId) : acc.refreshTokenSecretId;
		await ctx.db.patch(acc._id, { accessTokenSecretId, ...(refreshTokenSecretId ? { refreshTokenSecretId } : {}), accessTokenExpiresAt: Date.now() + a.expiresIn * 1000, updatedAt: Date.now() });
	},
});

export const markState = internalMutation({
	args: { siteId: v.id("sites"), status: v.union(v.literal("connected"), v.literal("reconnect_required")), code: v.optional(v.string()) },
	handler: async (ctx, { siteId, status, code }) => {
		const a = await accountOf(ctx, siteId);
		const site = await ctx.db.get(siteId);
		if (!a || !site || a.status === status) return;
		await ctx.db.patch(a._id, { status, ...(code ? { lastErrorCode: code } : {}), updatedAt: Date.now() });
		if (status === "reconnect_required") await notify(ctx, { workspaceId: site.workspaceId, siteId, userIds: await siteAudienceWith(ctx, site, "publishing.set"), tone: "block", title: "LinkedIn access expired", body: "Reconnect LinkedIn in Social · digests wait until then.", href: "/social", dedupeKey: `li-expired:${siteId}` });
	},
});

export const setOrg = siteMutation({
	permission: "publishing.set",
	args: { orgUrn: v.string(), orgName: v.string() },
	handler: async (ctx, { siteId, orgUrn, orgName }): Promise<TResult> => {
		const a = await accountOf(ctx, siteId);
		if (!a || a.status !== "connected") return fail("Connect LinkedIn first");
		if (!/^urn:li:organization:\d+$/.test(orgUrn)) return fail("That isn't a LinkedIn company page");
		await ctx.db.patch(a._id, { orgUrn, orgName: orgName.slice(0, 120), updatedAt: Date.now() });
		await audit(ctx, { workspaceId: ctx.access.site.workspaceId, siteId, actor: ctx.access.user, action: "picked LinkedIn company page", target: orgName });
		return { ok: true };
	},
});

export const dropAccount = internalMutation({
	args: { siteId: v.id("sites") },
	handler: async (ctx, { siteId }) => {
		const a = await accountOf(ctx, siteId);
		const site = await ctx.db.get(siteId);
		if (!a || !site) return;
		for (const id of [a.accessTokenSecretId, a.refreshTokenSecretId]) if (id) await ctx.db.delete(id);
		await ctx.db.patch(a._id, { status: "revoked", accessTokenSecretId: undefined, refreshTokenSecretId: undefined, updatedAt: Date.now() });
		if (site.social?.linkedin?.enabled) await ctx.db.patch(siteId, { social: { ...site.social, linkedin: { ...site.social.linkedin, enabled: false } } });
	},
});

export const disconnect = siteMutation({
	permission: "publishing.set",
	args: {},
	handler: async (ctx, { siteId }): Promise<TResult> => {
		await ctx.runMutation(internal.social.dropAccount, { siteId });
		await audit(ctx, { workspaceId: ctx.access.site.workspaceId, siteId, actor: ctx.access.user, action: "disconnected LinkedIn", target: ctx.access.site.name });
		return { ok: true };
	},
});

// ─── The agent's inputs ──────────────────────────────────────────────────────

/** Sites with an enabled digest whose day + hour is now (site time zone) and no digest for that local date yet. */
export const dueSites = internalQuery({
	args: { now: v.number() },
	handler: async (ctx, { now }) => {
		const out: Id<"sites">[] = [];
		for (const site of await ctx.db.query("sites").take(500)) {
			const s = site.social?.linkedin;
			if (!s?.enabled) continue;
			const local = localParts(now, site.timezone || "UTC");
			if (!s.days.includes(local.day) || local.hour !== s.hour) continue;
			const done = await ctx.db.query("socialPosts").withIndex("by_site_date", (q) => q.eq("siteId", site._id).eq("forDate", local.date)).take(1);
			if (!done.length) out.push(site._id);
		}
		return out;
	},
});

/** Live posts with what the digest needs: headline, meta, opening text, hero image file. */
export const digestInput = internalQuery({
	args: { siteId: v.id("sites") },
	handler: async (ctx, { siteId }) => {
		const site = await ctx.db.get(siteId);
		if (!site) return null;
		const live = await ctx.db.query("posts").withIndex("by_site_state", (q) => q.eq("siteId", siteId).eq("state", "live")).take(500);
		const posts = [];
		for (const p of live) {
			const slots = await ctx.db.query("imageSlots").withIndex("by_post", (q) => q.eq("postId", p._id)).take(20);
			const hero = slots.find((s) => s.type === "hero" && s.status === "selected" && s.selectedCandidateId);
			const cand = hero?.selectedCandidateId ? await ctx.db.get(hero.selectedCandidateId) : null;
			const asset = cand?.assetId ? await ctx.db.get(cand.assetId) : null;
			const paras = p.blocks.filter((b) => b.kind === "p").slice(0, 3).map((b) => b.text);
			posts.push({ id: p._id as string, title: p.title, slug: p.slug, metaDescription: p.metaDescription ?? "", paragraphs: paras, ...(p.liveAt ? { liveAt: p.liveAt } : {}), ...(p.socialFeaturedAt ? { lastFeaturedAt: p.socialFeaturedAt } : {}), ...(asset?.storageId && hero ? { hero: { storageId: asset.storageId as string, alt: hero.alt } } : {}) });
		}
		return { site: { name: site.name, domain: site.domain, voice: site.brandPack.voice, timezone: site.timezone || "UTC" }, settings: settingsOf(site), posts };
	},
});

export const startRun = internalMutation({
	args: { siteId: v.id("sites"), trigger: v.union(v.literal("schedule"), v.literal("manual")), forDate: v.string() },
	handler: async (ctx, { siteId, trigger, forDate }) => {
		const site = (await ctx.db.get(siteId))!;
		return await createRun(ctx, { site, kind: "social-digest", trigger: trigger === "schedule" ? "scheduled" : "manual", estimate: estimateRun("social-digest", capSite(site)), idempotencyKey: `run:${siteId}:social-digest:${forDate}:${trigger}:${Date.now()}`, output: "Preparing the LinkedIn digest" });
	},
});

export const finishRun = internalMutation({
	args: { runId: v.id("runs"), ok: v.boolean(), output: v.string(), error: v.optional(v.string()) },
	handler: async (ctx, { runId, ok, output, error }) => {
		await finishRunRow(ctx, runId, { status: ok ? "succeeded" : "failed", output, ...(error ? { error } : {}) });
	},
});

/** A new digest: waits for approval, or is marked for publishing (auto). Returns its id. */
export const saveDigest = internalMutation({
	args: {
		siteId: v.id("sites"),
		text: v.string(),
		items: v.array(v.object({ postId: v.id("posts"), title: v.string(), url: v.string() })),
		images: v.array(v.object({ postId: v.id("posts"), storageId: v.id("_storage"), alt: v.string() })),
		forDate: v.string(),
		trigger: v.union(v.literal("schedule"), v.literal("manual")),
		runId: v.optional(v.id("runs")),
		auto: v.boolean(),
	},
	handler: async (ctx, a) => {
		const site = (await ctx.db.get(a.siteId))!;
		const id = await ctx.db.insert("socialPosts", { workspaceId: site.workspaceId, siteId: a.siteId, provider: PROVIDER, status: a.auto ? "publishing" : "pending-approval", text: a.text, items: a.items, images: a.images, forDate: a.forDate, trigger: a.trigger, ...(a.runId ? { runId: a.runId } : {}), createdAt: Date.now(), ...(a.auto ? { approvedBy: "Social agent (automatic)" } : {}) });
		if (!a.auto) await notify(ctx, { workspaceId: site.workspaceId, siteId: a.siteId, userIds: await siteAudienceWith(ctx, site, "post.approve"), tone: "human", title: "LinkedIn digest ready to approve", body: `${a.items.length} live post${a.items.length === 1 ? "" : "s"} · ${a.items.map((i) => i.title).join(" · ").slice(0, 140)}`, href: "/social", dedupeKey: `li-digest:${id}` });
		await audit(ctx, { workspaceId: site.workspaceId, siteId: a.siteId, actor: { system: "Social agent" }, action: a.auto ? "prepared LinkedIn digest (publishing)" : "prepared LinkedIn digest for approval", target: site.name, detail: a.items.map((i) => i.title).join(" · ").slice(0, 200) });
		return id;
	},
});

// ─── People's actions on a digest ────────────────────────────────────────────

async function digestIn(ctx: { db: QueryCtx["db"] }, siteId: Id<"sites">, id: Id<"socialPosts">) {
	const d = await ctx.db.get(id);
	return d && d.siteId === siteId ? d : null;
}

export const editDigest = siteMutation({
	permission: "post.edit",
	args: { id: v.id("socialPosts"), text: v.string() },
	handler: async (ctx, { siteId, id, text }): Promise<TResult> => {
		const d = await digestIn(ctx, siteId, id);
		if (!d) return fail("Digest not found");
		if (d.status !== "pending-approval" && d.status !== "failed") return fail("Only a digest waiting for approval can be edited");
		const t = text.trim();
		if (!t) return fail("The post can't be empty");
		if (t.length > 2900) return fail("LinkedIn posts are limited to about 3,000 characters");
		const missing = d.items.filter((i) => !t.includes(i.url));
		if (missing.length) return fail(`Keep the link to ${missing[0]!.title}, or skip the digest`);
		await ctx.db.patch(id, { text: t, editedBy: ctx.access.user.name });
		return { ok: true };
	},
});

export const approveDigest = siteMutation({
	permission: "post.approve",
	args: { id: v.id("socialPosts") },
	handler: async (ctx, { siteId, id }): Promise<TResult> => {
		const d = await digestIn(ctx, siteId, id);
		if (!d) return fail("Digest not found");
		if (d.status !== "pending-approval" && d.status !== "failed") return fail("This digest isn't waiting for approval");
		await ctx.db.patch(id, { status: "publishing", approvedBy: ctx.access.user.name, error: undefined });
		await audit(ctx, { workspaceId: ctx.access.site.workspaceId, siteId, actor: ctx.access.user, action: "approved LinkedIn digest", target: ctx.access.site.name, detail: d.items.map((i) => i.title).join(" · ").slice(0, 200) });
		await ctx.scheduler.runAfter(0, internal.socialNode.publish, { siteId, id });
		return { ok: true };
	},
});

export const skipDigest = siteMutation({
	permission: "post.approve",
	args: { id: v.id("socialPosts") },
	handler: async (ctx, { siteId, id }): Promise<TResult> => {
		const d = await digestIn(ctx, siteId, id);
		if (!d) return fail("Digest not found");
		if (d.status === "published" || d.status === "publishing") return fail("This digest is already published");
		await ctx.db.patch(id, { status: "skipped" });
		await audit(ctx, { workspaceId: ctx.access.site.workspaceId, siteId, actor: ctx.access.user, action: "skipped LinkedIn digest", target: ctx.access.site.name });
		return { ok: true };
	},
});

/** "Prepare a digest now" (outside the schedule). */
export const runNow = siteMutation({
	permission: "post.approve",
	args: {},
	handler: async (ctx, { siteId }): Promise<TResult> => {
		const a = await accountOf(ctx, siteId);
		if (!a || a.status !== "connected" || !a.orgUrn) return fail("Connect the LinkedIn company page first");
		await ctx.scheduler.runAfter(0, internal.socialNode.prepare, { siteId, trigger: "manual" });
		return { ok: true };
	},
});

export const publishInput = internalQuery({
	args: { siteId: v.id("sites"), id: v.id("socialPosts") },
	handler: async (ctx, { siteId, id }) => {
		const d = await digestIn(ctx, siteId, id);
		return d ? { status: d.status, text: d.text, images: d.images.map((i) => ({ storageId: i.storageId, alt: i.alt })), postIds: d.items.map((i) => i.postId) } : null;
	},
});

export const markPublished = internalMutation({
	args: { siteId: v.id("sites"), id: v.id("socialPosts"), urn: v.string() },
	handler: async (ctx, { siteId, id, urn }) => {
		const d = await digestIn(ctx, siteId, id);
		const site = await ctx.db.get(siteId);
		if (!d || !site) return;
		const at = Date.now();
		await ctx.db.patch(id, { status: "published", publishedAt: at, externalUrn: urn, externalUrl: `https://www.linkedin.com/feed/update/${urn}/`, error: undefined });
		for (const i of d.items) await ctx.db.patch(i.postId, { socialFeaturedAt: at });
		await audit(ctx, { workspaceId: site.workspaceId, siteId, actor: { system: "Social agent" }, action: "published LinkedIn digest", target: site.name, detail: `${d.items.length} posts · ${urn}` });
	},
});

export const markFailed = internalMutation({
	args: { siteId: v.id("sites"), id: v.id("socialPosts"), error: v.string() },
	handler: async (ctx, { siteId, id, error }) => {
		const d = await digestIn(ctx, siteId, id);
		const site = await ctx.db.get(siteId);
		if (!d || !site) return;
		await ctx.db.patch(id, { status: "failed", error: error.slice(0, 300) });
		await notify(ctx, { workspaceId: site.workspaceId, siteId, userIds: await siteAudienceWith(ctx, site, "post.approve"), tone: "block", title: "LinkedIn digest didn't publish", body: error.slice(0, 160), href: "/social", dedupeKey: `li-failed:${id}` });
	},
});

/** The site's template sample file (its canonical link gives the live URL pattern for posts). */
export const templateSample = internalQuery({
	args: { siteId: v.id("sites") },
	handler: async (ctx, { siteId }) => {
		const m = await activeManifest(ctx, siteId);
		if (!m?.samplePath) return null;
		const f = await ctx.db.query("templateFiles").withIndex("by_manifest_path", (q) => q.eq("manifestId", m._id).eq("path", m.samplePath!)).unique();
		return f?.storageId ?? null;
	},
});
