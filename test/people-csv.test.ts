import { describe, expect, it } from "vitest";
import { peopleToCsv } from "../app/lib/people-csv";
import type { GroupedPerson } from "../shared/people";

function person(overrides: Partial<GroupedPerson> = {}): GroupedPerson {
	return {
		type: "person",
		id: "jane@example.com",
		email: "jane@example.com",
		name: "Jane Doe",
		lastEmailAt: 0,
		unreadCount: 0,
		totalCount: 1,
		recipientCount: 1,
		recipients: ["hello@example.com"],
		hasAttachment: 0,
		senderAuth: 1,
		...overrides,
	};
}

describe("peopleToCsv", () => {
	it("writes a header row and one row per person with the list counts", () => {
		const csv = peopleToCsv([
			person({ totalCount: 12, unreadCount: 3, recipientCount: 2 }),
		]);

		expect(csv).toBe(
			[
				"Name,Email,Emails,Unread,Inboxes",
				"Jane Doe,jane@example.com,12,3,2",
			].join("\r\n"),
		);
	});

	it("leaves a missing display name empty", () => {
		const csv = peopleToCsv([person({ name: null, totalCount: 0 })]);
		expect(csv.split("\r\n")[1]).toBe(",jane@example.com,0,0,1");
	});

	it("quotes commas, quotes and line breaks per RFC 4180", () => {
		const csv = peopleToCsv([
			person({
				id: "comma@example.com",
				email: "comma@example.com",
				name: 'Doe, "Jane"',
				totalCount: 2,
			}),
			person({
				id: "newline@example.com",
				email: "newline@example.com",
				name: "Line\nBreak",
				totalCount: 2,
			}),
		]);

		expect(csv.split("\r\n")[1]).toBe(
			'"Doe, ""Jane""",comma@example.com,2,0,1',
		);
		expect(csv).toContain('"Line\nBreak",newline@example.com,2,0,1');
	});

	it("neutralizes values starting with spreadsheet formula characters", () => {
		const csv = peopleToCsv([
			person({ id: "a@example.com", email: "a@example.com", name: "=SUM(A1:A2)" }),
			person({ id: "b@example.com", email: "b@example.com", name: "+cmd" }),
			person({ id: "c@example.com", email: "c@example.com", name: "-1+1" }),
			person({ id: "d@example.com", email: "d@example.com", name: "@SUM(A1:A2)" }),
			person({ id: "e@example.com", email: "=evil@example.com", name: null }),
		]);
		const rows = csv.split("\r\n");

		expect(rows[1]).toBe("'=SUM(A1:A2),a@example.com,1,0,1");
		expect(rows[2]).toBe("'+cmd,b@example.com,1,0,1");
		expect(rows[3]).toBe("'-1+1,c@example.com,1,0,1");
		expect(rows[4]).toBe("'@SUM(A1:A2),d@example.com,1,0,1");
		expect(rows[5]).toBe(",'=evil@example.com,1,0,1");
	});
});