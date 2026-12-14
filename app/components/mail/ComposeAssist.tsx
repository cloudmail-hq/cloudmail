/**
 * "Write with AI" in the composer, after Zero's compose assistant
 * (Mail-0/Zero, MIT): a strip above the footer with one instruction box, Write
 * and Rewrite, and Zero's tone and length pills.
 *
 * The suggestion goes into the editor as one undo step, so Cmd+Z takes it
 * back. Only the writer's note is read and replaced: the signature and the
 * quoted message below it are left alone. A suggestion that arrives after
 * the writer changed what it would replace is dropped, not applied over it.
 */

import { useMutation } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { getHTMLFromFragment } from "@tiptap/core";
import type { Editor as TiptapEditor } from "@tiptap/react";
import { Loader2, X } from "lucide-react";
import { WriteIcon } from "~/components/ai-icons";
import {
	COMPOSE_LENGTHS,
	COMPOSE_TONES,
	type ComposeAssistAction,
	type ComposeAssistInput,
	type ComposeLength,
	type ComposeTone,
	MAX_DRAFT_CHARS,
	MAX_INSTRUCTIONS_CHARS,
	MAX_SUBJECT_INPUT_CHARS,
} from "shared/compose-assist";
import { htmlToEmailText, plainTextToHtml } from "shared/plain-text-html";
import { insertAsOneStep } from "./editor-history";
import api, { ApiError } from "~/services/api";
import { announce } from "~/lib/toast";
import { cn } from "~/lib/utils";

const STALE = "You changed the message while AI was writing, so nothing was replaced. Try again.";
const TOO_LONG = "Your message is too long for AI to work on in one go. Shorten it first.";
const RICH_NOTE = "AI writes plain text, and your message has images, links, a table or code it would remove. Write the text first, then add them.";
const SIGNATURE_IN_QUOTE = "Your signature is inside a quote, so AI can't write here without removing it. Move it out first.";

const TONE_LABELS: Record<ComposeTone, string> = { neutral: "Neutral", friendly: "Friendly", formal: "Formal" };
const LENGTH_LABELS: Record<ComposeLength, string> = { short: "Short", medium: "Medium", long: "Long" };

/**
 * The writer's note: the top-level blocks before the signature block, or
 * before a reply's quote (and its "On … wrote:" line) left at the bottom by
 * a draft saved before quotes moved out of the editor. Returns the note as plain text and where it ends.
 *
 * `safe` is false when the note's range would take a signature or a quote
 * with it (a signature nested inside a blockquote, say): replacing it would
 * delete them, so the strip refuses to write over it. `rich` is true when
 * the note holds what plain text can't carry back (an image, a link, a
 * table, a code block), which a rewrite would silently drop.
 */
/** Content a plain-text suggestion cannot carry back into the note. */
// A code block counts too: plain text loses its indentation and line layout.
const RICH_NODES = new Set(["image", "table", "horizontalRule", "codeBlock"]);

/** The line a reply quote opens with, in the forms the composer and common clients write. */
const ATTRIBUTION = /(?:wrote|a écrit|schrieb|escribió|scrisse|schreef):$|^-{2,}\s*original message\s*-{2,}$/i;

export function noteOf(editor: TiptapEditor): { text: string; end: number; safe: boolean; rich: boolean } {
	const doc = editor.state.doc;
	let boundary = doc.childCount;
	for (let i = 0; i < doc.childCount; i++) {
		if (doc.child(i).type.name === "signatureBlock") {
			boundary = i;
			break;
		}
	}
	if (boundary === doc.childCount) {
		let last = doc.childCount - 1;
		while (last >= 0 && doc.child(last).type.name === "paragraph" && doc.child(last).content.size === 0) last--;
		if (last >= 0 && doc.child(last).type.name === "blockquote") {
			boundary = last;
			// The quote's "On <date>, <who> wrote:" line belongs to the quote.
			if (boundary > 0 && ATTRIBUTION.test(doc.child(boundary - 1).textContent.trim())) boundary--;
		}
	}
	let end = 0;
	let safe = true;
	let rich = false;
	for (let i = 0; i < boundary; i++) {
		const child = doc.child(i);
		end += child.nodeSize;
		if (RICH_NODES.has(child.type.name)) rich = true;
		child.descendants((node) => {
			if (node.type.name === "signatureBlock") safe = false;
			if (RICH_NODES.has(node.type.name) || node.marks.some((m) => m.type.name === "link")) rich = true;
			return safe;
		});
	}
	const html = getHTMLFromFragment(doc.slice(0, end).content, editor.schema);
	return { text: htmlToEmailText(html).trim(), end, safe, rich };
}

/** Error text for the strip, in the composer's words. */
export function assistErrorMessage(err: unknown): string {
	if (err instanceof ApiError) {
		const code = (err.body as { code?: string } | null)?.code;
		if (code === "ai_unavailable") return "Writing with AI isn't available on this deployment.";
		if (code === "assist_timeout") return "That took too long. Try again.";
		if (err.status === 403) return "You can't draft in this mailbox.";
		if (err.status === 400) return "Say what to write first.";
	}
	return "Writing with AI didn't work. Try again.";
}

export default function ComposeAssist({
	mailboxId,
	editor,
	subject,
	inReplyTo,
	onSubject,
	onClose,
}: {
	mailboxId: string;
	editor: TiptapEditor | null;
	subject: string;
	/** The message being answered, for context. */
	inReplyTo?: string;
	onSubject: (subject: string) => void;
	onClose: () => void;
}) {
	const [instructions, setInstructions] = useState("");
	const [tone, setTone] = useState<ComposeTone>("neutral");
	const [length, setLength] = useState<ComposeLength>("medium");
	/** A note shown in place of an error: why a suggestion wasn't applied. */
	const [notice, setNotice] = useState<string | null>(null);
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const errorId = useId();
	useEffect(() => inputRef.current?.focus(), []);
	// A result that lands after the strip closed is dropped: nothing on screen
	// would say where the change came from.
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);

	// What the request was made from. A body result is only applied when the
	// editor and the note are still as they were, and a subject result only
	// when the subject is; otherwise the writer's newer text wins.
	type Snapshot = { editor: TiptapEditor | null; note: string; subject: string };
	const assist = useMutation({
		mutationFn: async ({ body }: { body: ComposeAssistInput; snapshot: Snapshot }) => api.composeAssist(mailboxId, body),
		onSuccess: (res, { snapshot }) => {
			if (!mounted.current) return;
			if (res.action === "subject" && res.subject) {
				if (subjectRef.current !== snapshot.subject) return setNotice(STALE);
				onSubject(res.subject);
				announce("Subject suggested");
				return;
			}
			if (!res.text || !editor || editor.isDestroyed) return;
			const now = noteOf(editor);
			if (editor !== snapshot.editor || now.text !== snapshot.note || !now.safe || now.rich) return setNotice(STALE);
			// Its own undo step: one Cmd+Z restores the note, and typing just
			// before or after doesn't ride along.
			insertAsOneStep(editor, { from: 0, to: now.end }, plainTextToHtml(res.text));
			announce(res.action === "write" ? "Draft written" : "Draft rewritten");
			setInstructions("");
		},
	});
	const subjectRef = useRef(subject);
	subjectRef.current = subject;

	const current = () => (editor && !editor.isDestroyed ? noteOf(editor) : { text: "", end: 0, safe: true, rich: false });
	const note = () => current().text;
	const run = (action: ComposeAssistAction) => {
		const { text, safe, rich } = current();
		if (action !== "subject" && !safe) {
			setNotice(SIGNATURE_IN_QUOTE);
			return;
		}
		// The suggestion replaces the whole note, so the model must see all of
		// it, and the note must be something plain text can stand in for.
		if (action !== "subject" && rich) {
			setNotice(RICH_NOTE);
			return;
		}
		if (text.length > MAX_DRAFT_CHARS) {
			setNotice(TOO_LONG);
			return;
		}
		setNotice(null);
		assist.mutate({
			body: {
				action,
				tone,
				length,
				...(instructions.trim() ? { instructions: instructions.trim() } : {}),
				...(text ? { text } : {}),
				...(subject.trim() ? { subject: subject.trim().slice(0, MAX_SUBJECT_INPUT_CHARS) } : {}),
				...(inReplyTo ? { inReplyTo } : {}),
			},
			snapshot: { editor, note: text, subject },
		});
	};

	const hasNote = note().length > 0;
	const busy = assist.isPending;
	const canWrite = instructions.trim().length > 0 && !busy;

	return (
		<section
			aria-label="Write with AI"
			className="mx-3 mb-2 rounded-xl bg-bg-muted p-2.5"
			onKeyDown={(e) => {
				if (e.key === "Escape") {
					e.stopPropagation();
					onClose();
				}
			}}
		>
			<div className="flex items-start gap-2">
				<WriteIcon size={15} className="mt-2 shrink-0 text-ai" aria-hidden />
				<textarea
					ref={inputRef}
					value={instructions}
					onChange={(e) => setInstructions(e.target.value.slice(0, MAX_INSTRUCTIONS_CHARS))}
					onKeyDown={(e) => {
						// Cmd/Ctrl+Enter is the composer's Send; leave it to bubble.
						// An IME's Enter commits the composition; it isn't a Write.
						if (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.nativeEvent.isComposing) {
							e.preventDefault();
							if (canWrite) run("write");
						}
					}}
					rows={2}
					aria-label="What to write"
					aria-describedby={notice || assist.isError ? errorId : undefined}
					placeholder={hasNote ? "How should it change? Or say what to write instead…" : "Say what to write, e.g. accept Thursday at 3, ask for the agenda"}
					disabled={busy}
					className="field-sizing-content min-h-[44px] max-h-32 w-full resize-none bg-transparent py-1.5 text-sm text-text-primary outline-none placeholder:text-text-tertiary"
				/>
				<button
					type="button"
					onClick={onClose}
					aria-label="Close Write with AI"
					title="Close (Esc)"
					className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-tertiary hover:bg-border hover:text-text-primary touch:h-11 touch:w-11"
				>
					<X size={14} />
				</button>
			</div>

			<div className="mt-2 flex flex-wrap items-center gap-1.5">
				<button
					type="button"
					onClick={() => run("write")}
					disabled={!canWrite}
					className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-text-primary px-3 text-[13px] font-medium text-bg transition-opacity disabled:opacity-40 touch:h-11"
				>
					{busy && assist.variables?.body.action === "write" ? <Loader2 size={13} className="animate-spin" aria-hidden /> : null}
					Write
				</button>
				<button
					type="button"
					onClick={() => run("rewrite")}
					disabled={!hasNote || busy}
					title={hasNote ? "Reword what you've written, in the tone and length below" : "Write something first"}
					className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-card px-3 text-[13px] font-medium text-text-primary transition-colors hover:bg-border disabled:opacity-40 touch:h-11"
				>
					{busy && assist.variables?.body.action === "rewrite" ? <Loader2 size={13} className="animate-spin" aria-hidden /> : null}
					Rewrite
				</button>

				<Pills label="Tone" options={COMPOSE_TONES} labels={TONE_LABELS} value={tone} onChange={setTone} disabled={busy} />
				<Pills label="Length" options={COMPOSE_LENGTHS} labels={LENGTH_LABELS} value={length} onChange={setLength} disabled={busy} />

				<button
					type="button"
					onClick={() => run("subject")}
					disabled={!hasNote || busy}
					title={hasNote ? "Suggest a subject line from the message" : "Write something first"}
					className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[13px] font-medium text-text-secondary transition-colors hover:bg-border hover:text-text-primary disabled:opacity-40 touch:h-11"
				>
					{busy && assist.variables?.body.action === "subject" ? <Loader2 size={13} className="animate-spin" aria-hidden /> : null}
					Suggest subject
				</button>
			</div>

			{(notice || assist.isError) && (
				<p id={errorId} role="alert" className="mt-2 text-xs text-destructive">
					{notice ?? assistErrorMessage(assist.error)}
				</p>
			)}
			<p className="mt-1.5 text-[11px] text-text-tertiary">AI can get things wrong. Read it before you send.</p>
		</section>
	);
}

/** Zero's pill group: one choice, shown as a segmented row. */
function Pills<T extends string>({
	label,
	options,
	labels,
	value,
	onChange,
	disabled,
}: {
	label: string;
	options: readonly T[];
	labels: Record<T, string>;
	value: T;
	onChange: (next: T) => void;
	disabled?: boolean;
}) {
	return (
		<div role="radiogroup" aria-label={label} className="inline-flex items-center rounded-lg bg-card p-0.5">
			{options.map((option) => (
				<button
					key={option}
					type="button"
					role="radio"
					aria-checked={value === option}
					disabled={disabled}
					onClick={() => onChange(option)}
					className={cn(
						"inline-flex h-7 items-center rounded-md px-2 text-xs font-medium transition-colors disabled:opacity-40 touch:h-10",
						value === option ? "bg-bg-muted text-text-primary" : "text-text-tertiary hover:text-text-primary",
					)}
				>
					{labels[option]}
				</button>
			))}
		</div>
	);
}
