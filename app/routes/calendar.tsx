/**
 * The calendar: month, week and day views of one mailbox's calendars, with an
 * event dialog. The same events sync to calendar apps over CalDAV.
 */

import { useEffect, useMemo, useState } from "react";
import { CalendarDays, ChevronLeft, ChevronRight, Plus, Repeat } from "lucide-react";
import DashboardLayout from "~/components/DashboardLayout";
import { ModuleBar } from "~/components/ModuleBar";
import EventDialog, { type EventDraft } from "~/components/calendar/EventDialog";
import MailboxPicker, { usePageMailbox } from "~/components/calendar/MailboxPicker";
import { PRIMARY_BUTTON_CLASS, SECONDARY_BUTTON_CLASS } from "~/components/settings/settings-ui";
import {
	layoutDay,
	localSpan,
	onDay,
	sameDay,
	shiftAnchor,
	startOfDay,
	viewRange,
	type CalendarMode,
} from "~/lib/calendar-view";
import { cn } from "~/lib/utils";
import { useCalendars, useOccurrences } from "~/queries/calendar";
import type { CalendarInfo, OccurrenceView } from "../../shared/calendar-api";

export function meta() {
	return [{ title: "Calendar" }];
}

const HOUR_PX = 48;
const FALLBACK_COLOR = "#6E56CF";

function colorOf(calendars: CalendarInfo[], id: string): string {
	return calendars.find((c) => c.id === id)?.color ?? FALLBACK_COLOR;
}

function timeLabel(d: Date): string {
	return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

function titleFor(mode: CalendarMode, anchor: Date, days: Date[]): string {
	if (mode === "month") return anchor.toLocaleDateString(undefined, { month: "long", year: "numeric" });
	if (mode === "day") return anchor.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
	const first = days[0]!;
	const last = days[days.length - 1]!;
	const sameMonth = first.getMonth() === last.getMonth();
	return `${first.toLocaleDateString(undefined, { day: "numeric", ...(sameMonth ? {} : { month: "short" }) })} – ${last.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}`;
}

function EventChip({ o, color, onOpen, compact }: { o: OccurrenceView; color: string; onOpen: () => void; compact?: boolean }) {
	const { start } = localSpan(o);
	const cancelled = o.status === "CANCELLED";
	return (
		<button
			type="button"
			onClick={(e) => {
				e.stopPropagation();
				onOpen();
			}}
			className={cn(
				"flex w-full min-w-0 items-center gap-1 rounded-[4px] px-1 py-px text-left text-[11px] leading-4 hover:brightness-95",
				o.all_day ? "text-white" : "text-text-primary hover:bg-bg-muted",
				cancelled && "line-through opacity-60",
			)}
			style={o.all_day ? { backgroundColor: color } : undefined}
			title={o.summary}
		>
			{!o.all_day && <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: color }} aria-hidden />}
			{!o.all_day && !compact && <span className="shrink-0 tabular-nums text-text-tertiary">{timeLabel(start)}</span>}
			<span className="truncate">{o.summary || "Untitled"}</span>
		</button>
	);
}

function MonthView({
	days,
	anchor,
	list,
	calendars,
	onOpen,
	onCreate,
}: {
	days: Date[];
	anchor: Date;
	list: OccurrenceView[];
	calendars: CalendarInfo[];
	onOpen: (o: OccurrenceView) => void;
	onCreate: (day: Date) => void;
}) {
	const today = new Date();
	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="grid grid-cols-7 border-b border-border text-[11px] font-medium text-text-tertiary">
				{days.slice(0, 7).map((d) => (
					<div key={d.toISOString()} className="px-2 py-1.5">
						{d.toLocaleDateString(undefined, { weekday: "short" })}
					</div>
				))}
			</div>
			<div className="grid min-h-0 flex-1 grid-cols-7 grid-rows-6">
				{days.map((d) => {
					const items = onDay(list, d);
					const outside = d.getMonth() !== anchor.getMonth();
					return (
						<div
							key={d.toISOString()}
							role="button"
							tabIndex={-1}
							onClick={() => onCreate(d)}
							onKeyDown={() => {}}
							className={cn("min-h-[84px] min-w-0 cursor-default overflow-hidden border-b border-r border-border p-1", outside && "bg-bg-subtle/60")}
						>
							<div className="mb-0.5 flex justify-end">
								<span
									className={cn(
										"flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-[11px] tabular-nums",
										sameDay(d, today) ? "bg-accent font-semibold text-accent-foreground" : outside ? "text-text-tertiary" : "text-text-secondary",
									)}
								>
									{d.getDate()}
								</span>
							</div>
							<div className="space-y-px">
								{items.slice(0, 3).map((o) => (
									<EventChip key={`${o.event_id}:${o.recurrence_id}`} o={o} color={colorOf(calendars, o.calendar_id)} onOpen={() => onOpen(o)} />
								))}
								{items.length > 3 && <p className="px-1 text-[10px] text-text-tertiary">{items.length - 3} more</p>}
							</div>
						</div>
					);
				})}
			</div>
		</div>
	);
}

function TimeGrid({
	days,
	list,
	calendars,
	onOpen,
	onCreate,
}: {
	days: Date[];
	list: OccurrenceView[];
	calendars: CalendarInfo[];
	onOpen: (o: OccurrenceView) => void;
	onCreate: (start: Date, allDay: boolean) => void;
}) {
	const today = new Date();
	const now = new Date();
	const nowTop = (now.getHours() * 60 + now.getMinutes()) * (HOUR_PX / 60);
	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="flex border-b border-border">
				<div className="w-14 shrink-0" />
				{days.map((d) => (
					<div key={d.toISOString()} className="min-w-0 flex-1 border-l border-border px-1 py-1">
						<button
							type="button"
							onClick={() => onCreate(d, true)}
							className={cn("w-full text-left text-[11px] font-medium", sameDay(d, today) ? "text-accent" : "text-text-secondary")}
						>
							{d.toLocaleDateString(undefined, { weekday: "short", day: "numeric" })}
						</button>
						<div className="mt-0.5 space-y-px">
							{onDay(list, d)
								.filter((o) => o.all_day)
								.map((o) => (
									<EventChip key={`${o.event_id}:${o.recurrence_id}`} o={o} color={colorOf(calendars, o.calendar_id)} onOpen={() => onOpen(o)} />
								))}
						</div>
					</div>
				))}
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto" ref={(el) => {
				if (el && !el.dataset.scrolled) {
					el.scrollTop = 7 * HOUR_PX;
					el.dataset.scrolled = "1";
				}
			}}>
				<div className="relative flex" style={{ height: 24 * HOUR_PX }}>
					<div className="w-14 shrink-0">
						{Array.from({ length: 24 }, (_, h) => (
							<div key={h} className="relative text-right text-[10px] text-text-tertiary" style={{ height: HOUR_PX }}>
								<span className="absolute -top-1.5 right-2">{h === 0 ? "" : timeLabel(new Date(2000, 0, 1, h))}</span>
							</div>
						))}
					</div>
					{days.map((d) => (
						<div
							key={d.toISOString()}
							className="relative min-w-0 flex-1 border-l border-border"
							onClick={(e) => {
								const rect = (e.currentTarget as HTMLDivElement).getBoundingClientRect();
								const minutes = Math.floor(((e.clientY - rect.top) / HOUR_PX) * 2) * 30;
								onCreate(new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, minutes), false);
							}}
							onKeyDown={() => {}}
							role="presentation"
						>
							{Array.from({ length: 24 }, (_, h) => (
								<div key={h} className="border-b border-border/60" style={{ height: HOUR_PX }} />
							))}
							{sameDay(d, today) && <div className="absolute inset-x-0 z-10 h-px bg-destructive" style={{ top: nowTop }} aria-hidden />}
							{layoutDay(list, d).map((p) => {
								const color = colorOf(calendars, p.o.calendar_id);
								const { start, end } = localSpan(p.o);
								return (
									<button
										key={`${p.o.event_id}:${p.o.recurrence_id}`}
										type="button"
										onClick={(e) => {
											e.stopPropagation();
											onOpen(p.o);
										}}
										className={cn("absolute overflow-hidden rounded-[4px] border-l-2 px-1 py-0.5 text-left text-[11px] leading-tight text-text-primary", p.o.status === "CANCELLED" && "line-through opacity-60")}
										style={{
											top: p.top * (HOUR_PX / 60),
											height: Math.max(18, p.height * (HOUR_PX / 60) - 1),
											left: `calc(${(p.col / p.cols) * 100}% + 1px)`,
											width: `calc(${100 / p.cols}% - 2px)`,
											borderLeftColor: color,
											backgroundColor: `${color}22`,
										}}
										title={p.o.summary}
									>
										<span className="block truncate font-medium">
											{p.o.recurring && <Repeat size={9} className="mr-0.5 inline" aria-label="Repeats" />}
											{p.o.summary || "Untitled"}
										</span>
										{p.height >= 40 && (
											<span className="block truncate text-text-tertiary">
												{timeLabel(start)} – {timeLabel(end)}
												{p.o.location ? ` · ${p.o.location}` : ""}
											</span>
										)}
									</button>
								);
							})}
						</div>
					))}
				</div>
			</div>
		</div>
	);
}

export default function CalendarPage() {
	const { mailboxId, mailboxes, setMailbox, loading } = usePageMailbox();
	// Week on the server and the first client render, so hydration matches;
	// a phone switches to Day once mounted.
	const [mode, setMode] = useState<CalendarMode>("week");
	// The dates depend on the browser's clock and zone, which the server does
	// not share: the views render once mounted, so hydration matches.
	const [mounted, setMounted] = useState(false);
	const [anchor, setAnchor] = useState(() => startOfDay(new Date()));
	useEffect(() => {
		if (window.innerWidth < 768) setMode("day");
		setAnchor(startOfDay(new Date()));
		setMounted(true);
	}, []);
	const [draft, setDraft] = useState<EventDraft | null>(null);
	const { days, from, to } = useMemo(() => viewRange(mode, anchor), [mode, anchor]);
	const { data: calendars = [] } = useCalendars(mailboxId ?? undefined);
	const { data: page, isError, error } = useOccurrences(mailboxId ?? undefined, from, to);
	const occurrences = page?.occurrences ?? [];

	const openOccurrence = (o: OccurrenceView) => {
		const { start, end } = localSpan(o);
		setDraft({ id: o.event_id, start, end, allDay: o.all_day });
	};
	const createAt = (start: Date, allDay: boolean) => {
		const s = allDay ? startOfDay(start) : start;
		setDraft({ id: null, start: s, end: allDay ? s : new Date(s.getTime() + 60 * 60 * 1000), allDay });
	};
	const newEvent = () => {
		const now = new Date();
		const s = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate(), Math.min(now.getHours() + 1, 23), 0);
		createAt(s, false);
	};

	return (
		<DashboardLayout fillViewport>
			<div className="flex min-h-0 w-full flex-1 flex-col bg-card">
				<ModuleBar label="Calendar" navLabel="Calendar" icon={CalendarDays} />
				<h1 className="sr-only">Calendar</h1>
				<div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 md:px-4">
					<button type="button" className={SECONDARY_BUTTON_CLASS} onClick={() => setAnchor(startOfDay(new Date()))}>
						Today
					</button>
					<div className="flex items-center">
						<button type="button" aria-label="Previous" className="inline-flex h-9 w-9 items-center justify-center rounded-[6px] hover:bg-bg-muted" onClick={() => setAnchor((a) => shiftAnchor(mode, a, -1))}>
							<ChevronLeft size={16} aria-hidden />
						</button>
						<button type="button" aria-label="Next" className="inline-flex h-9 w-9 items-center justify-center rounded-[6px] hover:bg-bg-muted" onClick={() => setAnchor((a) => shiftAnchor(mode, a, 1))}>
							<ChevronRight size={16} aria-hidden />
						</button>
					</div>
					<p className="min-w-0 flex-1 truncate text-[15px] font-semibold text-text-primary" aria-live="polite">
						{mounted ? titleFor(mode, anchor, days) : "\u00a0"}
					</p>
					<MailboxPicker mailboxId={mailboxId} mailboxes={mailboxes} onChange={setMailbox} />
					<div className="inline-flex rounded-[6px] p-0.5 ring-1 ring-border" role="group" aria-label="View">
						{(["day", "week", "month"] as const).map((m) => (
							<button
								key={m}
								type="button"
								aria-pressed={mode === m}
								onClick={() => setMode(m)}
								className={cn("h-8 rounded-[4px] px-2.5 text-xs font-medium capitalize", mode === m ? "bg-bg-muted text-text-primary" : "text-text-secondary hover:text-text-primary")}
							>
								{m}
							</button>
						))}
					</div>
					<button type="button" className={PRIMARY_BUTTON_CLASS} onClick={newEvent} disabled={!mailboxId}>
						<Plus size={14} aria-hidden /> New event
					</button>
				</div>
				{page?.truncated && (
					<p className="mx-3 mt-2 rounded-[8px] border border-border bg-bg-subtle px-3 py-2 text-xs text-text-secondary">
						This view has more events than it can show. Switch to the week or day view to see them all.
					</p>
				)}
				{isError && (
					<p className="mx-3 mt-2 rounded-[8px] border border-destructive/50 bg-destructive/10 px-3 py-2 text-xs text-destructive">
						{(error as Error)?.message || "Could not load the calendar."}
					</p>
				)}
				{!loading && !mailboxId ? (
					<p className="p-6 text-sm text-text-secondary">You have no mailbox to keep a calendar in yet.</p>
				) : !mounted ? (
					<div className="min-h-0 flex-1" aria-busy="true" />
				) : mode === "month" ? (
					<MonthView
						days={days}
						anchor={anchor}
						list={occurrences}
						calendars={calendars}
						onOpen={openOccurrence}
						onCreate={(d) => createAt(new Date(d.getFullYear(), d.getMonth(), d.getDate(), 9), false)}
					/>
				) : (
					<TimeGrid days={days} list={occurrences} calendars={calendars} onOpen={openOccurrence} onCreate={createAt} />
				)}
				{calendars.length > 1 && (
					<div className="flex flex-wrap gap-3 border-t border-border px-4 py-1.5 text-[11px] text-text-secondary">
						{calendars.map((c) => (
							<span key={c.id} className="inline-flex items-center gap-1">
								<span className="h-2 w-2 rounded-full" style={{ backgroundColor: c.color ?? FALLBACK_COLOR }} aria-hidden />
								{c.name}
							</span>
						))}
					</div>
				)}
			</div>
			{mailboxId && <EventDialog mailboxId={mailboxId} calendars={calendars} draft={draft} onClose={() => setDraft(null)} />}
		</DashboardLayout>
	);
}

