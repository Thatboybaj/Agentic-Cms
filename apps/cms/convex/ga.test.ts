import { describe, expect, it } from "vitest";
import { gaWeek } from "./ga";

describe("Google Analytics weeks", () => {
	it("maps GA4 isoYearIsoWeek to the CMS week key", () => {
		expect(gaWeek("202647")).toBe("2026-W47");
		expect(gaWeek("202601")).toBe("2026-W01");
		expect(gaWeek("(other)")).toBeNull();
	});
});
