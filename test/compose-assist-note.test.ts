/**
 * Which part of the composer "Write with AI" reads and replaces: the note
 * above the signature, or above a legacy quote at the bottom, and never a
 * signature that ended up inside a quote.
 */

import "./fixtures/paste/harness/jsdom-globals";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { undoDepth } from "@tiptap/pm/history";
import { afterEach, describe, expect, it } from "vitest";
import { noteOf } from "~/components/mail/ComposeAssist";
import { insertAsOneStep } from "~/components/mail/editor-history";
import { SignatureBlock } from "~/components/mail/signature-node";
import { normalizeEditorInput } from "~/lib/editor-html";

let editor: Editor | null = null;

function make(content: string) {
	editor = new Editor({
		element: document.body.appendChild(document.createElement("div")),
		extensions: [StarterKit.configure({ link: false, underline: false }), SignatureBlock],
		content: normalizeEditorInput(content),
	});
	return editor;
}

afterEach(() => {
	editor?.destroy();
	editor = null;
});

const SIG = '<div class="email-signature"><p>Maya Okafor</p></div>';

describe("noteOf", () => {
	it("reads the note above the signature and replaces only that", () => {
		const e = make(`<p>see you thursday</p>${SIG}`);
		const note = noteOf(e);
		expect(note.text).toBe("see you thursday");
		expect(note.safe).toBe(true);
		insertAsOneStep(e, { from: 0, to: note.end }, "<p>See you on Thursday.</p>");
		expect(e.getText()).toContain("See you on Thursday.");
		expect(e.getText()).toContain("Maya Okafor");
		expect(e.getText()).not.toContain("see you thursday");
	});

	it("stops at a legacy quote at the bottom when there is no signature", () => {
		const e = make("<p>sounds good</p><p>On Mon, Ana wrote:</p><blockquote><p>Can we meet?</p></blockquote>");
		const note = noteOf(e);
		expect(note.text).not.toContain("Can we meet?");
		insertAsOneStep(e, { from: 0, to: note.end }, "<p>Sounds good to me.</p>");
		expect(e.getText()).toContain("Can we meet?");
	});

	it("keeps the quote's 'On … wrote:' line with the quote", () => {
		const e = make('<p>sounds good</p><p>On Mon, Ana wrote:</p><blockquote><p>Can we meet?</p></blockquote>');
		const note = noteOf(e);
		expect(note.text).toBe("sounds good");
		insertAsOneStep(e, { from: 0, to: note.end }, "<p>AI</p>");
		expect(e.getText()).toContain("On Mon, Ana wrote:");
		expect(e.getText()).toContain("Can we meet?");
	});

	it("leaves a quote alone when it is all there is", () => {
		const e = make("<blockquote><p>Can we meet?</p></blockquote>");
		const note = noteOf(e);
		expect(note.text).toBe("");
		insertAsOneStep(e, { from: 0, to: note.end }, "<p>AI</p>");
		expect(e.getText()).toContain("AI");
		expect(e.getText()).toContain("Can we meet?");
	});

	it("is not safe when the signature sits inside a quote within the note", () => {
		const e = make(`<blockquote><p>note</p>${SIG}</blockquote><p>more text</p>`);
		expect(noteOf(e).safe).toBe(false);
	});

	it("replaces nothing when the only block is a quote holding the signature", () => {
		const e = make(`<blockquote><p>note</p>${SIG}</blockquote>`);
		const note = noteOf(e);
		expect(note).toMatchObject({ text: "", safe: true });
		insertAsOneStep(e, { from: 0, to: note.end }, "<p>AI</p>");
		expect(e.getText()).toContain("Maya Okafor");
	});

	it("keeps typing before the suggestion out of its undo step", () => {
		const e = make(`<p>old</p>${SIG}`);
		e.commands.focus("end");
		e.chain().setTextSelection(4).insertContent("x").run();
		const note = noteOf(e);
		expect(note.text).toBe("oldx");
		const before = undoDepth(e.state);
		insertAsOneStep(e, { from: 0, to: note.end }, "<p>AI</p>");
		expect(undoDepth(e.state)).toBe(before + 1);
		e.commands.undo();
		expect(noteOf(e).text).toBe("oldx");
	});
});
