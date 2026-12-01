import { describe, expect, it } from "vitest";
import { briefProblem, DIGEST_DEFAULTS, digestText, escapeLittle, fallbackBrief, framingProblem, localParts, pickPosts, settingsProblem, toCommentary, withUtm } from "./social";

const DAY = 86_400_000;

describe("social digest (every site)", () => {
	it("picks only live posts, never-featured first, newest first; repeats only after the cool-down", () => {
		const now = 200 * DAY;
		const posts = [
			{ id: "old", liveAt: 10 * DAY },
			{ id: "new", liveAt: 150 * DAY },
			{ id: "shown-recently", liveAt: 100 * DAY, lastFeaturedAt: 190 * DAY },
			{ id: "shown-long-ago", liveAt: 20 * DAY, lastFeaturedAt: 30 * DAY },
			{ id: "draft" },
		];
		expect(pickPosts(posts, 3, now).map((p) => p.id)).toEqual(["new", "old", "shown-long-ago"]);
		expect(pickPosts(posts, 5, now).map((p) => p.id)).not.toContain("shown-recently");
	});

	it("escapes LinkedIn's reserved characters and turns #tags into hashtags", () => {
		expect(escapeLittle("Costs (QAR) & *more* #1 [x] @me")).toBe("Costs \\(QAR\\) & \\*more\\* \\#1 \\[x\\] \\@me");
		expect(toCommentary("Read it #AIautomation")).toBe("Read it {hashtag|\\#|AIautomation}");
		expect(toCommentary("https://baynor.qa/blog/x?utm_source=linkedin")).toBe("https://baynor.qa/blog/x?utm\\_source=linkedin");
	});

	it("builds the digest text from records, links added by code", () => {
		const t = digestText({ opening: "This week on the blog.", items: [{ postId: "p", title: "A guide", url: "https://s.qa/blog/a", brief: "What it covers." }], closing: "Which one first?", hashtags: ["AI", "Qatar"] });
		expect(t).toBe("This week on the blog.\n\n→ A guide\nWhat it covers.\nhttps://s.qa/blog/a\n\nWhich one first?\n\n#AI #Qatar");
		expect(withUtm("https://s.qa/blog/a", true)).toBe("https://s.qa/blog/a?utm_source=linkedin&utm_medium=social&utm_campaign=weekly-digest");
	});

	it("refuses briefs with links, notes, hashtags or numbers the post doesn't state", () => {
		const src = "Clinics cut no-shows with reminders sent 24 hours before.";
		expect(briefProblem("Reminders sent 24 hours before cut no-shows for clinics in Qatar.", src)).toBeNull();
		expect(briefProblem("Reminders cut no-shows by 40% for clinics in Qatar, our guide shows.", src)).toMatch(/numbers/);
		expect(briefProblem("See https://x.com for clinics in Qatar and their reminders.", src)).toMatch(/link/);
		expect(framingProblem("New on the blog this week.", 200)).toBeNull();
		expect(framingProblem("3 new guides", 200)).toMatch(/number/);
		expect(fallbackBrief("Short meta.", "ignored")).toBe("Short meta.");
	});

	it("validates settings and reads the local day and hour", () => {
		expect(settingsProblem(DIGEST_DEFAULTS)).toBeNull();
		expect(settingsProblem({ ...DIGEST_DEFAULTS, days: ["mon", "tue", "wed", "thu"] })).toMatch(/1 to 3/);
		expect(settingsProblem({ ...DIGEST_DEFAULTS, postsPerDigest: 9 })).toMatch(/1 to 5/);
		expect(localParts(Date.UTC(2026, 11, 1, 6, 30), "Asia/Qatar")).toEqual({ day: "tue", hour: 9, date: "2026-12-01" });
	});
});
