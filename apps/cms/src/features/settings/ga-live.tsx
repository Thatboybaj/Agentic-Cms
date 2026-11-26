"use client";
// Settings · Google Analytics on Convex (every site): connect (Google OAuth, read-only), pick the GA4 property, see
// the last import, disconnect. Organic-search sessions per week feed the SEO page's "Organic sessions" chart.
// Tokens never reach the browser.
import { useAction, useConvexAuth, useMutation, useQuery } from "convex/react";
import { useEffect, useState } from "react";
import { Button, Callout, Card, CardHeader, Chip, DataGap, KeyValue, RoleGate, Select, SourceNote } from "@/ds";
import { PERMISSIONS } from "@/lib/logic";
import { useSite } from "@/lib/store";
import type { TRole } from "@/lib/types";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";

type TProp = { uri: string; name: string; account: string; website: string | null };

export function LiveAnalyticsCard({ role }: { role: TRole }) {
	const { slug } = useSite();
	const { isAuthenticated } = useConvexAuth();
	const resolved = useQuery(api.sites.bySlug, isAuthenticated ? { slug } : "skip");
	const siteId = resolved?.status === "ok" ? (resolved.site._id as Id<"sites">) : undefined;
	const st = useQuery(api.ga.status, siteId ? { siteId } : "skip");
	const begin = useMutation(api.ga.beginOAuth);
	const list = useAction(api.ga.listProperties);
	const setProperty = useMutation(api.ga.setProperty);
	const disconnect = useAction(api.ga.disconnect);
	const [props, setProps] = useState<TProp[] | null>(null);
	const [pick, setPick] = useState<string>("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [changing, setChanging] = useState(false);

	const needList = st?.status === "connected" && (!st.propertyUri || changing);
	useEffect(() => {
		if (!siteId || !needList || props) return;
		void list({ siteId }).then((r) => {
			if (!r.ok) return setError(r.reason);
			setProps(r.properties);
			setPick(r.suggested ?? r.properties[0]?.uri ?? "");
		});
	}, [siteId, needList, props, list]);

	const connect = async () => {
		if (!siteId) return;
		setError(null);
		const r = await begin({ siteId });
		if (!r.ok) return setError(r.reason);
		if (r.url) window.location.assign(r.url);
	};
	const failed = st?.lastErrorCode?.startsWith("import_failed") ? st.lastErrorCode.replace(/^import_failed:\s*/, "") : null;

	return (
		<Card className="flex flex-col gap-3">
			<CardHeader icon="ChartLineUp" title="Google Analytics" meta="Visits (organic sessions)" />
			{st && !st.configured && (
				<Callout tone="block" icon="Warning" title="Google OAuth isn't set up on this deployment yet.">
					An admin adds GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to the Convex deployment.
				</Callout>
			)}
			{(error || failed) && (
				<Callout tone="block" title="Google Analytics didn't answer as expected.">
					{error ?? failed}
					{/has not been used|disabled/i.test(error ?? failed ?? "") ? " · Enable the Google Analytics Data API and Admin API in the Google Cloud project that holds the OAuth client." : ""}
				</Callout>
			)}
			{st?.status === "connected" && st.propertyUri && !changing ? (
				<>
					<Chip tone="pass" icon="CheckCircle" className="self-start">
						Connected · {st.propertyName ?? st.propertyUri}
					</Chip>
					<KeyValue
						rows={[
							{ k: "Google account", v: st.email ?? "—" },
							{ k: "Data through", v: st.lastImportedDate ?? "First import running" },
							{ k: "Last import", v: st.lastImportAt ? new Date(st.lastImportAt).toLocaleString() : "Not yet" },
						]}
					/>
					<SourceNote icon="Timer">Read-only · organic-search sessions per week · imported nightly</SourceNote>
					<RoleGate role={role} allow={PERMISSIONS["searchConsole.connect"]} action="change Google Analytics">
						<div className="flex gap-2">
							<Button variant="ghost" size="sm" icon="ArrowsClockwise" onClick={() => (setChanging(true), setProps(null))}>
								Change property
							</Button>
							<Button variant="ghost" size="sm" icon="PlugsConnected" loading={busy} onClick={async () => siteId && (setBusy(true), await disconnect({ siteId }), setBusy(false))}>
								Disconnect
							</Button>
						</div>
					</RoleGate>
				</>
			) : st?.status === "connected" ? (
				<div className="flex flex-col gap-3">
					<Chip tone="pass" icon="CheckCircle" className="self-start">
						Connected{st.email ? ` · ${st.email}` : ""}
					</Chip>
					{props && props.length === 0 ? (
						<DataGap label="No Analytics properties on this Google account" reason="Create a GA4 property for the site (or get access to it), then reconnect." />
					) : (
						<>
							<Select label="GA4 property" value={pick} options={(props ?? []).map((p) => ({ value: p.uri, label: p.name, hint: p.website ?? p.account }))} onChange={setPick} icon="ChartLineUp" className="w-full" />
							<Button
								variant="primary"
								size="sm"
								icon="Check"
								disabled={!pick}
								onClick={async () => {
									if (!siteId || !pick) return;
									const p = props?.find((x) => x.uri === pick);
									const r = await setProperty({ siteId, propertyUri: pick, ...(p ? { propertyName: p.name } : {}) });
									if (!r.ok) setError(r.reason);
									else setChanging(false);
								}}
							>
								Use this property
							</Button>
						</>
					)}
				</div>
			) : (
				<DataGap
					label={st?.status === "reconnect_required" ? "Google Analytics access expired" : st?.status === "missing_scope" ? "Google Analytics access wasn't granted" : "Google Analytics not connected"}
					reason="No visits (sessions): Search Console gives impressions and clicks only."
					action={
						<RoleGate role={role} allow={PERMISSIONS["searchConsole.connect"]} action="connect Google Analytics">
							<Button variant="secondary" size="sm" icon="Plugs" disabled={!st?.configured} onClick={connect}>
								{st?.status === "reconnect_required" ? "Reconnect" : "Connect"}
							</Button>
						</RoleGate>
					}
				/>
			)}
		</Card>
	);
}
