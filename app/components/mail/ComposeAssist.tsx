/**
 * "Write with AI" in the composer, after Zero's compose assistant
 * (Mail-0/Zero, MIT): a strip above the footer with one instruction box, Write
 * and Rewrite, and Zero's tone and length pills.
 *
 * The suggestion goes into the editor as one undo step, so Cmd+Z takes it
 * back. Only the writer's note is read and replaced: the signature and the
 * quoted message below it are left alone.
 */

import { useMutation } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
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
	MAX_INSTRUCTIONS_CHARS,
} from "shared/compose-assist";
import { htmlToEmailText, plainTextToHtml } from "shared/plain-text-html";
import api, { ApiError } from "~/services/api";
import { announce } from "~/lib/toast";
import { cn } from "~/lib/utils";

const TONE_LABELS: Record<ComposeTone, string> = { neutral: "Neutral", friendly: "Friendly", formal: "Formal" };
const LENGTH_LABELS: Record<ComposeLength, string> = { short: "Short", medium: "Medium", long: "Long" };

/**
 * The writer's note: everything above the signature block, or the whole body
 * when there is none. Returns the note as plain text and where it ends.
 */
export function noteOf(editor: TiptapEditor): { text: string; end: number } {
	let end = editor.state.doc.content.size;
	editor.state.doc.forEach((node, offset) => {
		if (node.type.name === "signatureBlock" && end === editor.state.doc.content.size) end = offset;
	});
	const html = editor.getHTML();
	const cut = html.search(/<div[^>]*class="[^"]*email-signature/);
	return { text: htmlToEmailText(cut === -1 ? html : html.slice(0, cut)).trim(), end };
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
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const errorId = useId();
	useEffect(() => inputRef.current?.focus(), []);

	const assist = useMutation({
		mutationFn: (body: ComposeAssistInput) => api.composeAssist(mailboxId, body),
		onSuccess: (res) => {
			if (res.action === "subject" && res.subject) {
				onSubject(res.subject);
				announce("Subject suggested");
				return;
			}
			if (!res.text || !editor || editor.isDestroyed) return;
			const { end } = noteOf(editor);
			// One transaction: replace the note above the signature, so a single
			// undo restores what was there.
			editor
				.chain()
				.focus()
				.insertContentAt({ from: 0, to: end }, plainTextToHtml(res.text))
				.run();
			announce(res.action === "write" ? "Draft written" : "Draft rewritten");
			setInstructions("");
		},
	});

	const note = () => (editor && !editor.isDestroyed ? noteOf(editor).text : "");
	const run = (action: ComposeAssistAction) => {
		const text = note();
		assist.mutate({
			action,
			tone,
			length,
			...(instructions.trim() ? { instructions: instructions.trim() } : {}),
			...(text ? { text } : {}),
			...(subject.trim() ? { subject: subject.trim() } : {}),
			...(inReplyTo ? { inReplyTo } : {}),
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
						if (e.key === "Enter" && !e.shiftKey) {
							e.preventDefault();
							if (canWrite) run("write");
						}
					}}
					rows={2}
					aria-label="What to write"
					aria-describedby={assist.isError ? errorId : undefined}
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
					{busy && assist.variables?.action === "write" ? <Loader2 size={13} className="animate-spin" aria-hidden /> : null}
					Write
				</button>
				<button
					type="button"
					onClick={() => run("rewrite")}
					disabled={!hasNote || busy}
					title={hasNote ? "Reword what you've written, in the tone and length below" : "Write something first"}
					className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-card px-3 text-[13px] font-medium text-text-primary transition-colors hover:bg-border disabled:opacity-40 touch:h-11"
				>
					{busy && assist.variables?.action === "rewrite" ? <Loader2 size={13} className="animate-spin" aria-hidden /> : null}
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
					{busy && assist.variables?.action === "subject" ? <Loader2 size={13} className="animate-spin" aria-hidden /> : null}
					Suggest subject
				</button>
			</div>

			{assist.isError && (
				<p id={errorId} role="alert" className="mt-2 text-xs text-destructive">
					{assistErrorMessage(assist.error)}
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
