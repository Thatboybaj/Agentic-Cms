"use client";
// S·Social (every site): the LinkedIn company page connection, the weekly digest settings, and the digests the social
// agent prepares from live posts (approve / edit / skip, or published automatically). One digest per scheduled day;
// 1–3 days a week keeps the page from turning into a blog feed.
import { useAction, useConvexAuth, useMutation, useQuery } from "convex/react";
import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { Button, Callout, Card, CardHeader, Chip, DataGap, EmptyState, KeyValue, RoleGate, Select, SourceNote, TextArea, TextField, Toggle } from "@/ds";
import { SITE_ON_CONVEX, useSiteCms } from "@/features/shared/site-source";
import { PERMISSIONS } from "@/lib/logic";
import { DAYS, type IDigestSettings, type TDay } from "@/lib/social";
import { useSite, useToast } from "@/lib/store";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";

const DAY_LABEL: Record<TDay, string> = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };
const STATUS: Record<string, { tone: "pass" | "human" | "agent" | "block" | "neutral"; label: string }> = {
	"pending-approval": { tone: "human", label: "Waiting for approval" },
	publishing: { tone: "agent", label: "Publishing" },
	published: { tone: "pass", label: "Published" },
	failed: { tone: "block", label: "Didn't publish" },
	skipped: { tone: "neutral", label: "Skipped" },
};

function useSiteId() {
	const { slug } = useSite();
	const { isAuthenticated } = useConvexAuth();
	const resolved = useQuery(api.sites.bySlug, isAuthenticated ? { slug } : "skip");
	return resolved?.status === "ok" ? (resolved.site._id as Id<"sites">) : undefined;
}

type TOverview = NonNullable<ReturnType<typeof useQuery<typeof api.social.overview>>>;

function ConnectCard({ siteId, o }: { siteId: Id<"sites">; o: TOverview }) {
	const { role } = useSiteCms();
	const toast = useToast();
	const begin = useMutation(api.social.beginOAuth);
	const listPages = useAction(api.socialNode.listPages);
	const setOrg = useMutation(api.social.setOrg);
	const disconnect = useMutation(api.social.disconnect);
	const [pages, setPages] = useState<{ urn: string; name: string }[] | null>(null);
	const [pick, setPick] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [changing, setChanging] = useState(false);
	const a = o.account;
	const needPages = a?.status === "connected" && (!a.orgUrn || changing);

	useEffect(() => {
		if (!needPages || pages) return;
		void listPages({ siteId }).then((r) => {
			if (!r.ok) return setError(r.reason);
			setPages(r.pages);
			setPick(r.pages[0]?.urn ?? "");
		});
	}, [needPages, pages, listPages, siteId]);

	const connect = async () => {
		setError(null);
		const r = await begin({ siteId });
		if (!r.ok) return setError(r.reason);
		if (r.url) window.location.assign(r.url);
	};
	const days = a?.expiresAt ? Math.max(0, Math.round((a.expiresAt - Date.now()) / 86_400_000)) : null;

	return (
		<Card className="flex flex-col gap-3">
			<CardHeader icon="LinkedinLogo" title="LinkedIn company page" />
			{!o.configured && (
				<Callout tone="block" icon="Warning" title="LinkedIn isn't set up on this deployment yet.">
					An admin creates a LinkedIn developer app with the Community Management API and adds LINKEDIN_CLIENT_ID and LINKEDIN_CLIENT_SECRET to the Convex deployment (redirect URL: the deployment&apos;s /oauth/linkedin/callback).
				</Callout>
			)}
			{error && (
				<Callout tone="block" title="LinkedIn didn't answer as expected.">
					{error}
				</Callout>
			)}
			{a?.status === "connected" && a.orgUrn && !changing ? (
				<>
					<Chip tone="pass" icon="CheckCircle" className="self-start">
						Posting as · {a.orgName ?? a.orgUrn}
					</Chip>
					<KeyValue rows={[{ k: "Access renews", v: days === null ? "—" : `in ${days} days (LinkedIn asks to reconnect every ~60 days)` }]} />
					<RoleGate role={role} allow={PERMISSIONS["publishing.set"]} action="change LinkedIn">
						<div className="flex gap-2">
							<Button variant="ghost" size="sm" icon="ArrowsClockwise" onClick={() => (setChanging(true), setPages(null))}>
								Change page
							</Button>
							<Button variant="ghost" size="sm" icon="PlugsConnected" onClick={async () => (await disconnect({ siteId }), toast({ text: "LinkedIn disconnected", tone: "agent" }))}>
								Disconnect
							</Button>
						</div>
					</RoleGate>
				</>
			) : a?.status === "connected" ? (
				<div className="flex flex-col gap-3">
					<Chip tone="pass" icon="CheckCircle" className="self-start">
						LinkedIn connected
					</Chip>
					{pages && pages.length === 0 ? (
						<DataGap label="You don't administer any LinkedIn company page" reason="Ask a page admin to add you as a Super admin or Content admin, then reconnect." />
					) : (
						<>
							<Select label="Company page" value={pick} options={(pages ?? []).map((p) => ({ value: p.urn, label: p.name }))} onChange={setPick} icon="Buildings" className="w-full" />
							<Button
								variant="primary"
								size="sm"
								icon="Check"
								disabled={!pick}
								onClick={async () => {
									const p = pages?.find((x) => x.urn === pick);
									const r = await setOrg({ siteId, orgUrn: pick, orgName: p?.name ?? pick });
									if (!r.ok) setError(r.reason);
									else setChanging(false);
								}}
							>
								Post as this page
							</Button>
						</>
					)}
				</div>
			) : (
				<DataGap
					label={a?.status === "reconnect_required" ? "LinkedIn access expired" : a?.status === "missing_scope" ? "LinkedIn didn't grant page posting" : "LinkedIn not connected"}
					reason={a?.status === "missing_scope" ? "The LinkedIn app needs the Community Management API approved." : "Connect the company page the digests post to."}
					action={
						<RoleGate role={role} allow={PERMISSIONS["publishing.set"]} action="connect LinkedIn">
							<Button variant="secondary" size="sm" icon="Plugs" disabled={!o.configured} onClick={connect}>
								{a?.status === "reconnect_required" ? "Reconnect" : "Connect"}
							</Button>
						</RoleGate>
					}
				/>
			)}
		</Card>
	);
}

function SettingsCard({ siteId, o }: { siteId: Id<"sites">; o: TOverview }) {
	const { can } = useSiteCms();
	const toast = useToast();
	const save = useMutation(api.social.setSettings);
	const [s, setS] = useState<IDigestSettings>(o.settings);
	const [tags, setTags] = useState(o.settings.hashtags.join(" "));
	const [busy, setBusy] = useState(false);
	const allowed = can("publishing.set");
	const ready = o.account?.status === "connected" && !!o.account.orgUrn;
	const next = { ...s, hashtags: tags.split(/[\s,]+/).map((h) => h.replace(/^#/, "")).filter(Boolean) };
	const dirty = JSON.stringify(next) !== JSON.stringify(o.settings);
	const submit = async (v: IDigestSettings) => {
		setBusy(true);
		const r = await save({ siteId, settings: v });
		setBusy(false);
		toast(r.ok ? { text: v.enabled ? "LinkedIn digest scheduled" : "LinkedIn digest off", tone: "agent" } : { text: r.reason, tone: "block" });
		if (r.ok) setS(v);
	};
	const toggleDay = (d: TDay) => setS({ ...s, days: s.days.includes(d) ? s.days.filter((x) => x !== d) : [...s.days, d].sort((a, b) => DAYS.indexOf(a) - DAYS.indexOf(b)) });

	return (
		<Card className="flex flex-col gap-4">
			<CardHeader icon="CalendarDots" title="Weekly digest" meta={o.settings.enabled ? `${o.settings.days.map((d) => DAY_LABEL[d]).join(", ")} · ${o.settings.postsPerDigest} posts` : "Off"} />
			<Toggle
				checked={s.enabled}
				disabled={!allowed || busy || (!ready && !s.enabled)}
				onChange={(on) => void submit({ ...next, enabled: on })}
				label="Post a digest of live posts to LinkedIn"
				caption={ready ? "One post per chosen day: a short intro, then each live post's headline, a brief and its link, with the posts' hero images. Only live posts; each is featured once before any repeats." : "Connect the company page first."}
			/>
			<div className="flex flex-col gap-2">
				<span className="text-sm text-ink-2">Days (1–3 a week)</span>
				<div className="flex flex-wrap gap-1.5">
					{DAYS.map((d) => (
						<Button key={d} size="sm" variant={s.days.includes(d) ? "primary" : "secondary"} disabled={!allowed || (!s.days.includes(d) && s.days.length >= 3)} onClick={() => toggleDay(d)}>
							{DAY_LABEL[d]}
						</Button>
					))}
				</div>
			</div>
			<div className="grid gap-3 sm:grid-cols-3">
				<Select label="Time (site time)" value={s.hour} options={Array.from({ length: 24 }, (_, h) => ({ value: h, label: `${String(h).padStart(2, "0")}:00` }))} onChange={(hour) => setS({ ...s, hour })} disabled={!allowed} />
				<Select label="Posts per digest" value={s.postsPerDigest} options={[1, 2, 3, 4, 5].map((n) => ({ value: n, label: String(n) }))} onChange={(postsPerDigest) => setS({ ...s, postsPerDigest })} disabled={!allowed} />
				<Select
					label="Before it posts"
					value={s.mode}
					options={[
						{ value: "approve" as const, label: "Wait for approval", hint: "A person approves each digest" },
						{ value: "auto" as const, label: "Publish automatically", hint: "Logged; can be deleted on LinkedIn" },
					]}
					onChange={(mode) => setS({ ...s, mode })}
					disabled={!allowed}
				/>
			</div>
			<TextField label="Hashtags (up to 3, optional)" value={tags} onChange={setTags} placeholder="AIautomation Qatar" disabled={!allowed} />
			<Toggle checked={s.utm} onChange={(utm) => setS({ ...s, utm })} disabled={!allowed} label="Tag links for Analytics" caption="Adds utm_source=linkedin so visits from the digest show in Google Analytics." />
			<div className="flex items-center justify-between gap-3">
				<SourceNote icon="Info">{`Times are in the site's time zone (${o.timezone}). ${o.livePosts} live post${o.livePosts === 1 ? "" : "s"} to draw from.`}</SourceNote>
				<Button variant="primary" size="sm" loading={busy} disabled={!allowed || !dirty} onClick={() => void submit(next)}>
					Save
				</Button>
			</div>
		</Card>
	);
}

function DigestCard({ siteId, d }: { siteId: Id<"sites">; d: TOverview["digests"][number] }) {
	const { can } = useSiteCms();
	const toast = useToast();
	const approve = useMutation(api.social.approveDigest);
	const skip = useMutation(api.social.skipDigest);
	const edit = useMutation(api.social.editDigest);
	const [editing, setEditing] = useState(false);
	const [text, setText] = useState(d.text);
	const st = STATUS[d.status] ?? { tone: "neutral" as const, label: d.status };
	const open = d.status === "pending-approval" || d.status === "failed";
	const act = async (p: Promise<{ ok: boolean; reason?: string }>, done: string) => {
		const r = await p;
		toast(r.ok ? { text: done, tone: "agent" } : { text: r.reason ?? "Couldn't do that", tone: "block" });
		return r.ok;
	};
	return (
		<Card className="flex flex-col gap-3">
			<div className="flex flex-wrap items-center gap-2">
				<Chip tone={st.tone}>{st.label}</Chip>
				<span className="text-sm text-ink-3">
					{d.forDate} · {d.items.length} post{d.items.length === 1 ? "" : "s"} · {d.trigger === "manual" ? "prepared on request" : "scheduled"}
					{d.approvedBy ? ` · approved by ${d.approvedBy}` : ""}
				</span>
				{d.externalUrl && (
					<Button variant="ghost" size="sm" icon="ArrowUpRight" href={d.externalUrl} className="ms-auto">
						View on LinkedIn
					</Button>
				)}
			</div>
			{d.error && <Callout tone="block" title="LinkedIn said">{d.error}</Callout>}
			{d.images.length > 0 && (
				<div className="flex gap-2 overflow-x-auto">
					{d.images.map((im, i) => (im.url ? <img key={i} src={im.url} alt={im.alt} className="h-24 w-40 shrink-0 rounded-lg object-cover" /> : null))}
				</div>
			)}
			{editing ? (
				<TextArea label="Post text" rows={14} value={text} onChange={setText} counter={{ value: text.length, max: 2900 }} />
			) : (
				<pre className="whitespace-pre-wrap rounded-lg bg-sunken p-3 font-sans text-sm text-ink-2">{d.text}</pre>
			)}
			{open && (can("post.approve") || can("post.edit")) && (
				<div className="flex flex-wrap gap-2">
					{editing ? (
						<>
							<Button variant="primary" size="sm" icon="Check" onClick={async () => (await act(edit({ siteId, id: d.id as Id<"socialPosts">, text }), "Digest updated")) && setEditing(false)}>
								Save text
							</Button>
							<Button variant="ghost" size="sm" onClick={() => (setText(d.text), setEditing(false))}>
								Cancel
							</Button>
						</>
					) : (
						<>
							{can("post.approve") && (
								<Button variant="primary" size="sm" icon="PaperPlaneTilt" onClick={() => void act(approve({ siteId, id: d.id as Id<"socialPosts"> }), "Publishing to LinkedIn")}>
									{d.status === "failed" ? "Try again" : "Approve & publish"}
								</Button>
							)}
							{can("post.edit") && (
								<Button variant="secondary" size="sm" icon="PencilSimple" onClick={() => setEditing(true)}>
									Edit
								</Button>
							)}
							{can("post.approve") && (
								<Button variant="ghost" size="sm" icon="XCircle" onClick={() => void act(skip({ siteId, id: d.id as Id<"socialPosts"> }), "Digest skipped")}>
									Skip
								</Button>
							)}
						</>
					)}
				</div>
			)}
		</Card>
	);
}

function Live() {
	const siteId = useSiteId();
	const o = useQuery(api.social.overview, siteId ? { siteId } : "skip");
	const runNow = useMutation(api.social.runNow);
	const toast = useToast();
	const params = useSearchParams();
	const { can } = useSiteCms();
	const li = params.get("li");
	if (!siteId || !o) return null;
	const ready = o.account?.status === "connected" && !!o.account.orgUrn;
	return (
		<div className="flex flex-col gap-4">
			{li === "missing-scope" && (
				<Callout tone="block" icon="Warning" title="LinkedIn didn't grant company-page posting.">
					The LinkedIn app needs the Community Management API approved (w_organization_social, r_organization_admin).
				</Callout>
			)}
			{li === "denied" && <Callout tone="human" title="LinkedIn sign-in was cancelled.">Nothing was connected.</Callout>}
			<div className="grid gap-4 lg:grid-cols-[1fr_1.4fr]">
				<ConnectCard siteId={siteId} o={o} />
				<SettingsCard siteId={siteId} o={o} />
			</div>
			<div className="flex items-center gap-3">
				<h2 className="font-display text-lg">Digests</h2>
				{ready && can("post.approve") && (
					<Button variant="secondary" size="sm" icon="Sparkle" className="ms-auto" onClick={async () => {
						const r = await runNow({ siteId });
						toast(r.ok ? { text: "Preparing a digest from live posts", tone: "agent" } : { text: r.reason, tone: "block" });
					}}>
						Prepare a digest now
					</Button>
				)}
			</div>
			{o.digests.length === 0 ? (
				<EmptyState icon="PaperPlaneTilt" title="No digests yet" body={ready ? "The first one is prepared on the next digest day, or now with “Prepare a digest now”." : "Connect the LinkedIn company page and set the weekly digest."} />
			) : (
				o.digests.map((d) => <DigestCard key={d.id} siteId={siteId} d={d} />)
			)}
		</div>
	);
}

export function SocialPage() {
	if (!SITE_ON_CONVEX)
		return <EmptyState icon="PaperPlaneTilt" title="Social needs the live CMS" body="The social agent runs on the Convex backend." />;
	return <Live />;
}

