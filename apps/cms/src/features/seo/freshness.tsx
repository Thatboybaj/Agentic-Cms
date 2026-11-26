"use client";
// Where the SEO page's numbers come from and how fresh they are (every site). Search Console lags 2–3 days; when the
// nightly import hasn't run for longer, or failed, the page says so instead of silently showing old numbers.
import { useConvexAuth, useQuery } from "convex/react";
import { Callout, SourceNote } from "@/ds";
import { SITE_ON_CONVEX } from "@/features/shared/site-source";
import { useSite } from "@/lib/store";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";

const DAY = 86_400_000;

function Live() {
	const { slug } = useSite();
	const { isAuthenticated } = useConvexAuth();
	const resolved = useQuery(api.sites.bySlug, isAuthenticated ? { slug } : "skip");
	const siteId = resolved?.status === "ok" ? (resolved.site._id as Id<"sites">) : undefined;
	const st = useQuery(api.gsc.status, siteId ? { siteId } : "skip");
	const ga = useQuery(api.ga.status, siteId ? { siteId } : "skip");
	if (!st || st.status !== "connected" || !st.propertyUri) return null;
	const age = st.lastImportAt ? Math.floor((Date.now() - st.lastImportAt) / DAY) : null;
	const failed = st.lastErrorCode?.startsWith("import_failed") ? st.lastErrorCode.replace(/^import_failed:\s*/, "") : null;
	const stale = age !== null && age >= 2;
	const source = `Source: Google Search Console (${st.propertyUri.replace(/^sc-domain:/, "")}) · data through ${st.lastImportedDate ?? "—"} · Google reports 2–3 days late. ${ga?.status === "connected" && ga.propertyUri ? `Visits: Google Analytics (${ga.propertyName ?? ga.propertyUri}), organic search, through ${ga.lastImportedDate ?? "—"}.` : "Visits (sessions) need Google Analytics: connect it in Settings → Site."}`;
	if (failed || stale)
		return (
			<Callout tone="block" icon="WarningCircle" title={failed ? "The last Search Console import failed" : `Search Console hasn't imported for ${age} days`}>
				{source} {failed ? `Error: ${failed}. ` : ""}It retries every night; reconnect in Settings → Search Console if it keeps failing.
			</Callout>
		);
	return <SourceNote icon="Info">{source}</SourceNote>;
}

export function SeoFreshness() {
	if (!SITE_ON_CONVEX) return null;
	return <Live />;
}
