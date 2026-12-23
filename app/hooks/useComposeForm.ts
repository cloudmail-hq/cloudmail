// Copyright (c) 2026 Cloudflare, Inc. Licensed under the Apache License 2.0 (LICENSES/Apache-2.0.txt).
// This file has been modified. This file as a whole is licensed under the Fair Core License (LICENSE).

import { trackFieldFor } from "shared/compose-tracking";
import {
	type FormEvent,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { showToast, type ToastAction } from "~/lib/toast";
import {
	addComposer,
	draftSaving,
	draftSent,
	draftVersion,
	draftWritten,
	endSending as endSendingDrafts,
	isOpenElsewhere,
	isSendingDraft,
	inTurn,
	startSending,
} from "~/lib/draft-rows";
import { SAVE_SETTLE_MS, saveSettled, shouldFlushDraftOnClose } from "~/lib/compose-flush";
import { SendAttempts } from "~/lib/send-attempt";
import { repeatedSendNotice } from "~/lib/send-now-outcome";
import {
	buildQuotedReplyBlock,
	formatComposeDate,
	getSignatureBlock,
	htmlToPlainText,
	isEmailAddress,
	splitEmailList,
	toEmailListValue,
} from "~/lib/utils";
import {
	buildForwardQuote,
	joinComposeQuote,
	splitComposeQuote,
	type QuoteKind,
} from "shared/compose-quote";
// Sending goes through the scheduled-send path (see handleSend) so every send
// gets an undo window, which is why the direct send/reply/forward mutations are
// no longer used here.
import { useDeleteEmail, useSaveDraft } from "~/queries/emails";
import api, { ApiError } from "~/services/api";
import { useScheduleEmail } from "~/queries/scheduled-sends";
import { useSendWithUndo } from "~/hooks/useSendWithUndo";
import { useDefaultSignature } from "~/queries/signatures";
import { useMailbox } from "~/queries/mailboxes";
import { useMailboxAliases } from "~/queries/domains";
import { buildFromOptions, pickDefaultFrom, withFromEmail } from "shared/domains-ui";
import { useProducts } from "~/queries/products";
import { fromNameFor, signatureForFrom, signatureKey, swapProductSignature } from "shared/products";
import { useUIStore } from "~/hooks/useUIStore";
import {
	attachmentsSignature,
	loadQuoteInlineParts,
	withoutInlineDuplicates,
	prepareAttachmentsForApi,
	stageStoredAttachments,
} from "~/lib/attachment-transfer";
import { replyRecipients } from "shared/headers";
import type { AttachmentFile } from "~/components/mail/AttachmentPicker";
import type { Email } from "~/types";
import { bodyAsHtml } from "shared/plain-text-html";
import { trimTrailingEmptyParagraphs } from "~/lib/editor-html";
import {
	choiceForDefault,
	followupRequestFor,
	type FollowupChoice,
} from "~/components/mail/FollowupMenu";

type StagedFiles = ReturnType<typeof stageStoredAttachments>;

/** The draft of one message in the composer. */
interface ComposeDraft {
	/**
	 * The row it is stored in, once there is one. Saving can put it in a new row
	 * (the old one was deleted meanwhile), so autosave has to follow it, or every
	 * save would leave the previous copy behind.
	 */
	id: string | undefined;
	/** The draft it was in before, when that one was being sent and later words needed one of their own. */
	earlier: string | undefined;
	/** Every row a save of it wrote. */
	written: Set<string>;
	/** The number of the stored copy it has loaded or written last; see `draftVersion`. */
	version: number;
	/** The dates of the stored copies this record has loaded or written, newest last. */
	dates: string[];
	/** Saves asked for and not answered yet. */
	saving: number;
	/**
	 * What to save if sending it fails: the composer moved on, or closed, while
	 * it was being sent. Saved at once it would only be a copy of a sent message.
	 */
	rescue: (() => Promise<unknown>) | null;
	/** Where it belongs. Kept here because the composer may have moved on when it is saved. */
	mailboxId: string | undefined;
	inReplyTo: string | undefined;
	threadId: string | undefined;
	/** Send, Schedule or Discard was pressed: only the first of them counts. */
	submitting: boolean;
	/** The request to send it has left, so it may go out whatever comes back. */
	requested: boolean;
	/** An earlier try to send it got no answer, so it may have gone out. */
	unanswered: boolean;
	/** The pictures of its quote as that try sent them: with others it would be another message. */
	inlineParts: { html: string; parts: Awaited<ReturnType<typeof loadQuoteInlineParts>> } | null;
	/** It was sent or discarded: saves still waiting their turn have nothing left to keep. */
	gone: boolean;
	/** Its saves, one after another. Never rejects. */
	saves: Promise<unknown>;
	/** The last persisted fields, so an idle composer stays quiet. */
	snapshot: string | null;
	/**
	 * The attachment set as last written. Autosave only ships attachments when
	 * this changes: re-encoding and re-uploading unchanged files on every idle
	 * save would move the same bytes repeatedly while the user typed.
	 */
	attachments: string;
	/** How to fetch the files it was opened with, and the fetch under way or done. */
	stored: { fetch: () => StagedFiles; under: StagedFiles | null } | null;
	/** Its row has no files yet although the message does: it was made for words that had to move. */
	needsFiles: boolean;
	/**
	 * Set once the content has left as a real message, or was discarded. The
	 * fields still differ from the last saved snapshot at that point, so without
	 * this latch autosave would fire on its way out and re-create the draft we
	 * just deleted.
	 */
	dispatched: boolean;
}

const newComposeDraft = (
	{ draftEmail, originalEmail }: ReturnType<typeof useUIStore.getState>["composeOptions"],
	mailboxId: string | undefined,
): ComposeDraft => ({
	id: draftEmail?.id,
	earlier: undefined,
	version: draftEmail ? draftVersion(draftEmail.id) : 0,
	dates: draftEmail?.date ? [draftEmail.date] : [],
	saving: 0,
	rescue: null,
	mailboxId,
	inReplyTo: originalEmail?.id || draftEmail?.in_reply_to || undefined,
	threadId: originalEmail?.thread_id || draftEmail?.thread_id || undefined,
	submitting: false,
	requested: false,
	unanswered: false,
	inlineParts: null,
	gone: false,
	written: new Set(),
	saves: Promise.resolve(),
	snapshot: null,
	attachments: "",
	stored: null,
	needsFiles: false,
	dispatched: false,
});

/**
 * Right before a save writes: the stored draft may have been opened again
 * meanwhile, stored with other words, or be on its way out from the message
 * view, and is removed with it then. The words of `own` become a draft of their
 * own in those cases, so neither text replaces the other.
 */
function keepNewerWords(own: ComposeDraft): void {
	const { id } = own;
	if (!id || (!isOpenElsewhere(id, own) && draftVersion(id) <= own.version && !isSendingDraft(id, own))) return;
	if (isSendingDraft(id, own)) own.earlier = id;
	own.id = undefined;
	own.needsFiles = true;
}

/** How long a save waits for files that are still being fetched. */
const FILES_WAIT_MS = 20_000;

/** The files `own` was opened with, all of them. Rejects when that takes too long or some can't be had; asked again, it fetches them again. */
async function storedFiles(own: ComposeDraft): Promise<AttachmentFile[]> {
	const { stored } = own;
	if (!stored) return [];
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), FILES_WAIT_MS)));
	stored.under ??= stored.fetch();
	const done = await Promise.race([stored.under.catch(() => null), late]);
	clearTimeout(timer);
	if (done && done.failed.length === 0) return done.files;
	stored.under = null;
	throw new Error("The files of this draft could not be loaded.");
}

/**
 * Idle gap before an edited composer is written back as a draft.
 *
 * Long enough that ordinary typing doesn't generate a request per word, short
 * enough that an accidental close loses at most a sentence.
 */
const AUTOSAVE_IDLE_MS = 2500;

function appendUniqueAddress(
	addresses: string[],
	seen: Set<string>,
	address: string,
	exclude?: string,
) {
	const trimmed = address.trim();
	if (!trimmed) return;

	const normalized = trimmed.toLowerCase();
	if (normalized === exclude || seen.has(normalized)) return;

	seen.add(normalized);
	addresses.push(trimmed);
}

interface ComposeFormFields {
	to: string;
	cc: string;
	bcc: string;
	showCc: boolean;
	showBcc: boolean;
	subject: string;
	/** What the writer edits: their note, signature included. */
	body: string;
	/**
	 * The original under a forward or reply, as HTML, or null. Kept out of the
	 * editor: TipTap rebuilds whatever it loads from its own schema, which has
	 * no styled tables, buttons or layout, so loading the original there was
	 * what flattened it.
	 */
	quote: ComposeQuote | null;
}

/** The original message carried under a forward or reply. */
export interface ComposeQuote {
	kind: QuoteKind;
	html: string;
}

const EMPTY_FIELDS: ComposeFormFields = {
	to: "",
	cc: "",
	bcc: "",
	showCc: false,
	showBcc: false,
	subject: "",
	body: "",
	quote: null,
};

/** Recipient strings to use in place of the current state, if any. */
export interface RecipientOverrides {
	to?: string;
	cc?: string;
	bcc?: string;
}

/** Per-field validation messages, rendered against the offending row. */
export interface RecipientFieldErrors {
	to?: string;
	cc?: string;
	bcc?: string;
}

/**
 * First unusable address in a list, if any.
 *
 * The send route validates cc and bcc with Zod's `.email()`, but nothing checked
 * them here — a typo in Cc surfaced as a generic failure toast after Send, with
 * no clue which address was at fault.
 */
function firstInvalidAddress(list: string): string | undefined {
	return splitEmailList(list).find((address) => !isEmailAddress(address));
}

function getPrefixedSubject(subject: string, prefix: "Re" | "Fwd") {
	const expectedPrefix = `${prefix}: `;
	return subject.startsWith(expectedPrefix)
		? subject
		: `${expectedPrefix}${subject}`;
}

/**
 * The forwarded original: a Gmail-style header and the original's own HTML.
 *
 * This used to flatten the original to escaped plain text, so a designed
 * message (Microsoft's partner notice is the reported one) arrived at the
 * recipient as a column of bare lines with its button, layout and images gone.
 * The whole original travels, quote chain included, as every major client does.
 */
function buildForwardQuoteFor(
	original: NonNullable<ReturnType<typeof useUIStore.getState>["composeOptions"]["originalEmail"]>,
): ComposeQuote {
	return {
		kind: "forward",
		html: buildForwardQuote({
			from: original.sender,
			fromName: original.sender_name,
			date: formatComposeDate(original.date),
			subject: original.subject,
			to: original.recipient,
			cc: original.cc ?? null,
			body: original.body,
		}),
	};
}

/** The reply quote, or null when the original has nothing to quote. */
function buildReplyQuoteFor(
	original: NonNullable<ReturnType<typeof useUIStore.getState>["composeOptions"]["originalEmail"]>,
): ComposeQuote | null {
	const html = buildQuotedReplyBlock(original.date, original.sender, original.body || "");
	return html ? { kind: "reply", html } : null;
}

/** The note above a quote: a line to type on, then the signature. */
function noteWithSignature(sigBlock: string): string {
	return `<p><br></p>${sigBlock}`;
}

/** The body as saved and sent: the note, then the quote. */
export function composeFullBody(body: string, quote: ComposeQuote | null): string {
	return joinComposeQuote(trimTrailingEmptyParagraphs(body), quote?.html);
}

function buildReplyAllFields(
	original: NonNullable<ReturnType<typeof useUIStore.getState>["composeOptions"]["originalEmail"]>,
	selfAddress?: string,
) {
	const toRecipients: string[] = [];
	const toSeen = new Set<string>();

	/**
	 * The author's suggested reply address leads, then the original recipients.
	 *
	 * `replyRecipients` returns every address in `Reply-To`, because a sender who
	 * names two means both. Where there is no `Reply-To` it yields `From`, which is
	 * what this always used.
	 *
	 * Note what reply-all deliberately does *not* do: drop the other recipients
	 * when `Reply-To` is set. RFC 5322 lets the author redirect replies, not
	 * un-address the people they wrote to, and a reply-all that quietly narrowed to
	 * one address would be the more dangerous surprise of the two.
	 */
	for (const address of replyRecipients(original)) {
		appendUniqueAddress(toRecipients, toSeen, address, selfAddress);
	}

	for (const recipient of splitEmailList(original.recipient)) {
		appendUniqueAddress(toRecipients, toSeen, recipient, selfAddress);
	}

	const ccRecipients: string[] = [];
	const ccSeen = new Set<string>();
	for (const recipient of splitEmailList(original.cc)) {
		const normalized = recipient.toLowerCase();
		if (
			normalized === selfAddress ||
			toSeen.has(normalized) ||
			ccSeen.has(normalized)
		) {
			continue;
		}
		ccSeen.add(normalized);
		ccRecipients.push(recipient);
	}

	return {
		to: toRecipients.join(", "),
		cc: ccRecipients.join(", "),
		showCc: ccRecipients.length > 0,
	};
}

function buildInitialComposeFields(
	composeOptions: ReturnType<typeof useUIStore.getState>["composeOptions"],
	mailboxEmail: string | undefined,
	sigBlock: string,
): ComposeFormFields {
	const { draftEmail: draft, originalEmail: original, mode } = composeOptions;

	if (draft) {
		// A draft of a forward or reply keeps its quote block out of the editor,
		// as it was when written. Drafts saved before the block existed have no
		// marker and open whole, as they always did.
		const { note, quote } = splitComposeQuote(bodyAsHtml(draft.body));
		return {
			to: draft.recipient || "",
			cc: draft.cc || "",
			bcc: draft.bcc || "",
			showCc: Boolean(draft.cc),
			showBcc: Boolean(draft.bcc),
			subject: draft.subject || "",
			// Older drafts may be plain text; TipTap would flatten it into one paragraph.
			body: quote && !note.trim() ? "<p><br></p>" : note,
			quote,
		};
	}

	if (!original) {
		const prefill = composeOptions.prefill;
		return {
			...EMPTY_FIELDS,
			to: prefill?.to ?? "",
			cc: prefill?.cc ?? "",
			bcc: prefill?.bcc ?? "",
			showCc: !!prefill?.cc,
			showBcc: !!prefill?.bcc,
			subject: prefill?.subject ?? "",
			body: prefill?.body ?? (sigBlock ? `<p><br></p>${sigBlock}` : ""),
		};
	}

	if (mode === "reply") {
		return {
			...EMPTY_FIELDS,
			// `Reply-To` where the sender set one, `From` otherwise — RFC 5322 §3.6.2.
			// This used to be `original.sender` unconditionally, which sent every
			// reply to a mailing list or ticketing system's robot `From` address
			// instead of the address it asked to be answered on.
			to: replyRecipients(original).join(", ") || original.sender,
			subject: getPrefixedSubject(original.subject, "Re"),
			body: noteWithSignature(sigBlock),
			quote: buildReplyQuoteFor(original),
		};
	}

	if (mode === "reply-all") {
		const recipients = buildReplyAllFields(original, mailboxEmail?.toLowerCase());
		return {
			...EMPTY_FIELDS,
			...recipients,
			subject: getPrefixedSubject(original.subject, "Re"),
			body: noteWithSignature(sigBlock),
			quote: buildReplyQuoteFor(original),
		};
	}

	if (mode === "forward") {
		return {
			...EMPTY_FIELDS,
			subject: getPrefixedSubject(original.subject, "Fwd"),
			body: noteWithSignature(sigBlock),
			quote: buildForwardQuoteFor(original),
		};
	}

	return {
		...EMPTY_FIELDS,
		body: sigBlock ? `<p><br></p>${sigBlock}` : "",
	};
}

export function useComposeForm(mailboxId?: string, _folder?: string) {
	const { composeOptions, closePanel, closeCompose } = useUIStore();
	const { data: currentMailbox } = useMailbox(mailboxId);
	const saveDraftMutation = useSaveDraft();
	const deleteEmailMutation = useDeleteEmail();
	const scheduleEmailMutation = useScheduleEmail();
	const scheduleAttempts = useRef(new SendAttempts<Record<string, unknown> & { send_at: string; supersedes_draft_id?: string }>()).current;
	const sendWithUndo = useSendWithUndo();

	const { data: aliases = [] } = useMailboxAliases(mailboxId);

	/**
	 * The From address: the mailbox's own, or one of its aliases.
	 *
	 * `fromChoice` is the user's explicit pick and is cleared whenever the
	 * composer is pointed at a new message. Until then the default is derived,
	 * not stored, so it settles correctly even when the aliases arrive after the
	 * composer opened: a reply to mail sent to an alias answers from that alias.
	 */
	const [fromChoice, setFromChoice] = useState<string | null>(null);
	const fromOptions = useMemo(
		() => (currentMailbox ? buildFromOptions(currentMailbox.email, aliases) : []),
		[currentMailbox, aliases],
	);
	const fromEmail = useMemo(() => {
		if (!currentMailbox) return "";
		if (fromChoice && fromOptions.includes(fromChoice)) return fromChoice;
		// A reopened draft, a reply too: keep the address it was written from,
		// when that is still one of ours.
		const source = composeOptions.draftEmail
			? { recipient: composeOptions.draftEmail.sender }
			: composeOptions.mode === "new"
				? null
				: composeOptions.originalEmail;
		return pickDefaultFrom(currentMailbox.email, aliases, source);
	}, [currentMailbox, fromChoice, fromOptions, aliases, composeOptions]);

	const [to, setTo] = useState("");
	const [cc, setCc] = useState("");
	const [bcc, setBcc] = useState("");
	const [showCc, setShowCc] = useState(false);
	const [showBcc, setShowBcc] = useState(false);
	const [subject, setSubject] = useState("");
	const [body, setBody] = useState("");
	/** The original under a forward or reply; see `ComposeFormFields.quote`. */
	const [quote, setQuote] = useState<ComposeQuote | null>(null);
	const [attachments, setAttachments] = useState<AttachmentFile[]>([]);
	const [error, setError] = useState<string | null>(null);
	const [fieldErrors, setFieldErrors] = useState<RecipientFieldErrors>({});
	/**
	 * "Remind me if no reply". Starts from the mailbox default; `null` until the
	 * user touches it, so a settings change made while the composer is open is
	 * still picked up.
	 */
	const [followupPick, setFollowup] = useState<FollowupChoice | null>(null);
	const followup =
		followupPick ?? choiceForDefault(currentMailbox?.settings?.followups?.default);
	/** "Don't track this message": send this one without open/click tracking. */
	const [dontTrack, setDontTrack] = useState(false);
	const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null);
	/** True while a draft's or forward's stored attachments are being fetched. */
	const [isLoadingAttachments, setIsLoadingAttachments] = useState(false);
	const lastInitializedOptionsRef = useRef<typeof composeOptions | null>(null);
	const isDraftEdit = !!composeOptions.draftEmail;

	/**
	 * The draft of the message on screen; see `ComposeDraft`.
	 *
	 * State, set together with the fields, so the two always belong together:
	 * the composer can move on to another message without closing (Compose, or
	 * the assistant's Edit draft), and gets a new record then. Anything that
	 * waits keeps the record it started with, so a save or a send still under
	 * way can't touch the next message's draft.
	 */
	const [draft, setDraft] = useState<ComposeDraft>(() => newComposeDraft(composeOptions, mailboxId));
	/** The record on screen now, for work that started earlier. */
	const currentDraftRef = useRef(draft);
	/** The message being sent. Another one on screen meanwhile is not held up by it. */
	const [sendingDraft, setSendingDraft] = useState<ComposeDraft | null>(null);
	const isSending = sendingDraft === draft;
	/** The message Save was pressed for, likewise. */
	const [savingDraft, setSavingDraft] = useState<ComposeDraft | null>(null);
	const isSavingDraft = savingDraft === draft;
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);
	/** Whether `own` is still what the person has open. */
	const onScreen = (own: ComposeDraft) => mountedRef.current && currentDraftRef.current === own;
	/** Start sending what is on screen, unless it is being sent already. Returns null then. */
	const beginSending = (): ComposeDraft | null => {
		if (draft.submitting) return null;
		if ((draft.earlier && isSendingDraft(draft.earlier, draft)) || (draft.id && !startSending(draft.id, draft))) {
			setError("This message is already being sent.");
			return null;
		}
		draft.submitting = true;
		draft.requested = false;
		setSendingDraft(draft);
		return draft;
	};
	const endSending = (own: ComposeDraft) => {
		own.submitting = false;
		endSendingDrafts(own);
		setSendingDraft((current) => (current === own ? null : current));
	};
	/** It was sent: close its window, and any other that has the same draft open. */
	const closeSent = (own: ComposeDraft, row: string | undefined, onClose: () => void) => {
		if (onScreen(own)) onClose();
		if (row) draftSent(row, own);
	};
	useEffect(
		() =>
			addComposer({
				draft: () => currentDraftRef.current,
				// What was typed here and not saved yet is saved on closing.
				sentElsewhere: () => useUIStore.getState().closeCompose(),
				earlierSent: () => setError("An earlier version of this message was sent. What you wrote since is still here."),
			}),
		[],
	);
	/**
	 * The page changed under an open composer: that closes it. What was typed is
	 * saved as a draft. Left open it would come back later as it was first
	 * opened, without those words, or show a message that has gone out since.
	 *
	 * Decided a moment later, because React's development mode takes every
	 * component off the page once and puts it straight back.
	 */
	useEffect(
		() => () => {
			const opened = lastInitializedOptionsRef.current;
			queueMicrotask(() => {
				if (!mountedRef.current && opened) useUIStore.getState().dropCompose(opened);
			});
		},
		[],
	);
	/** Save what the outgoing message still holds; set below, on every render. */
	const flushDraftRef = useRef<() => void>(() => {});

	const formTitle = useMemo(() => {
		if (isDraftEdit) return "Edit Draft";
		switch (composeOptions.mode) { case "reply": return "Reply"; case "reply-all": return "Reply All"; case "forward": return "Forward"; default: return "New Message"; }
	}, [composeOptions.mode, isDraftEdit]);

	/**
	 * The signature to prefill with.
	 *
	 * A stored signature marked default wins over the single signature in the
	 * mailbox settings blob, which it supersedes. The blob remains the fallback
	 * so mailboxes configured before stored signatures existed keep theirs
	 * without having to re-enter it.
	 */
	const { data: defaultSignature } = useDefaultSignature(mailboxId);
	const { data: products = [] } = useProducts();
	/** The mailbox's own default signature, inner HTML, or "" when none. */
	const mailboxSignatureHtml = useMemo(() => {
		if (defaultSignature?.body_html?.trim()) return defaultSignature.body_html;
		const legacy = getSignatureBlock(currentMailbox?.settings);
		// The legacy helper returns a whole block; keep only what is inside it.
		return legacy ? legacy.replace(/^<div[^>]*>/, "").replace(/<\/div>$/, "") : "";
	}, [defaultSignature, currentMailbox]);
	/**
	 * What signs a message from `from`: the From product's signature when it has
	 * one, else the mailbox default. Tagged, so a later From change can find and
	 * replace it (see `swapProductSignature`). A signature picked by hand from
	 * the menu is not tagged and is never touched.
	 */
	const signatureFor = useCallback(
		(from: string) => signatureForFrom(products, from, mailboxSignatureHtml),
		[products, mailboxSignatureHtml],
	);
	const sigBlock = useMemo(() => {
		const next = signatureFor(fromEmail);
		return next ? swapProductSignature("", next) : "";
	}, [signatureFor, fromEmail]);
	/** The From address and signature last written into the body. */
	const appliedSignatureRef = useRef<{ from: string; key: string } | null>(null);

	useEffect(() => {
		if (lastInitializedOptionsRef.current === composeOptions) return;
		const movingOn = lastInitializedOptionsRef.current !== null;
		lastInitializedOptionsRef.current = composeOptions;

		// The draft that is open already, opened again. What is on screen is as new
		// as the stored copy or newer, so it stays, unless the stored copy was
		// changed somewhere else (another tab, the API) and nothing here would be lost.
		const reopened = composeOptions.draftEmail;
		if (movingOn && draft.id && draft.id === reopened?.id && !draft.gone) {
			const changedElsewhere = !draft.saving && !!reopened.date && !draft.dates.includes(reopened.date);
			const edited =
				JSON.stringify([to, cc, bcc, subject, body, quote?.html ?? ""]) !== draft.snapshot ||
				attachmentsSignature(attachments) !== draft.attachments;
			if (!changedElsewhere) return;
			if (edited) {
				showToast({ kind: "info", message: "This draft was changed somewhere else too. You see the version from this window." });
				return;
			}
		}
		// The fields are still the outgoing message's here. Autosave waits for a
		// pause in the typing, so without this the last words of it were lost.
		if (movingOn) flushDraftRef.current();

		const initialFields = buildInitialComposeFields(
			composeOptions,
			currentMailbox?.email,
			sigBlock,
		);
		setError(null);
		setFieldErrors({});
		setFromChoice(null);
		setTo(initialFields.to);
		setCc(initialFields.cc);
		setBcc(initialFields.bcc);
		setShowCc(initialFields.showCc);
		setShowBcc(initialFields.showBcc);
		setSubject(initialFields.subject);
		setBody(initialFields.body);
		setQuote(initialFields.quote);
		appliedSignatureRef.current = { from: fromEmail, key: signatureKey(signatureFor(fromEmail)) };

		// Start empty, then pull in whatever the source message already had. A
		// reopened draft and a forward both carry attachments stored in R2 under
		// their own message id; neither used to reach the composer, so a draft came
		// back without its files and a forward went out without the originals.
		setAttachments([]);

		// A fresh compose target owns a different draft row, and its opening
		// content counts as already-persisted so autosave doesn't immediately
		// write back the quoted reply nobody has edited yet.
		const own = newComposeDraft(composeOptions, mailboxId);
		currentDraftRef.current = own;
		setDraft(own);
		own.snapshot = JSON.stringify([
			initialFields.to,
			initialFields.cc,
			initialFields.bcc,
			initialFields.subject,
			initialFields.body,
			initialFields.quote?.html ?? "",
		]);
		setLastSavedAt(null);
		// The message before may still have been loading its files.
		setIsLoadingAttachments(false);

		const source = composeOptions.draftEmail ?? composeOptions.originalEmail;
		const wantsAttachments =
			!!source?.attachments?.length &&
			(!!composeOptions.draftEmail || composeOptions.mode === "forward");
		if (!wantsAttachments || !mailboxId) return;

		// Guards against a slow fetch landing in a composer the user has since
		// pointed at a different message.
		setIsLoadingAttachments(true);
		const fetchFiles = () => stageStoredAttachments(mailboxId, source.id, source.attachments);
		const staged = fetchFiles();
		own.stored = { fetch: fetchFiles, under: staged };
		void staged
			.then(({ files, failed }) => {
				if (currentDraftRef.current !== own) {
					// Superseded: release the object URLs we just created.
					files.forEach((f) => f.preview && URL.revokeObjectURL(f.preview));
					return;
				}
				setAttachments(files);
				// Count them as already stored so autosave doesn't immediately
				// re-upload the bytes it just downloaded.
				own.attachments = attachmentsSignature(files);
				if (failed.length > 0) {
					setError(
						`Could not attach ${failed.join(", ")}. Send without ${
							failed.length > 1 ? "them" : "it"
						}, or attach again.`,
					);
				}
			})
			.finally(() => {
				if (currentDraftRef.current === own) {
					setIsLoadingAttachments(false);
				}
			});
	}, [composeOptions, currentMailbox?.email, sigBlock, mailboxId, fromEmail, signatureFor]);

	/**
	 * Swap the signature when the From address moves to another product, or
	 * when the product list arrives after the composer opened.
	 *
	 * Replaces the tagged block in place rather than appending, so switching
	 * From back and forth never stacks signatures. A reopened draft keeps the
	 * signature it was saved with until its From actually changes.
	 */
	useEffect(() => {
		if (lastInitializedOptionsRef.current !== composeOptions || !fromEmail) return;
		const applied = appliedSignatureRef.current;
		const next = signatureFor(fromEmail);
		const key = signatureKey(next);
		if (applied && applied.key === key) {
			applied.from = fromEmail;
			return;
		}
		if (applied && isDraftEdit && applied.from === fromEmail) return;
		appliedSignatureRef.current = { from: fromEmail, key };
		setBody((current) => swapProductSignature(current, next));
	}, [fromEmail, signatureFor, composeOptions, isDraftEdit]);

	// Cleanup attachment previews on unmount
	useEffect(() => {
		return () => {
			attachments.forEach((att) => {
				if (att.preview) {
					URL.revokeObjectURL(att.preview);
				}
			});
		};
	}, [attachments]);

	/**
	 * Persist the current fields as a draft.
	 *
	 * Shared by the explicit Save button and autosave, so the two cannot drift on
	 * which draft row they target.
	 */
	const persistDraftNow = useCallback(async function persistDraftNow(own: ComposeDraft, files: AttachmentFile[] | null): Promise<void> {
		if (!own.mailboxId) return;

		// Only ship files when the set actually changed. Encoding is the expensive
		// part of a save, and autosave runs on a timer. Null: they were still being
		// fetched when these words were typed, so the stored ones stay as they are.
		const signature = files ? attachmentsSignature(files) : "";
		const attachmentsChanged = !!files && (own.needsFiles || signature !== own.attachments);

		const replaces = own.id;
		const result = await saveDraftMutation.mutateAsync({
			mailboxId: own.mailboxId,
			draft: {
				to,
				cc: cc || undefined,
				bcc: bcc || undefined,
				subject,
				body: composeFullBody(body, quote),
				in_reply_to: own.inReplyTo,
				thread_id: own.threadId,
				draft_id: replaces,
				...(attachmentsChanged
					? {
							replace_attachments: true,
							attachments: await prepareAttachmentsForApi(files ?? []),
						}
					: {}),
			},
		});

		if (result?.id) {
			own.id = result.id;
			// The saves queued before this row had a name are its saves too.
			if (result.id !== replaces) draftSaving(result.id, own.saves);
			own.written.add(result.id);
			own.version = draftWritten(result.id);
			if (result.date) own.dates.push(result.date);
		}
		own.snapshot = JSON.stringify([to, cc, bcc, subject, body, quote?.html ?? ""]);
		if (attachmentsChanged) own.attachments = signature;
		if (files) own.needsFiles = false;
		if (currentDraftRef.current === own) setLastSavedAt(new Date());
		// The row was gone, so this is a new one, and it has no files yet.
		// So does a forward closed before its files had come.
		if (!attachmentsChanged && result?.id && result.id !== replaces && (files ? replaces && files.length > 0 : true)) own.needsFiles = true;
		// After the words, which are safe now. When the files can't be had this
		// fails, and says so; tried again, it is only them that are missing.
		if (own.needsFiles && !own.gone) await persistDraftNow(own, files ?? (await storedFiles(own)));
	}, [
		saveDraftMutation,
		to,
		cc,
		bcc,
		subject,
		body,
		quote,
	]);

	/**
	 * Saves run one at a time. A save of a new draft only learns its row id when
	 * the server answers, so a second save started meanwhile (save-on-close while
	 * autosave is still in flight) would create a second row. Queued behind the
	 * first, it reads the id that save produced and updates the same row.
	 */
	const persistDraft = useCallback(() => {
		const own = draft;
		own.saving++;
		const run = own.saves
			.then(() => {
				const write = async () => {
					if (own.gone) return;
					keepNewerWords(own);
					return persistDraftNow(own, isLoadingAttachments ? null : attachments);
				};
				return own.id ? inTurn(own.id, write) : write();
			})
			.finally(() => {
				own.saving--;
			});
		own.saves = run.then(
			() => true,
			() => false,
		);
		if (own.id) draftSaving(own.id, own.saves);
		return run;
	}, [persistDraftNow, draft, attachments, isLoadingAttachments]);

	/** Wait for the saves under way, one that joins meanwhile (save on close) included. */
	const settleSaves = async (own: ComposeDraft) => {
		const until = Date.now() + SAVE_SETTLE_MS;
		let last: Promise<unknown>;
		do {
			last = own.saves;
			await saveSettled(last, until - Date.now());
		} while (last !== own.saves && Date.now() < until);
	};

	/**
	 * The rows there are now. `replaced`: the one the server was told to remove.
	 * A repeat of an unanswered send names the draft of its first try, so a row
	 * the message got since is still there, and counts as late.
	 */
	const rowsBefore = (own: ComposeDraft) => {
		const rows = new Set<string | undefined>(own.written);
		const current = own.id;
		return (replaced: string | undefined) => {
			if (current !== replaced) rows.delete(current);
			return rows.add(replaced);
		};
	};

	/**
	 * The message is gone, but a save that outlived the wait, or ran because the
	 * composer closed meanwhile, may still write a draft of it. Move what it
	 * writes to Trash when its answer arrives. `before`: the rows there were
	 * when the message left. Works after the composer has closed.
	 */
	const dropLateDrafts = (own: ComposeDraft, before: ReadonlySet<string | undefined>) => {
		if (!own.mailboxId) return;
		const from = own.mailboxId;
		void own.saves
			.then(() =>
				Promise.all(
					[...own.written].filter((id) => !before.has(id)).map((id) => deleteEmailMutation.mutateAsync({ mailboxId: from, id })),
				),
			)
			.catch(() => showToast({ kind: "error", message: "A copy of that message may still be in Drafts." }));
	};

	const handleSaveDraft = async () => {
		// The files of the draft are still arriving: saved now, the set is incomplete.
		if (!mailboxId || isSending || isLoadingAttachments) return;
		const own = draft;
		setSavingDraft(own);
		setError(null);
		try {
			await persistDraft();
			showToast({ kind: "success", message: "Draft saved" });
		} catch (err: unknown) {
			const message =
				(err instanceof Error ? err.message : null) || "Failed to save draft.";
			if (onScreen(own)) setError(message);
			showToast({ kind: "error", message });
		} finally {
			setSavingDraft((current) => (current === own ? null : current));
		}
	};

	/**
	 * Autosave.
	 *
	 * Closing a composer used to discard everything typed into it, because the
	 * only way to persist was the Save button. This writes after a short idle
	 * gap, and only when something actually changed — a composer sitting open
	 * with a quoted reply in it never touches the server.
	 */
	useEffect(() => {
		if (!mailboxId || isSending || isSavingDraft) return;
		const own = draft;
		if (own.dispatched) return;

		// Don't autosave over a draft whose own attachments are still arriving —
		// the set is momentarily empty, and saving now would delete them.
		if (isLoadingAttachments) return;

		const snapshot = JSON.stringify([to, cc, bcc, subject, body, quote?.html ?? ""]);
		const attachmentsChanged = own.needsFiles || attachmentsSignature(attachments) !== own.attachments;
		if (snapshot === own.snapshot && !attachmentsChanged) return;

		// Nothing worth keeping yet: no recipient, no subject, no prose. An
		// attachment on its own counts — someone who dragged a file in and has not
		// typed yet still expects to find it again.
		const hasContent =
			to.trim() !== "" ||
			subject.trim() !== "" ||
			htmlToPlainText(body).trim() !== "" ||
			attachments.length > 0;
		if (!hasContent) return;

		const timer = setTimeout(() => {
			void persistDraft().catch(() => {
				// Autosave is best-effort: a transient failure must not interrupt
				// typing, and the explicit Save button reports errors properly.
			});
		}, AUTOSAVE_IDLE_MS);

		return () => clearTimeout(timer);
	}, [
		mailboxId,
		to,
		cc,
		bcc,
		subject,
		body,
		quote,
		attachments,
		isLoadingAttachments,
		isSending,
		isSavingDraft,
		persistDraft,
		draft,
	]);

	/**
	 * Save on close.
	 *
	 * Autosave waits for an idle gap, so closing the composer (its X, Escape,
	 * opening another message, archiving the thread being answered) used to
	 * drop whatever was typed in the last couple of seconds. The latest state is
	 * kept in a ref so the unmount cleanup sees it; the save itself outlives the
	 * component because the mutation runs in the query client.
	 */
	flushDraftRef.current = () => {
		const own = draft;
		if (!own.mailboxId) return;
		const flush = shouldFlushDraftOnClose({
			dispatched: own.dispatched,
			snapshot: JSON.stringify([to, cc, bcc, subject, body, quote?.html ?? ""]),
			savedSnapshot: own.snapshot,
			// Files its row still lacks count too: that save failed, or this one brings them.
			attachmentsChanged: own.needsFiles || attachmentsSignature(attachments) !== own.attachments,
			hasContent:
				to.trim() !== "" ||
				subject.trim() !== "" ||
				htmlToPlainText(body).trim() !== "" ||
				attachments.length > 0,
		});
		if (!flush) return;
		if (own.submitting) {
			own.rescue = persistDraft;
			return;
		}
		own.dispatched = true;
		// The words are in this save and nowhere else, so a failure can be tried again.
		const save = (): Promise<unknown> =>
			persistDraft().then(
				() => own.gone || showToast({ kind: "success", message: "Draft saved" }),
				() =>
					own.gone ||
					showToast({
						kind: "error",
						message: "Could not save the draft. It may be incomplete in Drafts.",
						durationMs: 0,
						action: {
							label: "Try again",
							onClick: (dismiss) => {
								dismiss();
								void save();
							},
						},
					}),
			);
		void save();
	};
	useEffect(() => () => flushDraftRef.current(), []);

	/**
	 * Validate the form and assemble the outbound payload.
	 *
	 * Shared by immediate and scheduled send so the two can't drift on
	 * validation, sender derivation or attachment encoding. Returns null and sets
	 * `error` when the form isn't ready.
	 */
	const buildOutgoing = async (overrides?: RecipientOverrides) => {
		if (!currentMailbox || !mailboxId) {
			setError("No mailbox selected.");
			return null;
		}

		const toValue = overrides?.to ?? to;
		const ccValue = overrides?.cc ?? cc;
		const bccValue = overrides?.bcc ?? bcc;

		const toRecipients = splitEmailList(toValue);
		if (toRecipients.length === 0) {
			setFieldErrors({ to: "Add at least one recipient." });
			setError("Add at least one recipient.");
			return null;
		}

		// Every list is checked before anything leaves, so a typo is pinned to the
		// row it's in instead of coming back as a parse error from the send route.
		const nextFieldErrors: RecipientFieldErrors = {};
		for (const [field, value] of [
			["to", toValue],
			["cc", ccValue],
			["bcc", bccValue],
		] as const) {
			const bad = firstInvalidAddress(value);
			if (bad) nextFieldErrors[field] = `${bad} isn't a valid address.`;
		}
		if (Object.keys(nextFieldErrors).length > 0) {
			setFieldErrors(nextFieldErrors);
			setError("Fix the highlighted addresses before sending.");
			return null;
		}
		setFieldErrors({});

		// The send routes require a non-empty html or text part, so an empty message
		// came back as "Invalid request body" — a platform error surfaced verbatim
		// to someone who had simply not written anything yet. Images and tables
		// count as content even though they carry no text.
		// A forward with no note is still a message: the original is the content.
		const fullBody = composeFullBody(body, quote);
		const bodyIsEmpty =
			htmlToPlainText(fullBody).trim() === "" &&
			!/<(img|table|hr|blockquote)\b/i.test(fullBody);
		if (bodyIsEmpty) {
			setError("Write a message before sending.");
			return null;
		}

		// An alias of another product sends under that product's name.
		const fromName = fromNameFor(
			products,
			currentMailbox.email,
			fromEmail || currentMailbox.email,
			currentMailbox.settings?.fromName || currentMailbox.name,
		);
		const baseFrom =
			fromName && fromName !== currentMailbox.email
				? { email: currentMailbox.email, name: fromName }
				: currentMailbox.email;
		// Same shape as before; only the address changes when an alias is picked.
		const from =
			fromEmail && fromEmail !== currentMailbox.email.toLowerCase()
				? withFromEmail(baseFrom, fromEmail)
				: baseFrom;

		const staged = attachments.length > 0 ? await prepareAttachmentsForApi(attachments) : [];
		// Images the quoted original shows inline (`cid:` parts) travel as inline
		// parts with their Content-IDs, so they render in place for the recipient
		// instead of breaking. The composer never lists them as files.
		const inlineParts =
			draft.unanswered && draft.inlineParts?.html === fullBody ? draft.inlineParts.parts : await inlinePartsFor(fullBody);
		draft.inlineParts = { html: fullBody, parts: inlineParts };
		const files = withoutInlineDuplicates(staged, inlineParts);
		const apiAttachments =
			files.length + inlineParts.length > 0 ? [...files, ...inlineParts] : undefined;

		return {
			to: toEmailListValue(toRecipients),
			cc: toEmailListValue(splitEmailList(ccValue)),
			bcc: toEmailListValue(splitEmailList(bccValue)),
			from,
			// Matches what the "send draft" action in the reading pane substitutes,
			// so the same empty-subject message doesn't arrive titled two ways
			// depending on which button sent it.
			subject: subject.trim() || "(no subject)",
			html: fullBody,
			text: htmlToPlainText(fullBody),
			attachments: apiAttachments,
			// Sent on every path (now, undo window, scheduled). The server sets the
			// reminder once the message is accepted; see workers/routes/followups.ts.
			followup: followupRequestFor(followup),
			...trackFieldFor(dontTrack),
		};
	};

	/**
	 * Inline images the quoted original refers to with `cid:`: from the original
	 * when the composer was opened on it, otherwise from the reopened draft and
	 * then the message it names in `in_reply_to`.
	 */
	const inlinePartsFor = async (html: string) => {
		if (!mailboxId || !quote || !/cid:/i.test(html)) return [];
		const { originalEmail, draftEmail } = composeOptions;
		const parentRef = draftEmail?.in_reply_to;
		return loadQuoteInlineParts(mailboxId, html, [
			async () => originalEmail,
			// A draft back from Undo Send carries its own copies.
			async () => draftEmail,
			async () => (parentRef ? api.getEmail(mailboxId, parentRef) : null),
		]);
	};

	/** Release the object URLs held by attachment previews. */
	const releaseAttachmentPreviews = () => {
		attachments.forEach((att) => {
			if (att.preview) URL.revokeObjectURL(att.preview);
		});
	};

	/** Report a send that failed. The message may no longer be on screen: then say where it is. */
	const sendFailed = (
		own: ComposeDraft,
		error: unknown,
		fallback: string,
		// The same message pressed again is the same request (see SendAttempts), so
		// that is safe, and tells what became of this one.
		noAnswer = "The app got no answer, so it is not known whether the message was sent. Press Send again: it goes out only once.",
	) => {
		const answer = error instanceof ApiError ? error : null;
		const message =
			answer?.body.code === "idempotency_request_in_progress"
				? "The first try is still being worked on. Wait a moment before you press Send again."
				: (error instanceof Error ? error.message : null) || fallback;
		if (own.requested && !(answer && answer.status < 500)) own.unanswered = true;
		if (onScreen(own)) {
			const said = own.unanswered && !answer ? noAnswer : message;
			setError(said);
			showToast({ kind: "error", message: said });
			return;
		}
		// Only an answer says that it was not sent. A timeout, a dropped connection
		// or a server error may come after the message was accepted.
		const notSent = !own.unanswered;
		const said = notSent
			? `${message} The message was not sent.`
			: `${message} It is not known whether the message was sent. Look in Sent before you send it again.`;
		const id = `send-failed:${crypto.randomUUID()}`;
		// The window is gone, so this is the only place that says it: it stays until closed.
		const report = (rest: string, action?: ToastAction) =>
			showToast({ id, kind: "error", message: rest ? `${said} ${rest}` : said, durationMs: 0, action });
		const stored = () => report(notSent && own.id ? "It is in Drafts." : "");

		const { rescue } = own;
		if (!rescue) {
			stored();
			if (own.saving) void own.saves.then(stored);
			return;
		}
		const save = () => {
			report("Saving it to Drafts…");
			void rescue().then(stored, () =>
				report("Its last changes could not be saved.", {
					label: "Try again",
					onClick: () => save(),
				}),
			);
		};
		save();
	};

	/**
	 * Queue the message instead of sending it now.
	 *
	 * The scheduled endpoint takes threading fields in the body rather than
	 * deriving them from a path parameter, so a scheduled reply has to carry
	 * `in_reply_to` and `thread_id` explicitly to stay in its conversation.
	 */
	const handleSchedule = async (
		sendAt: Date,
		onClose: () => void,
		overrides?: RecipientOverrides,
	) => {
		setError(null);
		if (!mailboxId) {
			setError("No mailbox selected.");
			return;
		}
		if (sendAt.getTime() <= Date.now()) {
			setError("Pick a time in the future.");
			return;
		}

		const own = beginSending();
		if (!own) return;
		let row = own.id;
		try {
			const outgoing = await buildOutgoing(overrides);
			if (!outgoing) return;

			/**
			 * Threading is named, not hand-built, exactly as `handleSend` does it.
			 *
			 * This used to post `in_reply_to` and `thread_id` directly, derived as
			 * `original?.message_id || draftEmail?.in_reply_to`. That fallback assumed
			 * `in_reply_to` always held an RFC Message-ID, while the composer's own
			 * draft saves store a row UUID there — so scheduling an edited draft put a
			 * UUID in the `In-Reply-To` header, which matches nothing at the far end
			 * and splits the conversation for the recipient. The immediate-send path
			 * assumed the opposite, which is how the two drifted.
			 *
			 * Naming the parent instead lets the server resolve it either way and
			 * rebuild the full `References` ancestry, which the composer does not have.
			 */
			const originalId =
				composeOptions.originalEmail?.id ||
				composeOptions.draftEmail?.in_reply_to ||
				undefined;
			const mode = composeOptions.mode;
			// A reopened draft has lost its mode; its quote block still says which.
			const isForward = (mode === "forward" || quote?.kind === "forward") && !!originalId;
			const isReply =
				(mode === "reply" || mode === "reply-all" || !!composeOptions.draftEmail) &&
				!!originalId &&
				!isForward;

			// The draft has been superseded by the queued copy, and the server removes
			// it as part of accepting this request. Prefer the row autosave currently
			// owns: a composer opened as a new message or a reply has no `draftEmail`,
			// yet autosave may well have created a draft for it, and that row would
			// otherwise linger in the thread as a duplicate of what we just queued.
			await settleSaves(own);
			const draftId = own.id;
			row = draftId;
			if (row && !startSending(row, own)) throw new Error("This message is already being sent.");
			const before = rowsBefore(own);

			const threading =
				isReply || isForward ? { reply_to_email_id: originalId, threaded_mode: isForward ? "forward" : "reply" } : {};
			const send_at = sendAt.toISOString();
			// As in useSendWithUndo: pressed again without an answer, it is the same request.
			const { key, request } = scheduleAttempts.begin(own, JSON.stringify([mailboxId, outgoing, threading, send_at]), () => ({
				...outgoing,
				...threading,
				...(draftId ? { supersedes_draft_id: draftId } : {}),
				send_at,
			}));
			own.requested = true;
			let notice: ReturnType<typeof repeatedSendNotice> = null;
			try {
				const result = await scheduleEmailMutation.mutateAsync({ mailboxId, email: request, idempotencyKey: key });
				scheduleAttempts.end(own, key);
				if (result.replayed) {
					notice = repeatedSendNotice(await (api.getEmail(mailboxId, result.id) as Promise<Email>).catch(() => null));
				}
			} catch (error) {
				scheduleAttempts.end(own, key, error);
				throw error;
			}

			own.dispatched = true;
			own.gone = true;
			own.id = undefined;
			dropLateDrafts(own, before(request.supersedes_draft_id));

			releaseAttachmentPreviews();
			showToast(notice ?? { kind: "success", message: `Scheduled for ${formatComposeDate(sendAt.toISOString())}` });
			closeSent(own, row, onClose);
		} catch (err: unknown) {
			sendFailed(own, err, "Failed to schedule email.", "The app got no answer, so it is not known whether the message was scheduled. Look in Scheduled before you send it.");
		} finally {
			endSending(own);
		}
	};

	/**
	 * Sends with an undo window rather than delivering outright — see
	 * `useSendWithUndo`. Threading is handed to the server as `replyToEmailId`
	 * rather than resolved here, because the `References` chain needs the
	 * original's ancestry and the compose form doesn't have it.
	 */
	const handleSend = async (
		e: FormEvent | null,
		onClose: () => void,
		overrides?: RecipientOverrides,
	) => {
		e?.preventDefault(); if (draft.submitting) return; setError(null);
		if (!currentMailbox || !mailboxId) { setError("No mailbox selected."); return; }

		const own = beginSending();
		if (!own) return;
		let row = own.id;

		try {
			// Validation lives in buildOutgoing so the immediate and scheduled paths
			// can't disagree about what counts as sendable.
			const emailData = await buildOutgoing(overrides);
			if (!emailData) return;

			// Autosave's row wins over the one we were opened with — see the note
			// in handleSchedule. Without this an autosaved reply-draft survives
			// the send and shows up alongside the sent copy in the thread.
			await settleSaves(own);
			const draftId = own.id;
			row = draftId;
			if (row && !startSending(row, own)) throw new Error("This message is already being sent.");
			const before = rowsBefore(own);
			const mode = composeOptions.mode;
			// Either form of reference is fine here: the server resolves a row id or a
			// Message-ID (see `getEmailByRef`), and a draft demoted back into Drafts by
			// Undo Send carries the latter. This used to be posted straight to a
			// row-id-only lookup, which 404'd as "Original email not found".
			const originalId = composeOptions.originalEmail?.id || composeOptions.draftEmail?.in_reply_to;

			// A reopened draft has lost its mode; its quote block still says which.
			const isForward = (mode === "forward" || quote?.kind === "forward") && !!originalId;
			const isReply = (mode === "reply" || mode === "reply-all") && !!originalId && !isForward;

			// The autosaved row is removed by the server as part of accepting the
			// send, not by a follow-up request from here: that follow-up needed
			// `deletePermanently`, which a grant allowed to send need not hold, and it
			// could fail *after* the message had been queued — leaving the composer
			// reporting a failed send for a message that was on its way.
			own.requested = true;
			const { replaced } = await sendWithUndo({
				mailboxId,
				draft: own,
				email: emailData,
				...(isReply || isForward
					? {
							replyToEmailId: originalId,
							threadedMode: isForward ? ("forward" as const) : ("reply" as const),
						}
					: {}),
				...(draftId ? { supersedesDraftId: draftId } : {}),
			});

			own.dispatched = true;
			own.gone = true;
			// Cleared so autosave cannot write the row back after the send.
			own.id = undefined;
			dropLateDrafts(own, before(replaced));

			releaseAttachmentPreviews();
			closeSent(own, row, onClose);
		} catch (err: unknown) { 
			sendFailed(own, err, "Failed to send email.");
		}
		finally { endSending(own); }
	};

	/**
	 * Whether there is anything a user would mind losing.
	 *
	 * Drives the confirmation on discard and the "not saved yet" note. Erring
	 * towards true: an unnecessary confirmation costs a click, a missing one
	 * costs the message.
	 */
	const hasContent = useMemo(
		() =>
			attachments.length > 0 ||
			to.trim() !== "" ||
			cc.trim() !== "" ||
			bcc.trim() !== "" ||
			subject.trim() !== "" ||
			htmlToPlainText(body).trim() !== "",
		[to, cc, bcc, subject, body, attachments.length],
	);

	/**
	 * Throw the message away, including the row autosave may already have
	 * written.
	 *
	 * Discard used to just close the window, which left the autosaved draft
	 * sitting in Drafts — the one thing the button promises not to do.
	 */
	const handleDiscard = async (onClose: () => void) => {
		const own = draft;
		// Send and Discard exclude each other: the first one pressed wins.
		if (own.submitting) return;
		own.submitting = true;
		// Latch before closing: that changes the fields, and autosave must not
		// re-create what we are removing.
		own.dispatched = true;
		own.gone = true;
		releaseAttachmentPreviews();
		onClose();

		// The rest goes on after the composer has closed. A save already on its
		// way is waited for, so the row it writes is the one removed.
		await settleSaves(own);
		const draftId = own.id;
		const before = new Set([...own.written, draftId]);
		own.id = undefined;
		// On its way out from another window: the server removes it with that send,
		// and if that fails it is the only copy of the message.
		if (draftId && own.mailboxId && !isSendingDraft(draftId, own)) {
			try {
				await deleteEmailMutation.mutateAsync({ mailboxId: own.mailboxId, id: draftId });
				showToast({ kind: "success", message: "Draft moved to Trash" });
			} catch (err: unknown) {
				showToast({
					kind: "error",
					message:
						(err instanceof Error ? err.message : null) ||
						"Could not discard the draft.",
				});
			}
		}
		dropLateDrafts(own, before);
	};

	/**
	 * The editor loaded `source` and writes it as `normalized` (blank lines,
	 * line breaks at the end of a block). When `source` is what was last saved,
	 * `normalized` becomes the saved form, so opening a draft is not an edit
	 * and autosave stays quiet.
	 */
	const adoptEditorBody = useCallback((source: string, normalized: string) => {
		const own = currentDraftRef.current;
		const saved = own.snapshot;
		if (saved) {
			const snapshot = JSON.parse(saved) as string[];
			if (snapshot[4] === source) {
				snapshot[4] = normalized;
				own.snapshot = JSON.stringify(snapshot);
			}
		}
		setBody((current) => (current === source ? normalized : current));
	}, []);

	return { 
		to, setTo, 
		cc, setCc, 
		bcc, setBcc, 
		/** The address this message goes out from, and the choices for it. */
		fromEmail, setFromEmail: setFromChoice, fromOptions,
		showCc, setShowCc,
		showBcc, setShowBcc,
		subject, setSubject, 
		body, setBody, 
		adoptEditorBody,
		/** The original under a forward or reply, shown below the editor. */
		quote, setQuote,
		attachments, setAttachments,
		error, setError, 
		/** Per-row recipient validation messages. */
		fieldErrors, setFieldErrors,
		hasContent,
		isSavingDraft, isSending, 
		/** True while a draft's or forward's stored attachments are being fetched. */
		isLoadingAttachments,
		/** When the draft was last written, for the composer's status line. */
		lastSavedAt,
		formTitle, 
		/** The "Remind me if no reply" choice for this message. */
		followup, setFollowup,
		/** Per-message tracking opt-out. */
		dontTrack, setDontTrack,
		handleSaveDraft, handleSend, handleSchedule, handleDiscard,
		closeCompose, closePanel 
	};
}
