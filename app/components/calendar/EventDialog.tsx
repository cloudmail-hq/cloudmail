/**
 * Make or change an event: title, time, all day, place, attendees,
 * description, recurrence presets, calendar.
 *
 * Saving stores the event. When it has attendees and this mailbox organises
 * it, "Save and send invitations" also mails them a METHOD:REQUEST, and
 * deleting such an event offers to send a cancellation.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2, MapPin, Repeat, Trash2, Users } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import RecipientInput from "~/components/mail/RecipientInput";
import {
	DANGER_BUTTON_CLASS,
	PRIMARY_BUTTON_CLASS,
	SECONDARY_BUTTON_CLASS,
	SETTINGS_INPUT_CLASS,
} from "~/components/settings/settings-ui";
import {
	RECURRENCE_LABELS,
	addDays,
	presetFor,
	rruleFor,
	toDateInput,
	toLocalInput,
	type RecurrencePreset,
} from "~/lib/calendar-view";
import { toast } from "~/lib/toast";
import { ApiError } from "~/services/api";
import { splitEmailList } from "~/lib/utils";
import { useDeleteEvent, useEvent, useSaveEvent, useSendInvitations } from "~/queries/calendar";
import type { CalendarInfo } from "../../../shared/calendar-api";

export interface EventDraft {
	/** Existing event id, or null for a new one. */
	id: string | null;
	start: Date;
	end: Date;
	allDay: boolean;
}

const PRESETS: RecurrencePreset[] = ["none", "daily", "weekdays", "weekly", "monthly", "yearly"];

function localZone(): string {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
	} catch {
		return "UTC";
	}
}

/**
 * Whether two instants fall in the same minute. The time inputs hold minutes
 * only, so an event stored with seconds is unchanged when its minute is.
 */
function sameMinute(a: string, b: string | null | undefined): boolean {
	const x = Date.parse(a);
	const y = Date.parse(b ?? "");
	return Number.isFinite(x) && Number.isFinite(y) && Math.floor(x / 60000) === Math.floor(y / 60000);
}

export default function EventDialog({
	mailboxId,
	calendars,
	draft,
	onClose,
}: {
	mailboxId: string;
	calendars: CalendarInfo[];
	draft: EventDraft | null;
	onClose: () => void;
}) {
	const eventQuery = useEvent(mailboxId, draft?.id ?? null);
	// Each opening fetches the event again and uses only a copy fetched after
	// it opened: a cached one may be older than the server's. (The dialog stays
	// mounted between openings, so this is per opening, not per mount.)
	const [openedAt, setOpenedAt] = useState(0);
	const { refetch } = eventQuery;
	useEffect(() => {
		if (!draft?.id) return;
		setOpenedAt(Date.now());
		void refetch();
	}, [draft, refetch]);
	const fresh = openedAt > 0 && eventQuery.dataUpdatedAt >= openedAt;
	const existing = draft?.id && fresh ? eventQuery.data : undefined;
	const loadFailed = eventQuery.isError && eventQuery.errorUpdatedAt >= openedAt;
	const save = useSaveEvent();
	const remove = useDeleteEvent();
	const invite = useSendInvitations();

	const [summary, setSummary] = useState("");
	const [location, setLocation] = useState("");
	const [description, setDescription] = useState("");
	const [allDay, setAllDay] = useState(false);
	const [start, setStart] = useState("");
	const [end, setEnd] = useState("");
	const [attendees, setAttendees] = useState("");
	const [preset, setPreset] = useState<RecurrencePreset>("none");
	const [calendarId, setCalendarId] = useState<string>("");
	const [error, setError] = useState<string | null>(null);

	// Fill the form once per opened event. Queries refetch while the dialog is
	// open (window focus, a CalDAV sync, an answer arriving), and that must not
	// overwrite what the person is typing.
	const filledFor = useRef<string | null>(null);
	/** A cancellation already sent for this event, so a retried delete does not send another. */
	const cancelled = useRef<{ id: string; sent: { status?: string } } | null>(null);
	/** Guests a partial send did not reach, so sending again does not repeat the others. */
	const pendingGuests = useRef<{ id: string; sequence: number; guests: string[] } | null>(null);
	/** Guests a partial cancellation did not reach, so a retry does not cancel twice. */
	const cancelLeft = useRef<{ id: string; guests: string[] } | null>(null);
	/**
	 * The event as the form was filled from it. An edit is the difference
	 * between the form and this, not the live query: a refetch while the
	 * dialog is open must not make untouched fields look edited.
	 */
	const baseline = useRef<typeof existing | null>(null);
	useEffect(() => {
		if (!draft) {
			filledFor.current = null;
			baseline.current = null;
			return;
		}
		const key = draft.id ? `event:${draft.id}:${existing ? "loaded" : "loading"}` : `new:${draft.start.getTime()}`;
		// The calendar list may arrive after a new event's form is filled: pick
		// the default then, without clearing what has been typed.
		if (!draft.id && filledFor.current === key) {
			if (calendars.length > 0) setCalendarId((c) => c || (calendars.find((x) => x.isDefault)?.id ?? calendars[0]?.id ?? ""));
			return;
		}
		if (filledFor.current === key) return;
		filledFor.current = key;
		setError(null);
		if (draft.id && existing) {
			baseline.current = existing;
			const s = existing.start ? new Date(existing.start) : draft.start;
			const e = existing.end ? new Date(existing.end) : draft.end;
			setSummary(existing.summary);
			setLocation(existing.location);
			setDescription(existing.description);
			setAllDay(existing.all_day);
			if (existing.all_day) {
				const sd = new Date(s.getUTCFullYear(), s.getUTCMonth(), s.getUTCDate());
				const ed = addDays(new Date(e.getUTCFullYear(), e.getUTCMonth(), e.getUTCDate()), -1);
				setStart(toDateInput(sd));
				setEnd(toDateInput(ed < sd ? sd : ed));
			} else {
				setStart(toLocalInput(s));
				setEnd(toLocalInput(e));
			}
			setAttendees(existing.attendees.map((a) => a.email).filter((a) => a !== mailboxId.toLowerCase()).join(", "));
			setPreset(presetFor(existing.rrule));
			setCalendarId(existing.calendar_id);
		} else if (!draft.id) {
			baseline.current = null;
			setSummary("");
			setLocation("");
			setDescription("");
			setAllDay(draft.allDay);
			setStart(draft.allDay ? toDateInput(draft.start) : toLocalInput(draft.start));
			setEnd(draft.allDay ? toDateInput(draft.start) : toLocalInput(draft.end));
			setAttendees("");
			setPreset("none");
			setCalendarId(calendars.find((c) => c.isDefault)?.id ?? calendars[0]?.id ?? "");
		}
	}, [draft, existing, calendars, mailboxId]);

	const attendeeList = useMemo(() => splitEmailList(attendees), [attendees]);
	const isOrganizer = !existing?.organizer || existing.organizer.email === mailboxId.toLowerCase();
	const busy = save.isPending || remove.isPending || invite.isPending;

	const body = () => {
		// An edit diffs against the event as loaded; one that never loaded is refused,
		// or a blank form would replace the stored event.
		const existing = baseline.current;
		if (draft?.id && !existing) throw new Error("The event could not be loaded. Close it and try again.");
		const startDate = allDay ? new Date(`${start}T00:00:00`) : new Date(start);
		if (!summary.trim()) throw new Error("Give the event a title.");
		if (Number.isNaN(startDate.getTime())) throw new Error("Pick a start.");
		let startValue: string;
		let endValue: string;
		if (allDay) {
			const last = end ? new Date(`${end}T00:00:00`) : startDate;
			if (last < startDate) throw new Error("The event ends before it starts.");
			startValue = start;
			endValue = toDateInput(addDays(last, 1));
		} else {
			const endDate = end ? new Date(end) : new Date(startDate.getTime() + 60 * 60 * 1000);
			if (endDate < startDate) throw new Error("The event ends before it starts.");
			startValue = startDate.toISOString();
			endValue = endDate.toISOString();
		}
		// An edit keeps the event's own zone, and an event stored in UTC
		// (timezone null) stays in UTC; a new event takes the browser's.
		// An all-day event has no zone, so one turned into a timed event takes the browser's.
		const zone = allDay ? null : draft?.id && existing && !existing.all_day ? existing.timezone : localZone();
		const startMoved =
			!existing ||
			allDay !== existing.all_day ||
			(allDay ? startValue !== (existing.start ?? "").slice(0, 10) : !sameMinute(startValue, existing.start));
		// A weekly rule's day is the start's weekday in the event's zone (UTC for a UTC event).
		const rrule = rruleFor(preset, startDate, existing?.rrule ?? null, allDay ? null : (zone ?? "UTC"), startMoved);
		const full = {
			...(draft?.id ? {} : { calendar_id: calendarId || undefined }),
			summary: summary.trim(),
			location,
			description,
			all_day: allDay,
			start: startValue,
			end: endValue,
			// An edit keeps the event's own zone: a weekly 09:00 New York meeting
			// stays one even when edited from a browser in London.
			timezone: zone,
			rrule,
			...(isOrganizer ? { attendees: attendeeList.map((email) => ({ email })) } : {}),
		};
		if (!draft?.id || !existing) return full;
		// An edit sends only what changed: an unchanged time, place or guest
		// list must not count as a new revision, which would make the answers
		// to the invitation guests already hold count as stale.
		const sameTime =
			allDay === existing.all_day &&
			(allDay
				? startValue === (existing.start ?? "").slice(0, 10) && endValue === (existing.end ?? "").slice(0, 10)
				: sameMinute(startValue, existing.start) && sameMinute(endValue, existing.end));
		const sameGuests =
			[...attendeeList].sort().join(",") ===
			existing.attendees
				.map((a) => a.email)
				.filter((a) => a !== mailboxId.toLowerCase())
				.sort()
				.join(",");
		return {
			...(full.summary !== existing.summary ? { summary: full.summary } : {}),
			...(location !== existing.location ? { location } : {}),
			...(description !== existing.description ? { description } : {}),
			...(sameTime ? {} : { all_day: full.all_day, start: full.start, end: full.end, timezone: full.timezone }),
			...(rrule !== existing.rrule ? { rrule } : {}),
			...(isOrganizer && !sameGuests ? { attendees: full.attendees } : {}),
		};
	};

	const submit = async (sendInvites: boolean) => {
		setError(null);
		let payload;
		try {
			payload = body();
		} catch (e) {
			setError((e as Error).message);
			return;
		}
		let saved;
		try {
			saved = await save.mutateAsync({ mailboxId, id: draft?.id ?? null, body: payload });
		} catch (e) {
			setError((e as Error)?.message || "The event could not be saved.");
			return;
		}
		// The event exists from here on: a failed send must not lead to saving it again.
		if (sendInvites && attendeeList.length > 0) {
			// After a partial send, only the guests not reached yet: those still
			// on the list, plus anyone added since (the server also drops any
			// address that is no longer a guest). A save that changed anything
			// but the guest list (title and description included, which do not
			// move SEQUENCE) is new content every guest needs.
			const kept = pendingGuests.current;
			const changedContent = Object.keys(payload).some((k) => k !== "attendees");
			const pending = kept && kept.id === saved.id && kept.sequence === saved.sequence && !changedContent ? kept : null;
			if (kept && !pending) pendingGuests.current = null;
			const prior = baseline.current ? baseline.current.attendees.map((a) => a.email) : [];
			const added = attendeeList.filter((a) => !prior.includes(a.toLowerCase()));
			const only = pending ? [...new Set([...pending.guests.filter((g) => attendeeList.some((a) => a.toLowerCase() === g)), ...added])] : undefined;
			if (only && only.length === 0) {
				// Everyone still on the list already has it; an empty list would mean everyone.
				pendingGuests.current = null;
				toast.success("Saved. Every guest already has the invitation.");
				onClose();
				return;
			}
			try {
				const sent = await invite.mutateAsync({ mailboxId, id: saved.id, attendees: only });
				pendingGuests.current = null;
				const count = only?.length ?? attendeeList.length;
				if (sent.status === "pending_approval") toast.success("Saved. The invitations are waiting for approval.");
				else toast.success(`Saved. Invitations sent to ${count} ${count === 1 ? "person" : "people"}.`);
			} catch (e) {
				const remaining = e instanceof ApiError && Array.isArray(e.body.remaining) ? (e.body.remaining as string[]) : null;
				if (remaining?.length) pendingGuests.current = { id: saved.id, sequence: saved.sequence, guests: remaining };
				toast.error(
					`Saved, but ${remaining?.length ? `${remaining.length} invitations were not sent` : "the invitations were not sent"}: ${(e as Error)?.message || "error"}${remaining?.length ? " Save and send again to reach them." : ""}`,
				);
			}
		} else {
			// New content invalidates a remembered partial send: every guest needs it next time.
			if (Object.keys(payload).some((k) => k !== "attendees")) pendingGuests.current = null;
			toast.success("Saved.");
		}
		onClose();
	};

	const destroy = async (notify: boolean) => {
		if (!draft?.id) return;
		const id = draft.id;
		// The cancellation needs the stored event, so it goes first. One that
		// went out is remembered: a retry after a failed delete only deletes.
		let sent = cancelled.current?.id === id ? cancelled.current.sent : null;
		try {
			if (notify && !sent) {
				// After a partial failure, only the guests the cancellation did not reach.
				const left = cancelLeft.current?.id === id ? cancelLeft.current.guests : undefined;
				sent = await invite.mutateAsync({ mailboxId, id, cancel: true, attendees: left });
				cancelled.current = { id, sent };
				cancelLeft.current = null;
			}
		} catch (e) {
			const remaining = e instanceof ApiError && Array.isArray(e.body.remaining) ? (e.body.remaining as string[]) : null;
			if (remaining?.length) cancelLeft.current = { id, guests: remaining };
			setError(
				remaining?.length
					? `${remaining.length} guests were not told it is cancelled: ${(e as Error)?.message || "error"}. Try again to reach only them.`
					: (e as Error)?.message || "The cancellation could not be sent.",
			);
			return;
		}
		try {
			await remove.mutateAsync({ mailboxId, id });
		} catch (e) {
			const why = (e as Error)?.message || "The event could not be deleted.";
			setError(sent ? `Attendees were told it is cancelled, but the event was not deleted: ${why}` : why);
			return;
		}
		cancelled.current = null;
		toast.success(
			!notify ? "Deleted." : sent?.status === "pending_approval" ? "Deleted. The cancellation is waiting for approval." : "Deleted. Attendees were told it is cancelled.",
		);
		onClose();
	};

	const hasAttendees = attendeeList.length > 0;
	const recurring = preset !== "none";
	const presetOptions = preset === "custom" ? [...PRESETS, "custom" as const] : PRESETS;

	return (
		<Dialog open={!!draft} onOpenChange={(open) => !open && onClose()}>
			<DialogContent className="max-h-[90dvh] max-w-xl overflow-y-auto">
				<DialogHeader>
					<DialogTitle>{draft?.id ? "Edit event" : "New event"}</DialogTitle>
					<DialogDescription className="sr-only">Title, time, place, attendees and repeat.</DialogDescription>
				</DialogHeader>
				{draft?.id && !existing && !loadFailed ? (
					<div className="flex items-center gap-2 text-sm text-text-secondary">
						<Loader2 size={14} className="animate-spin" aria-hidden /> Loading…
					</div>
				) : draft?.id && loadFailed && !existing ? (
					<p className="text-sm text-destructive" role="alert">
						The event could not be loaded. Close this and open it again.
					</p>
				) : (
					<form
						className="space-y-3"
						onSubmit={(e) => {
							e.preventDefault();
							void submit(false);
						}}
					>
						<input
							aria-label="Title"
							placeholder="Title"
							className={`${SETTINGS_INPUT_CLASS} h-10 text-[15px] font-medium`}
							value={summary}
							onChange={(e) => setSummary(e.target.value)}
							maxLength={1000}
							// biome-ignore lint/a11y/noAutofocus: the dialog opens on purpose.
							autoFocus
						/>
						<div className="grid gap-2 sm:grid-cols-2">
							<label className="space-y-1 text-[11px] font-medium text-text-secondary">
								<span>Starts</span>
								<input
									type={allDay ? "date" : "datetime-local"}
									className={SETTINGS_INPUT_CLASS}
									value={start}
									onChange={(e) => setStart(e.target.value)}
									required
								/>
							</label>
							<label className="space-y-1 text-[11px] font-medium text-text-secondary">
								<span>Ends</span>
								<input
									type={allDay ? "date" : "datetime-local"}
									className={SETTINGS_INPUT_CLASS}
									value={end}
									onChange={(e) => setEnd(e.target.value)}
								/>
							</label>
						</div>
						<div className="flex flex-wrap items-center gap-x-4 gap-y-2">
							<label className="inline-flex items-center gap-2 text-sm text-text-primary">
								<input
									type="checkbox"
									checked={allDay}
									onChange={(e) => {
										const next = e.target.checked;
										setAllDay(next);
										setStart((v) => (next ? v.slice(0, 10) : v.length === 10 ? `${v}T09:00` : v));
										setEnd((v) => (next ? v.slice(0, 10) : v.length === 10 ? `${v}T10:00` : v));
									}}
								/>
								All day
							</label>
							<label className="inline-flex items-center gap-2 text-sm text-text-primary">
								<Repeat size={13} className="text-text-tertiary" aria-hidden />
								<span className="sr-only">Repeat</span>
								<select
									className={`${SETTINGS_INPUT_CLASS} h-8 w-auto`}
									value={preset}
									onChange={(e) => setPreset(e.target.value as RecurrencePreset)}
								>
									{presetOptions.map((p) => (
										<option key={p} value={p}>
											{RECURRENCE_LABELS[p]}
										</option>
									))}
								</select>
							</label>
							{!draft?.id && calendars.length > 1 && (
								<label className="inline-flex items-center gap-2 text-sm text-text-primary">
									<span className="text-[11px] font-medium text-text-secondary">Calendar</span>
									<select
										className={`${SETTINGS_INPUT_CLASS} h-8 w-auto`}
										value={calendarId}
										onChange={(e) => setCalendarId(e.target.value)}
									>
										{calendars.map((c) => (
											<option key={c.id} value={c.id}>
												{c.name}
											</option>
										))}
									</select>
								</label>
							)}
						</div>
						<label className="flex items-center gap-2">
							<MapPin size={14} className="shrink-0 text-text-tertiary" aria-hidden />
							<input
								aria-label="Location"
								placeholder="Add a place or a link"
								className={SETTINGS_INPUT_CLASS}
								value={location}
								onChange={(e) => setLocation(e.target.value)}
								maxLength={1000}
							/>
						</label>
						{isOrganizer ? (
							<div className="flex items-start gap-2">
								<Users size={14} className="mt-2.5 shrink-0 text-text-tertiary" aria-hidden />
								<div className="min-w-0 flex-1">
									<RecipientInput
										label="Attendees"
										value={attendees}
										onChange={setAttendees}
										placeholder="Invite people by name or address"
										mailboxId={mailboxId}
									/>
								</div>
							</div>
						) : (
							<p className="text-xs text-text-secondary">
								Organised by {existing?.organizer?.name || existing?.organizer?.email}. Only the organiser changes the guest list.
							</p>
						)}
						{existing?.attendees.length ? (
							<ul className="space-y-0.5 pl-6 text-[11px] text-text-secondary">
								{existing.attendees.map((a) => (
									<li key={a.email} className="flex justify-between gap-2">
										<span className="truncate">{a.name || a.email}</span>
										<span className="shrink-0 text-text-tertiary">
											{{ ACCEPTED: "Accepted", DECLINED: "Declined", TENTATIVE: "Maybe", DELEGATED: "Delegated", "NEEDS-ACTION": "No reply yet" }[a.partstat]}
										</span>
									</li>
								))}
							</ul>
						) : null}
						<textarea
							aria-label="Description"
							placeholder="Description"
							className={`${SETTINGS_INPUT_CLASS} h-24 py-2`}
							value={description}
							onChange={(e) => setDescription(e.target.value)}
							maxLength={20000}
						/>
						{recurring && draft?.id && (
							<p className="text-[11px] text-text-tertiary">Changes apply to every occurrence.</p>
						)}
						{error && (
							<p className="text-sm text-destructive" role="alert">
								{error}
							</p>
						)}
						<div className="flex flex-wrap items-center justify-between gap-2 pt-1">
							<div className="flex gap-2">
								{draft?.id && (
									<>
										<button type="button" disabled={busy} className={DANGER_BUTTON_CLASS} onClick={() => void destroy(false)}>
											<Trash2 size={13} aria-hidden /> Delete
										</button>
										{isOrganizer && hasAttendees && (
											<button type="button" disabled={busy} className={SECONDARY_BUTTON_CLASS} onClick={() => void destroy(true)}>
												Delete and tell attendees
											</button>
										)}
									</>
								)}
							</div>
							<div className="flex gap-2">
								<button type="submit" disabled={busy} className={hasAttendees && isOrganizer ? SECONDARY_BUTTON_CLASS : PRIMARY_BUTTON_CLASS}>
									Save
								</button>
								{hasAttendees && isOrganizer && (
									<button type="button" disabled={busy} className={PRIMARY_BUTTON_CLASS} onClick={() => void submit(true)}>
										Save and send invitations
									</button>
								)}
							</div>
						</div>
					</form>
				)}
			</DialogContent>
		</Dialog>
	);
}
