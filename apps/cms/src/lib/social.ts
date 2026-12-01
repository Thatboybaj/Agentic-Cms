// Social digest (every site): the weekly LinkedIn company-page post that rounds up live blog posts. Pure, so the
// agent's checks and the post text are tested without LinkedIn. The model writes only short briefs; headlines and
// links come from the site's own records, so a link can never be invented.

export const LINKEDIN_MAX = 3000; // LinkedIn post commentary limit
export const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type TDay = (typeof DAYS)[number];

export interface IDigestSettings {
	enabled: boolean;
	/** "approve": drafts wait for a person · "auto": publish on schedule. */
	mode: "approve" | "auto";
	/** Days the digest goes out (1–3 a week keeps the page from turning into a blog feed). */
	days: TDay[];
	/** Local hour (site time zone) the digest is prepared. */
	hour: number;
	/** Live posts per digest (1–5). */
	postsPerDigest: number;
	/** Up to 3 hashtags, without #. */
	hashtags: string[];
	/** Add utm_source=linkedin to links (counts the visits in Analytics). */
	utm: boolean;
}

export const DIGEST_DEFAULTS: IDigestSettings = { enabled: false, mode: "approve", days: ["tue"], hour: 9, postsPerDigest: 3, hashtags: [], utm: true };

export function settingsProblem(s: IDigestSettings): string | null {
	if (!s.days.length || s.days.length > 3) return "Pick 1 to 3 days a week";
	if (new Set(s.days).size !== s.days.length || s.days.some((d) => !DAYS.includes(d))) return "Pick each day once";
	if (!Number.isInteger(s.hour) || s.hour < 0 || s.hour > 23) return "Pick an hour from 0 to 23";
	if (!Number.isInteger(s.postsPerDigest) || s.postsPerDigest < 1 || s.postsPerDigest > 5) return "Use 1 to 5 posts per digest";
	if (s.hashtags.length > 3 || s.hashtags.some((h) => !/^[\p{L}\p{N}_]{2,40}$/u.test(h))) return "Up to 3 hashtags, letters and numbers only (no #)";
	return null;
}

/** The live posts a digest may feature: live, never featured, or last featured over `repeatAfterDays` ago; newest first. */
export function pickPosts<T extends { id: string; liveAt?: number; lastFeaturedAt?: number }>(posts: T[], n: number, now: number, repeatAfterDays = 120): T[] {
	const fresh = posts.filter((p) => p.liveAt && !p.lastFeaturedAt).sort((a, b) => b.liveAt! - a.liveAt!);
	const again = posts.filter((p) => p.liveAt && p.lastFeaturedAt && now - p.lastFeaturedAt > repeatAfterDays * 86_400_000).sort((a, b) => a.lastFeaturedAt! - b.lastFeaturedAt!);
	return [...fresh, ...again].slice(0, n);
}

// ─── LinkedIn "little" text format ───────────────────────────────────────────
// Post commentary treats \ | { } @ [ ] ( ) < > # * _ ~ as syntax: unescaped, LinkedIn cuts or rejects the text.
const RESERVED = /[\\|{}@[\]()<>#*_~]/g;
export const escapeLittle = (s: string) => s.replace(RESERVED, (c) => `\\${c}`);
export const hashtagLittle = (tag: string) => `{hashtag|\\#|${tag.replace(RESERVED, "")}}`;

export function withUtm(url: string, on: boolean, campaign = "weekly-digest"): string {
	if (!on) return url;
	try {
		const u = new URL(url);
		u.searchParams.set("utm_source", "linkedin");
		u.searchParams.set("utm_medium", "social");
		u.searchParams.set("utm_campaign", campaign);
		return u.toString();
	} catch {
		return url;
	}
}

export interface IDigestItem {
	postId: string;
	title: string;
	url: string;
	brief: string;
}

/** The post text in plain form (what the person reviews and edits). */
export function digestText(d: { opening: string; items: IDigestItem[]; closing: string; hashtags: string[] }): string {
	const parts = [d.opening.trim(), ...d.items.map((i) => `→ ${i.title.trim()}\n${i.brief.trim()}\n${i.url}`), d.closing.trim(), d.hashtags.length ? d.hashtags.map((h) => `#${h}`).join(" ") : ""];
	return parts.filter(Boolean).join("\n\n");
}

/** Plain text → LinkedIn commentary: reserved characters escaped, #tags as LinkedIn hashtags. */
export function toCommentary(text: string): string {
	return text
		.split(/(#[\p{L}\p{N}_]{2,40})/u)
		.map((part, i) => (i % 2 === 1 ? hashtagLittle(part.slice(1)) : escapeLittle(part)))
		.join("");
}

// ─── Checks on what the model wrote ──────────────────────────────────────────

const numbersOf = (t: string) => (t.match(/\d+(?:[.,]\d+)*/g) ?? []).map((n) => n.replace(/,/g, ""));

/** Why a brief can't be used, or null. `source` is the post's own text (title, meta, opening paragraphs). */
export function briefProblem(brief: string, source: string): string | null {
	const b = brief.trim();
	if (b.length < 30) return "too short";
	if (b.length > 280) return "longer than 280 characters";
	if (/https?:\/\/|www\./i.test(b)) return "contains a link (links are added by the CMS)";
	if (/\[[^\]]*\]/.test(b)) return "contains a bracketed note";
	if (/#\w/.test(b)) return "contains a hashtag";
	const known = new Set(numbersOf(source));
	const invented = numbersOf(b).filter((n) => !known.has(n));
	if (invented.length) return `states numbers the post doesn't (${invented.join(", ")})`;
	return null;
}

export function framingProblem(s: string, max: number): string | null {
	const t = s.trim();
	if (!t) return "empty";
	if (t.length > max) return `longer than ${max} characters`;
	if (/https?:\/\/|www\./i.test(t)) return "contains a link";
	if (/\[[^\]]*\]/.test(t)) return "contains a bracketed note";
	if (/\d/.test(t)) return "states a number";
	return null;
}

/** When the model can't be used: a plain digest from the posts' own meta descriptions. */
export function fallbackBrief(meta: string | undefined, firstParagraph: string): string {
	const src = (meta?.trim() || firstParagraph.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")).replace(/\s+/g, " ").trim();
	if (src.length <= 240) return src;
	const cut = src.slice(0, 240);
	return `${cut.slice(0, Math.max(cut.lastIndexOf(". ") + 1, cut.lastIndexOf(" "))).trim()}…`;
}

/** Local weekday + hour + date of a moment in a time zone (for "is a digest due"). */
export function localParts(at: number, timeZone: string): { day: TDay; hour: number; date: string } {
	const f = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", hour: "2-digit", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit" });
	const p = Object.fromEntries(f.formatToParts(new Date(at)).map((x) => [x.type, x.value]));
	return { day: String(p.weekday).toLowerCase().slice(0, 3) as TDay, hour: Number(p.hour), date: `${p.year}-${p.month}-${p.day}` };
}
