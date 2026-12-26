import type { GroupedPerson } from "../../shared/people";

const PEOPLE_CSV_HEADERS = ["Name", "Email", "Emails", "Unread", "Inboxes"] as const;

/**
 * Escape one CSV cell and neutralize values a spreadsheet could evaluate as a
 * formula (OWASP CSV injection guidance). RFC 4180 quoting handles commas,
 * quotes and line breaks.
 */
function csvCell(value: string | number | null | undefined): string {
	let text = String(value ?? "");
	if (/^[\s]*[=+\-@]/.test(text)) {
		text = `'${text}`;
	}
	if (/[",\r\n]/.test(text)) {
		return `"${text.replace(/"/g, '""')}"`;
	}
	return text;
}

/** Serialize the people currently listed into spreadsheet-safe CSV text. */
export function peopleToCsv(people: readonly GroupedPerson[]): string {
	const rows = [
		[...PEOPLE_CSV_HEADERS],
		...people.map((person) => [
			person.name ?? "",
			person.email,
			person.totalCount,
			person.unreadCount,
			person.recipientCount,
		]),
	];
	return rows.map((row) => row.map(csvCell).join(",")).join("\r\n");
}

/** Download the current People list as a CSV file, entirely in the browser. */
export function downloadPeopleCsv(
	people: readonly GroupedPerson[],
	filename = "people.csv",
): void {
	const blob = new Blob([peopleToCsv(people)], { type: "text/csv;charset=utf-8" });
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = filename;
	document.body.appendChild(link);
	link.click();
	link.remove();
	URL.revokeObjectURL(url);
}