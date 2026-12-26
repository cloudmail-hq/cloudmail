/**
 * The demo's state: the mail in memory, the files made from it, and the
 * backend that answers the app. Built once per page load from the recorded
 * snapshot, so a reload starts over. No browser APIs here, so tests use it too.
 */

import { seedAgentDraft, seedSummaries } from "./ai";
import { seedAnalytics } from "./analytics-seed";
import { DemoBackend } from "./backend";
import { DemoCalendar } from "./calendar";
import { INVITATION_FILE } from "./calendar-seed";
import { DemoFiles } from "./files";
import { seedSettings } from "./settings-seed";
import { type DemoSnapshot, DemoStore } from "./store";

export interface DemoRuntime {
	store: DemoStore;
	files: DemoFiles;
	calendar: DemoCalendar;
	backend: DemoBackend;
}

/** The invitation Ruth's mail promises, as the next message of that conversation. */
function seedInvitation(store: DemoStore, calendar: DemoCalendar, files: DemoFiles): void {
	const thread = store.bySubject("Intro: Ruth Abara").filter((h) => h.mailboxId === store.owner && h.email.folder_id === "inbox");
	const last = thread[thread.length - 1]?.email;
	const ics = calendar.invitations.get(INVITATION_FILE);
	if (!last || !ics) return;
	const id = "demo-invitation-meridian";
	const bytes = new TextEncoder().encode(ics);
	const attachment = { id: `${id}-ics`, email_id: id, filename: INVITATION_FILE, mimetype: "text/calendar", size: bytes.length, content_id: null, disposition: "attachment", blocked: 0 };
	files.put(attachment.id, bytes, "text/calendar");
	store.box(store.owner).emails.set(id, {
		...last,
		id,
		subject: "Invitation: Intro call, Northwind and Meridian Hotels",
		date: new Date(Date.parse(last.date) + 6 * 60_000).toISOString(),
		body: "<div><p>As promised, here is the invitation for Tuesday. Speak soon.</p><p>Ruth</p></div>",
		message_id: "demo.meridian-intro.4@meridianhotels.example",
		in_reply_to: last.message_id,
		attachments: [attachment],
	});
}

export function createDemo(snapshot: DemoSnapshot, opts: { clock?: () => number; timeZone?: string } = {}): DemoRuntime {
	const store = new DemoStore(snapshot, opts.clock);
	seedSummaries(store);
	seedAgentDraft(store);
	const now = Date.parse(store.now());
	seedSettings(store, now);
	seedAnalytics(store, now);
	const files = new DemoFiles();
	const calendar = new DemoCalendar(opts.clock ?? Date.now, opts.timeZone ?? "UTC", () =>
		store.mailboxes(true).map((m) => ({ address: String(m.email), name: String(m.settings?.fromName ?? m.email) })),
	);
	seedInvitation(store, calendar, files);
	return { store, files, calendar, backend: new DemoBackend(store, files, calendar, opts.timeZone) };
}
