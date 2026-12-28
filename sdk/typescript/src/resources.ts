/**
 * Resource groups for the rest of the API. Each method calls one OpenAPI
 * operation by its `operationId` (method and path come from the generated
 * `OPERATIONS` table), and its input and output types come from the
 * generated schema, so they track the server.
 *
 * Writes that the server keys (see `IDEMPOTENT_POST_PATHS`) take
 * `CallOptions` with an optional `idempotencyKey`; other writes are never
 * retried and take no key.
 */

import { OPERATIONS, type OperationId } from "./generated/operations.js";
import type { HttpClient, QueryValue } from "./http.js";
import type { operations } from "./generated/schema.js";
import type { QueryParams, RequestBody, SuccessBody } from "./types.js";

/** Options every keyed write accepts. */
export interface CallOptions {
	/** Your own key, e.g. derived from a job id. Default: a fresh UUID per call. */
	idempotencyKey?: string;
	signal?: AbortSignal;
}

export type Op = OperationId & keyof operations;

/** An operation's success body; `void` when it answers 204 with no body. */
export type Out<O extends Op> = [SuccessBody<O>] extends [never] ? void : SuccessBody<O>;

/** The path parameters an operation needs, checked at compile time. */
export type PathParams<O extends Op> = operations[O]["parameters"] extends { path: infer P } ? { [K in keyof P]: string } : never;

interface CallArgs<O extends Op> {
	params?: PathParams<O>;
	query?: QueryParams<O> | Record<string, QueryValue>;
	body?: unknown;
	rawBody?: Uint8Array | ArrayBuffer | Blob;
	contentType?: string;
	headers?: Record<string, string>;
	opts?: CallOptions;
}

export abstract class Resource {
	constructor(protected readonly http: HttpClient) {}

	/** Call one operation and return its JSON body. */
	protected async call<O extends Op>(op: O, args: CallArgs<O> = {}): Promise<Out<O>> {
		const { method, path } = OPERATIONS[op];
		const res = await this.http.request<Out<O>>({
			method,
			path,
			...(args.params ? { params: args.params as Record<string, string> } : {}),
			...(args.query ? { query: args.query as Record<string, QueryValue> } : {}),
			...(args.body !== undefined ? { body: args.body } : {}),
			...(args.rawBody !== undefined ? { rawBody: args.rawBody } : {}),
			...(args.contentType ? { contentType: args.contentType } : {}),
			...(args.headers ? { headers: args.headers } : {}),
			...(args.opts?.idempotencyKey ? { idempotencyKey: args.opts.idempotencyKey } : {}),
			...(args.opts?.signal ? { signal: args.opts.signal } : {}),
		});
		return res.data;
	}

	/** Call a download operation and return the unread `Response`. */
	protected async download<O extends Op>(op: O, args: CallArgs<O> = {}): Promise<Response> {
		const { method, path } = OPERATIONS[op];
		const res = await this.http.request<Response>({
			method,
			path,
			raw: true,
			...(args.params ? { params: args.params as Record<string, string> } : {}),
			...(args.query ? { query: args.query as Record<string, QueryValue> } : {}),
			...(args.opts?.signal ? { signal: args.opts.signal } : {}),
		});
		return res.data;
	}
}

const mb = <E extends Record<string, string> = {}>(mailbox: string, extra?: E) => ({ mailboxId: mailbox, ...extra }) as { mailboxId: string } & E;

// ── Account and deployment ──────────────────────────────────────────

export class MetaResource extends Resource {
	/** The OpenAPI document this deployment serves. */
	openApi() {
		return this.call("getOpenApiDocument");
	}
	/** Who the token belongs to, its role, mailboxes and capabilities. */
	me() {
		return this.call("getMe");
	}
	/** Domains, addresses and zones this deployment serves. */
	config() {
		return this.call("getConfig");
	}
	/** Liveness and the app version. */
	health() {
		return this.call("getHealth");
	}
	/** The deployment's version and a checklist of bindings and secrets (admin). */
	status() {
		return this.call("getSystemStatus");
	}
	/** The version this deployment runs, the newest release and the notes of newer ones (admin). */
	updates(opts: { refresh?: boolean } = {}) {
		return this.call("getSystemUpdates", { query: opts.refresh ? { refresh: "1" } : {} });
	}
}

export class BrandingResource extends Resource {
	get() {
		return this.call("getBranding");
	}
	update(input: RequestBody<"updateBranding">) {
		return this.call("updateBranding", { body: input });
	}
	reset() {
		return this.call("resetBranding");
	}
	/** The logo image (unread `Response`). */
	logo(query: QueryParams<"getBrandingLogo"> = {}) {
		return this.download("getBrandingLogo", { query });
	}
	/** `content` is base64 without a data-URL prefix. */
	uploadLogo(input: RequestBody<"uploadBrandingLogo">) {
		return this.call("uploadBrandingLogo", { body: input });
	}
	deleteLogo() {
		return this.call("deleteBrandingLogo");
	}
}

export class PreferencesResource extends Resource {
	get() {
		return this.call("getPreferences");
	}
	update(input: RequestBody<"updatePreferences">) {
		return this.call("updatePreferences", { body: input });
	}
}

/**
 * AI settings and providers. Provider and routing changes need a person in
 * the app, so only the reads and the model checks are here.
 */
export class AiResource extends Resource {
	/** Write with AI: draft a body, rewrite text, or suggest a subject. Plain text back; nothing is saved. */
	composeAssist(mailbox: string, input: RequestBody<"composeAssist">) {
		return this.call("composeAssist", { params: mb(mailbox), body: input });
	}
	settings() {
		return this.call("getAiSettings");
	}
	updateSettings(input: RequestBody<"updateAiSettings">) {
		return this.call("updateAiSettings", { body: input });
	}
	providers() {
		return this.call("listAiProviders");
	}
	/** Ask a gateway provider which models it offers. */
	discoverModels(providerId: string) {
		return this.call("discoverAiProviderModels", { params: { id: providerId } });
	}
	testModel(providerId: string, input: RequestBody<"testAiProviderModel">) {
		return this.call("testAiProviderModel", { params: { id: providerId }, body: input });
	}
	routing() {
		return this.call("getAiRouting");
	}
	workersAiModels(query: QueryParams<"listWorkersAiModels"> = {}) {
		return this.call("listWorkersAiModels", { query });
	}
	testWorkersAiModel(input: RequestBody<"testWorkersAiModel">) {
		return this.call("testWorkersAiModel", { body: input });
	}
	/** Whether semantic search is bound and enabled on this deployment. */
	semanticAvailability() {
		return this.call("getSemanticAvailability");
	}
	/** One mailbox's semantic index: indexed, queued, today's use. */
	semanticStatus(mailbox: string) {
		return this.call("getSemanticStatus", { params: mb(mailbox) });
	}
}

/** Cloudflare discovery and planning. Connecting, applying and reverting need a browser session. */
export class CloudflareResource extends Resource {
	connection() {
		return this.call("getCloudflareConnection");
	}
	discover(query: QueryParams<"discoverCloudflare"> = {}) {
		return this.call("discoverCloudflare", { query });
	}
	plan(input: RequestBody<"planCloudflareSetup">) {
		return this.call("planCloudflareSetup", { body: input });
	}
	changes(query: QueryParams<"listCloudflareChanges"> = {}) {
		return this.call("listCloudflareChanges", { query });
	}
}

/** The CloudMail licence. Activating and deactivating need a browser session. */
export class LicenceResource extends Resource {
	/** Status, lock state and (for admins) plan and customer details. */
	get() {
		return this.call("getLicence");
	}
	/** Admin. Refresh the signed token from the licence server now. */
	refresh() {
		return this.call("refreshLicence");
	}
}

/** The caller's own assistant: list summaries and the daily brief. */
export class AssistantResource extends Resource {
	prefs() {
		return this.call("getAssistantPrefs");
	}
	updatePrefs(input: RequestBody<"updateAssistantPrefs">) {
		return this.call("updateAssistantPrefs", { body: input });
	}
	brief() {
		return this.call("getDailyBrief");
	}
	generateBrief() {
		return this.call("generateDailyBrief");
	}
	dismissBrief(briefId: string) {
		return this.call("dismissDailyBrief", { params: { briefId } });
	}
}

/** Web Push. Devices and push preferences belong to a browser, so only the public key is here. */
export class NotificationsResource extends Resource {
	vapidKey() {
		return this.call("getPushVapidKey");
	}
}

/** Admin. Instance-wide access grants for people and services. */
export class AccessResource extends Resource {
	list() {
		return this.call("listAccessGrants");
	}
	put(input: RequestBody<"putAccessGrant">) {
		return this.call("putAccessGrant", { body: input });
	}
	delete(kind: string, id: string) {
		return this.call("deleteAccessGrant", { params: { kind, id } });
	}
}

export class AuditResource extends Resource {
	/** A mailbox's audit log, newest first. */
	list(mailbox: string, query: QueryParams<"listMailboxAudit"> = {}) {
		return this.call("listMailboxAudit", { params: mb(mailbox), query });
	}
	/** Admin. The instance audit log (access, domains, licence, ...). */
	instance(query: QueryParams<"listInstanceAudit"> = {}) {
		return this.call("listInstanceAudit", { query });
	}
}

export class PrivacyResource extends Resource {
	tracking(mailbox: string) {
		return this.call("getTrackingSettings", { params: mb(mailbox) });
	}
	updateTracking(mailbox: string, input: RequestBody<"updateTrackingSettings">) {
		return this.call("updateTrackingSettings", { params: mb(mailbox), body: input });
	}
	/** The deployment's privacy notice settings (public). */
	settings() {
		return this.call("getPrivacySettings");
	}
	updateSettings(input: RequestBody<"updatePrivacySettings">) {
		return this.call("updatePrivacySettings", { body: input });
	}
	/**
	 * The picture shown next to a sender: brand logo, website icon, Gravatar
	 * or a drawn face. Set `v: "1"` only for a message whose `sender_auth` is 1.
	 */
	senderPicture(query: QueryParams<"getSenderPicture">) {
		return this.download("getSenderPicture", { query });
	}
	accountDeletion() {
		return this.call("getAccountDeletion");
	}
	cancelAccountDeletion() {
		return this.call("cancelAccountDeletion");
	}
	exports() {
		return this.call("listAccountExports");
	}
	/**
	 * Download a ready export (ZIP, unread `Response`). `token` is the signed
	 * value from the export's `downloadUrl`.
	 */
	downloadExport(id: string, token: string) {
		return this.download("downloadAccountExport", { params: { id }, query: { token } });
	}
}

/** Operator-only data moves between Durable Object namespaces. Needs the deployment's `MIGRATION_TOKEN`. */
export class MigrationResource extends Resource {
	status(mailbox: string, opts: { migrationToken: string }) {
		return this.call("getMigrationStatus", { params: mb(mailbox), headers: { "X-Migration-Token": opts.migrationToken } });
	}
	run(mailbox: string, opts: { migrationToken: string; dryRun?: boolean }) {
		return this.call("migrateMailbox", {
			params: mb(mailbox),
			query: { dryRun: opts.dryRun === undefined ? undefined : String(opts.dryRun) },
			headers: { "X-Migration-Token": opts.migrationToken },
		});
	}
}

// ── Mailbox contents ────────────────────────────────────────────────

export class DelegatesResource extends Resource {
	list(mailbox: string) {
		return this.call("listMailboxDelegates", { params: mb(mailbox) });
	}
	put(mailbox: string, input: RequestBody<"putMailboxDelegate">) {
		return this.call("putMailboxDelegate", { params: mb(mailbox), body: input });
	}
	delete(mailbox: string, kind: string, id: string) {
		return this.call("deleteMailboxDelegate", { params: mb(mailbox, { kind, id }) });
	}
}

export class ThreadsResource extends Resource {
	/** Every message in a thread, oldest first. */
	get(mailbox: string, threadId: string, query: QueryParams<"getThread"> = {}) {
		return this.call("getThread", { params: mb(mailbox, { threadId }), query });
	}
	summary(mailbox: string, threadId: string) {
		return this.call("getThreadSummary", { params: mb(mailbox, { threadId }) });
	}
	/** Queue a fresh summary (202). */
	refreshSummary(mailbox: string, threadId: string) {
		return this.call("refreshThreadSummary", { params: mb(mailbox, { threadId }) });
	}
	/** Generate a summary now and return it. */
	generateSummary(mailbox: string, threadId: string) {
		return this.call("generateThreadSummary", { params: mb(mailbox, { threadId }) });
	}
	markRead(mailbox: string, threadId: string) {
		return this.call("markThreadRead", { params: mb(mailbox, { threadId }) });
	}
	mute(mailbox: string, threadId: string) {
		return this.call("muteThread", { params: mb(mailbox, { threadId }) });
	}
	unmute(mailbox: string, threadId: string) {
		return this.call("unmuteThread", { params: mb(mailbox, { threadId }) });
	}
	muted(mailbox: string) {
		return this.call("listMutedThreads", { params: mb(mailbox) });
	}
}

export class FoldersResource extends Resource {
	list(mailbox: string) {
		return this.call("listFolders", { params: mb(mailbox) });
	}
	create(mailbox: string, name: string) {
		return this.call("createFolder", { params: mb(mailbox), body: { name } });
	}
	rename(mailbox: string, folderId: string, name: string) {
		return this.call("renameFolder", { params: mb(mailbox, { id: folderId }), body: { name } });
	}
	/** Mail in the folder is moved out (see `movedTo`). */
	delete(mailbox: string, folderId: string) {
		return this.call("deleteFolder", { params: mb(mailbox, { id: folderId }) });
	}
}

export class LabelsResource extends Resource {
	list(mailbox: string) {
		return this.call("listLabels", { params: mb(mailbox) });
	}
	create(mailbox: string, input: RequestBody<"createLabel">) {
		return this.call("createLabel", { params: mb(mailbox), body: input });
	}
	update(mailbox: string, labelId: string, input: RequestBody<"updateLabel">) {
		return this.call("updateLabel", { params: mb(mailbox, { labelId }), body: input });
	}
	delete(mailbox: string, labelId: string) {
		return this.call("deleteLabel", { params: mb(mailbox, { labelId }) });
	}
	/** One page of mail with this label. */
	emails(mailbox: string, labelId: string, query: QueryParams<"listLabelEmails"> = {}) {
		return this.call("listLabelEmails", { params: mb(mailbox, { labelId }), query });
	}
	forEmail(mailbox: string, emailId: string) {
		return this.call("listEmailLabels", { params: mb(mailbox, { id: emailId }) });
	}
	/** Replace a message's labels. */
	setForEmail(mailbox: string, emailId: string, labelIds: string[]) {
		return this.call("setEmailLabels", { params: mb(mailbox, { id: emailId }), body: { label_ids: labelIds } });
	}
	addToEmail(mailbox: string, emailId: string, labelId: string) {
		return this.call("addEmailLabel", { params: mb(mailbox, { id: emailId }), body: { label_id: labelId } });
	}
	removeFromEmail(mailbox: string, emailId: string, labelId: string) {
		return this.call("removeEmailLabel", { params: mb(mailbox, { id: emailId, labelId }) });
	}
}

export class SignaturesResource extends Resource {
	list(mailbox: string) {
		return this.call("listSignatures", { params: mb(mailbox) });
	}
	create(mailbox: string, input: RequestBody<"createSignature">) {
		return this.call("createSignature", { params: mb(mailbox), body: input });
	}
	getDefault(mailbox: string) {
		return this.call("getDefaultSignature", { params: mb(mailbox) });
	}
	update(mailbox: string, signatureId: string, input: RequestBody<"updateSignature">) {
		return this.call("updateSignature", { params: mb(mailbox, { signatureId }), body: input });
	}
	delete(mailbox: string, signatureId: string) {
		return this.call("deleteSignature", { params: mb(mailbox, { signatureId }) });
	}
}

export class SnoozeResource extends Resource {
	list(mailbox: string) {
		return this.call("listSnoozed", { params: mb(mailbox) });
	}
	/** Hide a message until `until` (ISO time) or for `delay_seconds`. */
	snooze(mailbox: string, emailId: string, input: RequestBody<"snoozeEmail">) {
		return this.call("snoozeEmail", { params: mb(mailbox, { id: emailId }), body: input });
	}
	unsnooze(mailbox: string, emailId: string) {
		return this.call("unsnoozeEmail", { params: mb(mailbox, { id: emailId }) });
	}
}

export class FollowupsResource extends Resource {
	list(mailbox: string, query: QueryParams<"listFollowups"> = {}) {
		return this.call("listFollowups", { params: mb(mailbox), query });
	}
	get(mailbox: string, emailId: string) {
		return this.call("getFollowup", { params: mb(mailbox, { id: emailId }) });
	}
	/** Remind me if nobody replies by `at` (or after `delay_seconds`). */
	set(mailbox: string, emailId: string, input: RequestBody<"setFollowup">, opts: CallOptions = {}) {
		return this.call("setFollowup", { params: mb(mailbox, { id: emailId }), body: input, opts });
	}
	delete(mailbox: string, emailId: string) {
		return this.call("deleteFollowup", { params: mb(mailbox, { id: emailId }) });
	}
	cancel(mailbox: string, emailId: string, opts: CallOptions = {}) {
		return this.call("cancelFollowup", { params: mb(mailbox, { id: emailId }), opts });
	}
}

export class CalendarResource extends Resource {
	list(mailbox: string) {
		return this.call("listCalendars", { params: mb(mailbox) });
	}
	create(mailbox: string, input: RequestBody<"createCalendar">) {
		return this.call("createCalendar", { params: mb(mailbox), body: input });
	}
	update(mailbox: string, calendarId: string, input: RequestBody<"updateCalendar">) {
		return this.call("updateCalendar", { params: mb(mailbox, { calendarId }), body: input });
	}
	delete(mailbox: string, calendarId: string) {
		return this.call("deleteCalendar", { params: mb(mailbox, { calendarId }) });
	}
	/** Occurrences between `from` and `to`, recurring events expanded. */
	events(mailbox: string, query: QueryParams<"listEvents"> = {}) {
		return this.call("listEvents", { params: mb(mailbox), query });
	}
	createEvent(mailbox: string, input: RequestBody<"createEvent">) {
		return this.call("createEvent", { params: mb(mailbox), body: input });
	}
	getEvent(mailbox: string, eventId: string) {
		return this.call("getEvent", { params: mb(mailbox, { eventId }) });
	}
	updateEvent(mailbox: string, eventId: string, input: RequestBody<"updateEvent">) {
		return this.call("updateEvent", { params: mb(mailbox, { eventId }), body: input });
	}
	deleteEvent(mailbox: string, eventId: string) {
		return this.call("deleteEvent", { params: mb(mailbox, { eventId }) });
	}
	/** Mail the attendees a METHOD:REQUEST, or a cancellation with `cancel: true`. */
	sendInvitations(mailbox: string, eventId: string, input: RequestBody<"sendEventInvitations"> = {}) {
		return this.call("sendEventInvitations", { params: mb(mailbox, { eventId }), body: input });
	}
	/** The answer this mailbox gave the invitation in a message, or status null. */
	invitationAnswer(mailbox: string, emailId: string) {
		return this.call("getInvitationAnswer", { params: mb(mailbox, { id: emailId }) });
	}
	/** Answer the invitation in a message (needs a signed-in session, not a token). */
	rsvp(mailbox: string, emailId: string, input: RequestBody<"rsvpInvitation">) {
		return this.call("rsvpInvitation", { params: mb(mailbox, { id: emailId }), body: input });
	}
}

export class ContactsResource extends Resource {
	addressBooks(mailbox: string) {
		return this.call("listAddressBooks", { params: mb(mailbox) });
	}
	list(mailbox: string, query: QueryParams<"listContacts"> = {}) {
		return this.call("listContacts", { params: mb(mailbox), query });
	}
	create(mailbox: string, input: RequestBody<"createContact">) {
		return this.call("createContact", { params: mb(mailbox), body: input });
	}
	get(mailbox: string, contactId: string) {
		return this.call("getContact", { params: mb(mailbox, { contactId }) });
	}
	update(mailbox: string, contactId: string, input: RequestBody<"updateContact">) {
		return this.call("updateContact", { params: mb(mailbox, { contactId }), body: input });
	}
	delete(mailbox: string, contactId: string) {
		return this.call("deleteContact", { params: mb(mailbox, { contactId }) });
	}
	/** The deployment's mailboxes and group addresses. */
	directory(mailbox: string, query: QueryParams<"searchDirectory"> = {}) {
		return this.call("searchDirectory", { params: mb(mailbox), query });
	}
	/** Contacts, then directory entries, matching what was typed. */
	suggest(mailbox: string, query: QueryParams<"suggestRecipients"> = {}) {
		return this.call("suggestRecipients", { params: mb(mailbox), query });
	}
}

export class TriageResource extends Resource {
	labelPrompts(mailbox: string) {
		return this.call("listLabelPrompts", { params: mb(mailbox) });
	}
	setLabelPrompt(mailbox: string, labelId: string, input: RequestBody<"setLabelPrompt">) {
		return this.call("setLabelPrompt", { params: mb(mailbox, { labelId }), body: input });
	}
	setPreset(mailbox: string, key: string, input: RequestBody<"setTriagePreset">) {
		return this.call("setTriagePreset", { params: mb(mailbox, { key }), body: input });
	}
	/** Classify recent unlabelled mail. */
	backfill(mailbox: string, input: RequestBody<"backfillTriage"> = {}) {
		return this.call("backfillTriage", { params: mb(mailbox), body: input });
	}
	inboxTabs(mailbox: string) {
		return this.call("listInboxTabs", { params: mb(mailbox) });
	}
}

export class ScreenerResource extends Resource {
	list(mailbox: string, query: QueryParams<"listScreener"> = {}) {
		return this.call("listScreener", { params: mb(mailbox), query });
	}
	/** Let a first-time sender in, or screen them out. */
	screen(mailbox: string, sender: string, input: RequestBody<"screenSender">, opts: CallOptions = {}) {
		return this.call("screenSender", { params: mb(mailbox, { sender }), body: input, opts });
	}
}

/** A scheduled send body; `from` defaults to the mailbox address. */
export type ScheduleInput = Omit<RequestBody<"scheduleSend">, "from"> & { from?: RequestBody<"scheduleSend">["from"] };

export class ScheduledSendsResource extends Resource {
	list(mailbox: string) {
		return this.call("listScheduledSends", { params: mb(mailbox) });
	}
	/**
	 * Queue a send for `send_at` or after `delay_seconds`. May come back as
	 * `PendingApproval` (check with `isPendingApproval`). Not retried on 5xx.
	 */
	schedule(mailbox: string, input: ScheduleInput, opts: CallOptions = {}) {
		return this.call("scheduleSend", { params: mb(mailbox), body: { ...input, from: input.from ?? mailbox }, opts });
	}
	cancel(mailbox: string, emailId: string) {
		return this.call("cancelScheduledSend", { params: mb(mailbox, { emailId }) });
	}
	/** Send a queued message now. Not retried on 5xx. */
	sendNow(mailbox: string, emailId: string, opts: CallOptions = {}) {
		return this.call("sendScheduledNow", { params: mb(mailbox, { emailId }), opts });
	}
}

export class SendersResource extends Resource {
	blocked(mailbox: string) {
		return this.call("listBlockedSenders", { params: mb(mailbox) });
	}
	block(mailbox: string, input: RequestBody<"blockSender">) {
		return this.call("blockSender", { params: mb(mailbox), body: input });
	}
	unblock(mailbox: string, blockId: string) {
		return this.call("unblockSender", { params: mb(mailbox, { blockId }) });
	}
	allowed(mailbox: string) {
		return this.call("listAllowedSenders", { params: mb(mailbox) });
	}
	allow(mailbox: string, input: RequestBody<"allowSender">) {
		return this.call("allowSender", { params: mb(mailbox), body: input });
	}
	removeAllowed(mailbox: string, allowId: string) {
		return this.call("removeAllowedSender", { params: mb(mailbox, { allowId }) });
	}
}

export class RulesResource extends Resource {
	list(mailbox: string) {
		return this.call("listRules", { params: mb(mailbox) });
	}
	create(mailbox: string, input: RequestBody<"createRule">) {
		return this.call("createRule", { params: mb(mailbox), body: input });
	}
	update(mailbox: string, ruleId: string, input: RequestBody<"updateRule">) {
		return this.call("updateRule", { params: mb(mailbox, { ruleId }), body: input });
	}
	delete(mailbox: string, ruleId: string) {
		return this.call("deleteRule", { params: mb(mailbox, { ruleId }) });
	}
	/** Set the evaluation order: every rule id, first to last. */
	reorder(mailbox: string, ids: string[]) {
		return this.call("reorderRules", { params: mb(mailbox), body: { ids } });
	}
	/** Try a rule on the newest stored mail without saving it. Nothing is changed or sent. */
	preview(mailbox: string, input: RequestBody<"previewRule">) {
		return this.call("previewRule", { params: mb(mailbox), body: input });
	}
	/** Why a saved rule does, or does not, match one stored message. */
	test(mailbox: string, ruleId: string, emailId: string) {
		return this.call("testRule", { params: mb(mailbox, { ruleId }), body: { email_id: emailId } });
	}
	/** Messages the rule matched lately, newest first. */
	runs(mailbox: string, ruleId: string, opts: { limit?: number } = {}) {
		return this.call("listRuleRuns", {
			params: mb(mailbox, { ruleId }),
			query: { limit: opts.limit === undefined ? undefined : String(opts.limit) },
		});
	}
}

/** Installable integrations: which adapters the deployment offers, and installing them (administrators). */
export class AdaptersResource extends Resource {
	list() {
		return this.call("listAdapters", {});
	}
	install(type: string) {
		return this.call("installAdapter", { params: { type } });
	}
	/** Also deletes every connection made with it. */
	remove(type: string) {
		return this.call("removeAdapter", { params: { type } });
	}
}

/**
 * Connections: configured destinations (a Discord channel, say) that rules
 * notify with `notify:<id>`, and ticket connections (a GitHub repository's
 * issues) that rules open tickets in with `create_ticket:<id>`.
 */
export class ConnectionsResource extends Resource {
	list(opts: { adapter?: string; mailbox?: string } = {}) {
		return this.call("listConnections", { query: { adapter: opts.adapter, mailbox: opts.mailbox } });
	}
	/** `secret` is the adapter's credential (for Discord, the channel webhook URL); it is never returned. */
	create(input: RequestBody<"createConnection">) {
		return this.call("createConnection", { body: input });
	}
	get(id: string) {
		return this.call("getConnection", { params: { id } });
	}
	update(id: string, input: RequestBody<"updateConnection">) {
		return this.call("updateConnection", { params: { id }, body: input });
	}
	delete(id: string) {
		return this.call("deleteConnection", { params: { id } });
	}
	/** Send a sample notification now (a ticket connection: check the token and repository, opening nothing). */
	test(id: string) {
		return this.call("testConnection", { params: { id } });
	}
	deliveries(id: string, opts: { limit?: number } = {}) {
		return this.call("listConnectionDeliveries", {
			params: { id },
			query: { limit: opts.limit === undefined ? undefined : String(opts.limit) },
		});
	}
	retry(id: string, deliveryId: string) {
		return this.call("retryConnectionDelivery", { params: { id, deliveryId } });
	}
	/** Ticket connections (GitHub Issues): recent tickets, newest first. */
	tickets(id: string, opts: { limit?: number } = {}) {
		return this.call("listConnectionTickets", {
			params: { id },
			query: { limit: opts.limit === undefined ? undefined : String(opts.limit) },
		});
	}
	/** Try a failed ticket again now; it looks for the issue first, unless its `lastError` says to check the repository by hand. */
	retryTicket(id: string, ticketId: string) {
		return this.call("retryConnectionTicket", { params: { id, ticketId } });
	}
	adopt(id: string) {
		return this.call("adoptConnection", { params: { id } });
	}
	/**
	 * Telegram: list the chats that messaged the bot lately, or pair one by
	 * `chatId` (from that list). Nothing is sent until a chat is paired.
	 */
	pair(id: string, chatId?: string) {
		return this.call("pairConnection", { params: { id }, body: chatId ? { chatId } : {} });
	}
}

/** Addresses a mailbox may forward to. Each confirms from its own inbox first. */
export class ForwardAddressesResource extends Resource {
	list(mailbox: string) {
		return this.call("listForwardAddresses", { params: mb(mailbox) });
	}
	/** Emails the address a confirmation link; forwarding to it starts once it is confirmed. Tokens need `forwarding:manage`. */
	add(mailbox: string, address: string) {
		return this.call("addForwardAddress", { params: mb(mailbox), body: { address } });
	}
	remove(mailbox: string, address: string) {
		return this.call("removeForwardAddress", { params: mb(mailbox, { address }) });
	}
}

export class ImportsResource extends Resource {
	list(mailbox: string) {
		return this.call("listImports", { params: mb(mailbox) });
	}
	/** Start an upload import (mbox, zip, eml) or an IMAP import. */
	create(mailbox: string, input: RequestBody<"createImport">, opts: CallOptions = {}) {
		return this.call("createImport", { params: mb(mailbox), body: input, opts });
	}
	get(mailbox: string, importId: string) {
		return this.call("getImport", { params: mb(mailbox, { id: importId }) });
	}
	/**
	 * Upload part `part` (from 1). Every part but the last is exactly
	 * `upload.part_size` bytes; re-sending a part replaces it.
	 */
	uploadPart(mailbox: string, importId: string, part: number, bytes: Uint8Array | ArrayBuffer | Blob) {
		return this.call("uploadImportPart", { params: mb(mailbox, { id: importId, part: String(part) }), rawBody: bytes });
	}
	complete(mailbox: string, importId: string) {
		return this.call("completeImport", { params: mb(mailbox, { id: importId }) });
	}
	pause(mailbox: string, importId: string) {
		return this.call("pauseImport", { params: mb(mailbox, { id: importId }) });
	}
	resume(mailbox: string, importId: string) {
		return this.call("resumeImport", { params: mb(mailbox, { id: importId }) });
	}
	cancel(mailbox: string, importId: string) {
		return this.call("cancelImport", { params: mb(mailbox, { id: importId }) });
	}
}

// ── Instance-wide ───────────────────────────────────────────────────

export class ProductsResource extends Resource {
	list() {
		return this.call("listProducts");
	}
	create(input: RequestBody<"createProduct">) {
		return this.call("createProduct", { body: input });
	}
	/** The product a sending address belongs to. */
	resolve(from: string) {
		return this.call("resolveProduct", { query: { from } });
	}
	get(id: string) {
		return this.call("getProduct", { params: { id } });
	}
	update(id: string, input: RequestBody<"updateProduct">) {
		return this.call("updateProduct", { params: { id }, body: input });
	}
	delete(id: string) {
		return this.call("deleteProduct", { params: { id } });
	}
	putLogo(id: string, input: RequestBody<"putProductLogo">) {
		return this.call("putProductLogo", { params: { id }, body: input });
	}
	deleteLogo(id: string) {
		return this.call("deleteProductLogo", { params: { id } });
	}
	refreshKnowledge(id: string) {
		return this.call("refreshProductKnowledge", { params: { id } });
	}
}

export class PeopleResource extends Resource {
	list(query: QueryParams<"listPeople"> = {}) {
		return this.call("listPeople", { query });
	}
	emails(person: string, query: QueryParams<"listPersonEmails"> = {}) {
		return this.call("listPersonEmails", { params: { person }, query });
	}
}

export class AnalyticsResource extends Resource {
	get(query: QueryParams<"getAnalytics"> = {}) {
		return this.call("getAnalytics", { query });
	}
	sent(query: QueryParams<"getSentAnalytics"> = {}) {
		return this.call("getSentAnalytics", { query });
	}
	overview(query: QueryParams<"getAnalyticsOverview"> = {}) {
		return this.call("getAnalyticsOverview", { query });
	}
	engagement(query: QueryParams<"getAnalyticsEngagement"> = {}) {
		return this.call("getAnalyticsEngagement", { query });
	}
	inbound(query: QueryParams<"getAnalyticsInbound"> = {}) {
		return this.call("getAnalyticsInbound", { query });
	}
	dmarc(query: QueryParams<"getAnalyticsDmarc"> = {}) {
		return this.call("getAnalyticsDmarc", { query });
	}
}

export class TemplatesResource extends Resource {
	list() {
		return this.call("listTemplates");
	}
	create(input: RequestBody<"createTemplate">) {
		return this.call("createTemplate", { body: input });
	}
	get(slug: string) {
		return this.call("getTemplate", { params: { slug } });
	}
	update(slug: string, input: RequestBody<"updateTemplate">) {
		return this.call("updateTemplate", { params: { slug }, body: input });
	}
	delete(slug: string) {
		return this.call("deleteTemplate", { params: { slug } });
	}
	/**
	 * Send a template to up to many recipients from `mailbox`. May come back
	 * as `PendingApproval`. Not retried on 5xx.
	 */
	send(mailbox: string, input: RequestBody<"sendTemplate">, opts: CallOptions = {}) {
		return this.call("sendTemplate", { params: mb(mailbox), body: input, opts });
	}
}

export class SequencesResource extends Resource {
	list() {
		return this.call("listSequences");
	}
	create(input: RequestBody<"createSequence">) {
		return this.call("createSequence", { body: input });
	}
	get(id: string) {
		return this.call("getSequence", { params: { id } });
	}
	update(id: string, input: RequestBody<"updateSequence">) {
		return this.call("updateSequence", { params: { id }, body: input });
	}
	delete(id: string) {
		return this.call("deleteSequence", { params: { id } });
	}
	enrollments(id: string) {
		return this.call("listSequenceEnrollments", { params: { id } });
	}
	/** Enroll a person. May come back as `PendingApproval`. Not retried on 5xx. */
	enroll(id: string, input: RequestBody<"enrollInSequence">, opts: CallOptions = {}) {
		return this.call("enrollInSequence", { params: { id }, body: input, opts });
	}
	personEnrollment(personId: string) {
		return this.call("getPersonEnrollment", { params: { personId } });
	}
	cancelEnrollment(enrollmentId: string) {
		return this.call("cancelEnrollment", { params: { enrollmentId } });
	}
}

export class SuppressionsResource extends Resource {
	list(query: QueryParams<"listSuppressions"> = {}) {
		return this.call("listSuppressions", { query });
	}
	/** One entry, or `{ entries: [...] }` (up to 1000). */
	add(input: RequestBody<"addSuppressions">, opts: CallOptions = {}) {
		return this.call("addSuppressions", { body: input, opts });
	}
	import(input: RequestBody<"importSuppressions">) {
		return this.call("importSuppressions", { body: input });
	}
	/** Which of these addresses would be dropped from a send. */
	check(input: RequestBody<"checkSuppressions">) {
		return this.call("checkSuppressions", { body: input });
	}
	delete(id: string) {
		return this.call("deleteSuppression", { params: { id } });
	}
}

export class SendingHealthResource extends Resource {
	list() {
		return this.call("listSendingHealth");
	}
	evaluate() {
		return this.call("evaluateSendingHealth");
	}
	/** Admin. Lift the spam-rate breaker for a domain. */
	resume(domain: string) {
		return this.call("resumeBulkSending", { params: { domain } });
	}
	pause(domain: string, input: RequestBody<"pauseBulkSending"> = {}) {
		return this.call("pauseBulkSending", { params: { domain }, body: input });
	}
	limits(mailbox: string) {
		return this.call("getSendLimits", { params: mb(mailbox) });
	}
	updateLimits(mailbox: string, input: RequestBody<"updateSendLimits">) {
		return this.call("updateSendLimits", { params: mb(mailbox), body: input });
	}
}

export class UsageResource extends Resource {
	get(query: QueryParams<"getUsage"> = {}) {
		return this.call("getUsage", { query });
	}
	updateBudget(input: RequestBody<"updateUsageBudget">) {
		return this.call("updateUsageBudget", { body: input });
	}
}

/** Group addresses: mail to one is delivered into each member mailbox (admin). */
export class GroupsResource extends Resource {
	list() {
		return this.call("listGroups");
	}
	/** Create or replace a group. Members must be mailboxes on the deployment. */
	put(address: string, input: RequestBody<"putGroup">) {
		return this.call("putGroup", { params: { address }, body: input });
	}
	delete(address: string) {
		return this.call("deleteGroup", { params: { address } });
	}
}

export class DomainsResource extends Resource {
	list() {
		return this.call("listDomains");
	}
	create(input: RequestBody<"createDomain">, opts: CallOptions = {}) {
		return this.call("createDomain", { body: input, opts });
	}
	get(id: string) {
		return this.call("getDomain", { params: { id } });
	}
	update(id: string, input: RequestBody<"updateDomain">) {
		return this.call("updateDomain", { params: { id }, body: input });
	}
	delete(id: string) {
		return this.call("deleteDomain", { params: { id } });
	}
	verify(id: string) {
		return this.call("verifyDomain", { params: { id } });
	}
	/** Create the DNS records and email routing for a domain on Cloudflare. */
	provision(id: string, input: RequestBody<"provisionDomain"> = {}) {
		return this.call("provisionDomain", { params: { id }, body: input });
	}
	/** The domain's sending provider (Cloudflare or Amazon SES). Never includes the secret. */
	getSending(id: string) {
		return this.call("getDomainSending", { params: { id } });
	}
	/** Choose the sending provider. Omit `secretAccessKey` to keep the stored one. */
	setSending(id: string, input: RequestBody<"setDomainSending">) {
		return this.call("setDomainSending", { params: { id }, body: input });
	}
	/** Send through Cloudflare again and forget the stored SES settings. */
	resetSending(id: string) {
		return this.call("resetDomainSending", { params: { id } });
	}
	/** Read-only SES check: sandbox, quota, identity and DKIM records. */
	testSending(id: string, input: RequestBody<"testDomainSending"> = {}) {
		return this.call("testDomainSending", { params: { id }, body: input });
	}
	/** The domain's own icon and colour, shown on its mailboxes inside the app. */
	updateLook(id: string, input: RequestBody<"updateDomainLook">) {
		return this.call("updateDomainLook", { params: { id }, body: input });
	}
	/** Upload the domain's picture (base64 PNG, JPEG, WebP or GIF, up to 256 KB). */
	putLookImage(id: string, input: RequestBody<"putDomainLookImage">) {
		return this.call("putDomainLookImage", { params: { id }, body: input });
	}
	/** Fetch the site's favicon and use it as the domain's picture. */
	fetchFavicon(id: string) {
		return this.call("fetchDomainFavicon", { params: { id } });
	}
	/** The uploaded picture or favicon (unread `Response`). */
	lookImage(id: string, version?: string) {
		return this.download("getDomainLookImage", { params: { id }, ...(version ? { query: { v: version } } : {}) });
	}
}
