/**
 * The OpenAPI 3.1 description of the `/api/v1` HTTP surface.
 *
 * Hand-written rather than generated: the routes validate with zod inline and
 * Hono keeps no schema metadata, so there is nothing to generate from. Drift is
 * caught by `test/openapi.test.ts`, which walks `app.routes` and fails when a
 * route is missing here or an operation here has no route.
 *
 * `x-token-scope` comes from `requiredTokenScope` (the guard that enforces it)
 * wherever that names a scope. Where the guard defers to the mailbox capability
 * gates (`"mailbox"`), the scope is the one that capability maps to, which is
 * what `authz.ts` intersects the token's scopes with.
 */

import type { MailboxCapability } from "./capabilities";
import { requiredTokenScope } from "./token-scope-guard";
import { TOKEN_SCOPES, type TokenScope } from "../../shared/token-scopes";
import { RULE_ACTION_TYPES, RULE_FIELDS, RULE_OPERATORS, RULE_TRIGGERS } from "../../shared/rules";
import { STABLE_ADAPTER_TYPES } from "../../shared/adapters";
import { WEBHOOK_EVENT_TYPES } from "../../shared/webhooks";
import { SENDER_KINDS, TRIAGE_PRESET_KEYS } from "../../shared/ai-triage";
import { AGENT_SEND_MODES } from "../../shared/agent-inboxes";
import { IDEMPOTENT_PATHS } from "./idempotency-routes";
import { MAILBOX_ICONS, MAILBOX_LOOK_KINDS } from "../../shared/mailbox-look";
import { AI_ROLES } from "../../shared/ai-providers";
import { CF_CAPABILITY_NAMES } from "../../shared/cf-connection";
import { PLAN_ITEM_KINDS } from "../../shared/cf-setup";
import { MARKDOWN_MAX_CHARS } from "../../shared/markdown-email";

// -- Minimal OpenAPI 3.1 types ----------------------------------------

export interface SchemaObject {
	$ref?: string;
	type?: string | string[];
	format?: string;
	description?: string;
	properties?: Record<string, SchemaObject>;
	required?: string[];
	items?: SchemaObject;
	additionalProperties?: boolean | SchemaObject;
	enum?: unknown[];
	const?: unknown;
	default?: unknown;
	oneOf?: SchemaObject[];
	anyOf?: SchemaObject[];
	allOf?: SchemaObject[];
	minimum?: number;
	maximum?: number;
	minLength?: number;
	maxLength?: number;
	minItems?: number;
	maxItems?: number;
	minProperties?: number;
	pattern?: string;
	contentEncoding?: string;
	contentMediaType?: string;
	/** Accepted in requests, never returned (secrets). */
	writeOnly?: boolean;
}

export interface ParameterObject {
	name: string;
	in: "path" | "query" | "header" | "cookie";
	required?: boolean;
	description?: string;
	schema: SchemaObject;
}

export interface MediaTypeObject {
	schema: SchemaObject;
}

export interface RequestBodyObject {
	required?: boolean;
	description?: string;
	content: Record<string, MediaTypeObject>;
}

export interface HeaderObject {
	description?: string;
	schema: SchemaObject;
}

export interface ResponseObject {
	description: string;
	headers?: Record<string, HeaderObject>;
	content?: Record<string, MediaTypeObject>;
}

export interface ReferenceObject {
	$ref: string;
}

export type SecurityRequirement = Record<string, string[]>;

export type ApiTokenScope = TokenScope | "any";

export interface OperationObject {
	operationId: string;
	tags: string[];
	summary: string;
	description?: string;
	parameters?: ParameterObject[];
	requestBody?: RequestBodyObject;
	responses: Record<string, ResponseObject | ReferenceObject>;
	security?: SecurityRequirement[];
	"x-token-scope": ApiTokenScope;
	/** Mailbox capabilities the path gate checks; any one of them suffices. */
	"x-mailbox-capability"?: MailboxCapability[];
}

export type HttpMethod = "get" | "post" | "put" | "patch" | "delete";

export type PathItemObject = Partial<Record<HttpMethod, OperationObject>>;

export interface SecuritySchemeObject {
	type: "http" | "apiKey" | "oauth2" | "openIdConnect" | "mutualTLS";
	scheme?: string;
	bearerFormat?: string;
	name?: string;
	in?: "query" | "header" | "cookie";
	description?: string;
}

export interface OpenApiDocument {
	openapi: "3.1.0";
	info: { title: string; version: string; description?: string };
	servers: { url: string; description?: string }[];
	security: SecurityRequirement[];
	tags: { name: string; description?: string }[];
	paths: Record<string, PathItemObject>;
	components: {
		schemas: Record<string, SchemaObject>;
		responses: Record<string, ResponseObject>;
		securitySchemes: Record<string, SecuritySchemeObject>;
	};
}

/** The values `x-token-scope` may take. */
export const API_TOKEN_SCOPE_VALUES: readonly ApiTokenScope[] = [...TOKEN_SCOPES, "any"];

// -- Schema helpers ---------------------------------------------------

const ref = (name: string): SchemaObject => ({ $ref: `#/components/schemas/${name}` });
const str = (extra: SchemaObject = {}): SchemaObject => ({ type: "string", ...extra });
const int = (extra: SchemaObject = {}): SchemaObject => ({ type: "integer", ...extra });
const num = (extra: SchemaObject = {}): SchemaObject => ({ type: "number", ...extra });
const bool = (extra: SchemaObject = {}): SchemaObject => ({ type: "boolean", ...extra });
const email = (extra: SchemaObject = {}): SchemaObject => str({ format: "email", ...extra });
const arr = (items: SchemaObject, extra: SchemaObject = {}): SchemaObject => ({
	type: "array",
	items,
	...extra,
});
const obj = (
	properties: Record<string, SchemaObject>,
	required?: string[],
	extra: SchemaObject = {},
): SchemaObject => ({
	type: "object",
	properties,
	...(required && required.length ? { required } : {}),
	...extra,
});
/** An object whose exact shape is not pinned; extra keys are expected. */
const loose = (properties: Record<string, SchemaObject> = {}, description?: string): SchemaObject => ({
	type: "object",
	...(description ? { description } : {}),
	properties,
	additionalProperties: true,
});
/** An enum needs null in its list as well: `type` and `enum` both have to accept it. */
const nullable = (s: SchemaObject): SchemaObject =>
	typeof s.type === "string"
		? { ...s, type: [s.type, "null"], ...(s.enum ? { enum: [...s.enum, null] } : {}) }
		: { anyOf: [s, { type: "null" }] };
const strEnum = (values: readonly string[], extra: SchemaObject = {}): SchemaObject =>
	str({ enum: [...values], ...extra });

const MAILBOX_ROLE_VALUES = ["viewer", "agent", "manager", "owner"];
const MAILBOX_CAPABILITY_VALUES: MailboxCapability[] = [
	"read",
	"sendAs",
	"sendOnBehalf",
	"delete",
	"deletePermanently",
	"organise",
	"draft",
	"manageRules",
	"manageSettings",
	"manageDelegates",
];
const BULK_ACTIONS = [
	"read",
	"unread",
	"star",
	"unstar",
	"delete",
	"delete_permanently",
	"restore",
	"move",
	"label",
	"unlabel",
];
const HEX_COLOR_PATTERN = "^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$";
const SLUG_PATTERN = "^[a-z0-9][a-z0-9-]*$";

// -- Component schemas ------------------------------------------------

const RecipientField: SchemaObject = {
	oneOf: [email(), arr(email(), { minItems: 1 })],
	description: "One address, or a non-empty list of addresses.",
};

const RuleCondition = obj(
	{
		field: strEnum([...RULE_FIELDS]),
		operator: strEnum([...RULE_OPERATORS]),
		value: str({ maxLength: 500, description: "Compared case-insensitively. Not used by is_true, is_false and exists. For size: bytes, or with k or mb (`500k`, `10mb`)." }),
		name: str({ maxLength: 100, description: "For `header` conditions: the header's name, such as `X-Priority`." }),
	},
	["field", "operator"],
);

/**
 * An adapter type. A plain string, not a list: a deployment may turn on
 * adapters that are not offered to everyone yet (preview ones), and the
 * document must not name those.
 */
const ADAPTER_TYPE = str({
	maxLength: 40,
	description: `The adapter, from GET /api/v1/adapters: ${STABLE_ADAPTER_TYPES.map((t) => `\`${t}\``).join(", ")}, or another this deployment offers.`,
});

const RuleAction = obj(
	{
		type: strEnum([...RULE_ACTION_TYPES]),
		value: str({
			maxLength: 254,
			description:
				"Folder id, label id, `high`/`low`, or an address. `forward` needs a confirmed forward address of this mailbox; `copy_to_mailbox` another mailbox here that you can read. `notify` and `create_ticket` take a connection id (`con_…`) that covers this mailbox: a chat connection for `notify`, a ticket connection (GitHub Issues) for `create_ticket`. `create_ticket` opens one ticket per conversation and adds replies as comments; it is for `received` and `reply_received` rules only, and it never acts on automated mail, list mail or mail from ticket systems (github.com, linear.app, atlassian.net, zendesk.com), whatever the rule's `unless` conditions say.",
		}),
	},
	["type"],
);

const SequenceStep = obj(
	{
		order: int({ minimum: 1 }),
		templateSlug: str({ minLength: 1, maxLength: 100, pattern: SLUG_PATTERN }),
		delayHours: num({ minimum: 0, maximum: 24 * 365, description: "Gap after the previous step." }),
	},
	["order", "templateSlug", "delayHours"],
);

const MailboxSettingsPatch: SchemaObject = obj(
	{
		fromName: str({ description: "Display name on outgoing mail." }),
		forwarding: obj({ enabled: bool(), email: email() }, undefined, { additionalProperties: false }),
		signature: obj({ enabled: bool(), text: str(), html: str() }, undefined, {
			additionalProperties: false,
		}),
		autoReply: obj(
			{
				enabled: bool(),
				subject: str(),
				message: str(),
				startsAt: nullable(str({ description: "Start of the auto-reply window." })),
				endsAt: nullable(str({ description: "End of the auto-reply window." })),
				knownSendersOnly: bool({ description: "Older form of `audience: known`." }),
				audience: strEnum(["everyone", "known", "internal"], {
					description: "Who gets the away message: everyone, people this mailbox has written to, or people at its own domain.",
				}),
				internalMessage: str({ description: "A different message for senders at the mailbox's own domain; empty uses `message`." }),
			},
			undefined,
			{ additionalProperties: false },
		),
		autoDraft: obj({ enabled: bool() }, undefined, { additionalProperties: false }),
		followups: obj(
			{
				default: strEnum(["off", "3d", "auto"], {
					description: "What a send with no `followup` field gets, and what the composer starts from.",
				}),
				draftNudge: bool({
					description: "Ask the agent to draft a short nudge when a reminder fires. Drafts only; never sends.",
				}),
			},
			undefined,
			{ additionalProperties: false },
		),
		triage: obj(
			{
				enabled: bool({ description: "AI auto-labels from label prompts, plus header heuristics." }),
				dailyAiCap: int({ minimum: 0, maximum: 5000, description: "Workers AI calls per UTC day for triage." }),
				screenerVerdict: bool({ description: "Ask the model what a screened sender looks like." }),
			},
			undefined,
			{ additionalProperties: false },
		),
		screener: strEnum(["off", "unknown_only"], {
			description: "unknown_only files mail from first-time senders into the screener folder.",
		}),
		agentSystemPrompt: str({ description: "Extra instructions for the mailbox agent." }),
	},
	undefined,
	{
		additionalProperties: false,
		description: "A partial settings update. Unknown keys are rejected.",
	},
);

const WebhookEvents = arr(strEnum(WEBHOOK_EVENT_TYPES), { minItems: 1 });
const AgentInbox = obj({
	address: email(),
	purpose: str(),
	display_name: nullable(str()),
	send_mode: strEnum(AGENT_SEND_MODES),
	allowed_recipients: nullable(arr(str({ description: "An address, or @domain for a whole domain." }))),
	token_id: nullable(str()),
	scopes: arr(strEnum(TOKEN_SCOPES)),
	webhook_id: nullable(str()),
	webhook_url: nullable(str()),
	created_by: nullable(str()),
	created_at: int({ description: "Unix ms." }),
	expires_at: nullable(int({ description: "Unix ms; null for no expiry." })),
	expired: bool(),
	expires_in_ms: nullable(int()),
});
const WebhookAttempt = obj({
	attempt: int(),
	statusCode: nullable(int()),
	durationMs: int(),
	error: nullable(str()),
	at: int({ description: "Unix ms." }),
});

const schemas: Record<string, SchemaObject> = {
	Webhook: obj({
		id: str(),
		name: str(),
		url: str({ format: "uri", description: "Public https:// endpoint." }),
		events: WebhookEvents,
		mailboxes: nullable(arr(email(), { description: "null means every mailbox (administrators only)." })),
		enabled: bool(),
		disabledReason: nullable(str({ description: "Set when the system switched the endpoint off: 410 Gone, or failures for at least three days." })),
		pausedReason: nullable(
			str({ description: "Set while nothing is sent because its owner lost settings access to a mailbox it covers. An administrator adopts it to resume." }),
		),
		pausedAt: nullable(int()),
		secretHint: str({ description: "Last four characters of the signing secret. The secret itself is returned only on create and rotate." }),
		createdBy: nullable(str({ description: "The account it runs on: its creator, or the administrator who adopted it." })),
		createdAt: int(),
		updatedAt: int(),
		consecutiveFailures: int(),
		lastSuccessAt: nullable(int()),
		lastFailureAt: nullable(int()),
		engine: strEnum(["legacy", "shard"], {
			description:
				"Which engine sends its deliveries: `shard`, its own queue (Durable Object), or `legacy`, the deployment's shared queue. See GET /api/v1/webhooks/engine.",
		}),
	}),
	WebhookEngine: obj(
		{
			target: strEnum(["shard", "legacy"], {
				description: "Where endpoints should run. `shard` (default): moved one at a time to their own queues. `legacy`: all back to the shared queue at once.",
			}),
			available: bool({ description: "Whether shards can be used here (the CONNECTORS Durable Object binding exists)." }),
			endpoints: obj({ legacy: int(), shard: int() }, ["legacy", "shard"]),
			pending: obj(
				{
					legacy: int({ description: "Deliveries waiting in the shared queue." }),
					shard: int({ description: "Deliveries waiting in endpoints' own queues, as they last reported." }),
				},
				["legacy", "shard"],
			),
			handingOver: int({ description: "Events accepted but not yet handed to an endpoint's own queue." }),
		},
		["target", "available", "endpoints", "pending", "handingOver"],
	),
	WebhookDelivery: obj({
		id: str(),
		endpointId: str(),
		eventId: str(),
		eventType: strEnum(WEBHOOK_EVENT_TYPES),
		mailbox: email(),
		status: strEnum(["pending", "retrying", "delivered", "failed"]),
		attempts: int(),
		nextAttemptAt: nullable(int()),
		lastStatusCode: nullable(int()),
		lastError: nullable(str()),
		lastDurationMs: nullable(int()),
		createdAt: int(),
		updatedAt: int(),
		test: bool(),
		attemptLog: arr(WebhookAttempt),
	}),
	Product: obj(
		{
			id: str(),
			name: str(),
			slug: str(),
			domains: arr(str()),
			aliases: arr(email()),
			displayName: nullable(str()),
			accentColor: nullable(str()),
			signatureHtml: nullable(str()),
			defaultTemplates: arr(str()),
			logoUrl: nullable(str({ description: "Public, versioned URL (/p/:id/logo)." })),
			logoMimeType: nullable(str()),
			agentPrompt: nullable(str({ description: "Administrators only." })),
			knowledgeText: nullable(str({ description: "Administrators only." })),
			knowledgeUrl: nullable(str({ description: "Administrators only." })),
			knowledgeFetchedAt: nullable(int({ description: "Administrators only. Epoch ms." })),
			createdAt: int(),
			updatedAt: int(),
		},
		["id", "name", "slug", "domains", "aliases"],
	),
	Domain: obj({
		id: str(),
		hostname: str({ description: "Lower-case domain name." }),
		displayName: str(),
		look: nullable({ ...ref("MailboxLook"), description: "The domain's own icon, colour and picture; fills in what its product doesn't set." }),
		zoneId: nullable(str({ description: "Cloudflare zone id (32 hex)." })),
		status: strEnum(["pending", "active", "error"]),
		routingStatus: nullable(str()),
		sendingStatus: nullable(str()),
		sendingSubdomainId: nullable(str()),
		dkim: nullable(loose({ selector: str(), name: str(), value: str() })),
		catchAllMailbox: nullable(email()),
		source: strEnum(["env", "api"], { description: "env: from DOMAINS/ZONES config; api: added at runtime." }),
		lastError: nullable(str()),
		createdAt: int(),
		updatedAt: int(),
		lastCheckedAt: nullable(int()),
		mailboxCount: int(),
	}),
	DnsRecordSpec: loose({ type: str(), name: str(), value: str(), priority: int(), purpose: str() }),
	SesTestResult: obj(
		{
			provider: strEnum(["ses"]),
			ok: bool({ description: "Sending is allowed and the optional test send (if asked for) was accepted." }),
			testedAt: int(),
			region: str(),
			sendingAllowed: bool({ description: "DKIM is SUCCESS with signing on, the identity is verified and sending is enabled." }),
			blockedReason: nullable(str()),
			warnings: arr(str(), { description: "Non-blocking problems: sandbox, SES open/click tracking on, missing event types." }),
			mailFrom: loose(
				{
					domain: nullable(str()),
					status: nullable(str()),
					records: arr(ref("DnsRecordSpec"), { description: "MX feedback-smtp.<region>.amazonses.com and SPF TXT on bounce-ses.<domain>." }),
					unverifiedEndpoint: bool(),
				},
				"Custom MAIL FROM records and status.",
			),
			configurationSet: loose(
				{ ok: bool(), name: str(), openTracking: bool(), clickTracking: bool(), code: str(), error: str() },
				"GetConfigurationSet result.",
			),
			sendTest: loose({ ok: bool(), to: str(), messageId: nullable(str()), code: str(), error: str() }, "The optional message to success@simulator.amazonses.com."),
			account: loose(
				{
					ok: bool(),
					sendingEnabled: bool(),
					productionAccess: bool(),
					sandbox: bool({ description: "In the SES sandbox: only verified recipients, low quota." }),
					enforcementStatus: nullable(str()),
					quota: loose({ max24HourSend: nullable(num()), maxSendRate: nullable(num()), sentLast24Hours: nullable(num()) }),
					code: str(),
					error: str(),
				},
				"GetAccount result, or {ok:false, code, error}.",
			),
			identity: loose(
				{
					ok: bool(),
					verifiedForSending: bool(),
					verificationStatus: nullable(str()),
					dkim: loose({
						status: nullable(str()),
						signingEnabled: bool(),
						tokens: arr(str()),
						signingHostedZone: nullable(str()),
						records: arr(ref("DnsRecordSpec"), { description: "Easy DKIM CNAMEs to publish." }),
					}),
					code: str(),
					error: str(),
				},
				"GetEmailIdentity result, or {ok:false, code, error}.",
			),
		},
		["ok", "testedAt", "region", "account", "identity"],
	),
	ResendTestResult: obj(
		{
			provider: strEnum(["resend"]),
			ok: bool(),
			testedAt: int(),
			sendingAllowed: bool({ description: "The domain is verified in Resend (or the key is sending-only and can't check)." }),
			blockedReason: nullable(str()),
			warnings: arr(str(), { description: "Non-blocking problems, e.g. Resend open/click tracking is on." }),
			fullAccess: bool({ description: "False for a sending_access key, which cannot read domains." }),
			domain: nullable(
				loose(
					{
						ok: bool(),
						id: str(),
						status: nullable(str()),
						region: nullable(str()),
						openTracking: bool(),
						clickTracking: bool(),
						records: arr(ref("DnsRecordSpec")),
						code: str(),
						error: str(),
					},
					"GET /domains/:id result, or {ok:false, code, error}; null for a sending-only key.",
				),
			),
			sendTest: loose({ ok: bool(), to: str(), messageId: nullable(str()), code: str(), error: str() }),
		},
		["provider", "ok", "testedAt", "sendingAllowed", "blockedReason", "warnings", "fullAccess", "domain"],
	),
	SendingTestResult: {
		oneOf: [ref("SesTestResult"), ref("ResendTestResult")],
		description: "A connection test: SES (provider absent or \"ses\") or Resend (provider \"resend\").",
	},
	DomainSending: obj(
		{
			domain: str(),
			provider: strEnum(["cloudflare", "ses", "resend"], { description: "Where mail from this domain is sent now." }),
			ses: nullable(
				obj({
					region: nullable(str()),
					accessKeyIdLast4: nullable(str({ description: "Last 4 characters of the access key ID." })),
					secretStored: bool({ description: "A secret access key is stored. It is never returned." }),
					configurationSet: nullable(str()),
					snsTopicArn: nullable(str({ description: "SNS topic SES publishes events to; other topics are refused." })),
				}),
			),
			resend: nullable(
				obj({
					apiKeyLast4: nullable(str()),
					apiKeyStored: bool({ description: "A Resend API key is stored. It is never returned." }),
					webhookSecretStored: bool({ description: "A webhook signing secret is stored. It is never returned." }),
				}),
			),
			webhook: nullable(
				obj(
					{
						provider: strEnum(["ses", "resend"]),
						path: str({ description: "/hooks/<provider>/<id>, called by AWS SNS or Resend." }),
						url: nullable(str()),
					},
					["provider", "path", "url"],
				),
			),
			lastEvent: nullable(loose({ type: str(), at: int(), subscription: str() }, "The last provider event the webhook accepted.")),
			updatedAt: nullable(int()),
			updatedBy: nullable(str()),
			lastTest: nullable(ref("SendingTestResult")),
			iamPolicy: nullable(loose({}, "Least-privilege IAM policy for this domain and region.")),
			blockedReason: nullable(
				str({ description: "PUT only: why the requested provider isn't active yet (run Test connection first)." }),
			),
		},
		["domain", "provider", "ses", "resend", "webhook", "lastEvent", "updatedAt", "updatedBy", "lastTest", "iamPolicy"],
	),
	CloudflareInfo: obj({
		configured: bool({ description: "Whether a Cloudflare token is available: CF_API_TOKEN, or the connection in Settings → Cloudflare connection." }),
		workerScriptName: str(),
	}),
	CloudflareCapability: obj(
		{
			name: strEnum(CF_CAPABILITY_NAMES),
			status: strEnum(["ok", "missing", "unknown"]),
			detail: str(),
		},
		["name", "status"],
	),
	CloudflareConnection: obj(
		{
			connected: bool(),
			state: strEnum(["none", "connected", "reconnect_required"], {
				description: "reconnect_required: a token is stored but no longer decrypts (AUTH_SECRET changed). Paste it again.",
			}),
			source: nullable(strEnum(["env", "connection"], { description: "env: the CF_API_TOKEN secret, which always wins." })),
			accountId: nullable(str()),
			accountName: nullable(str()),
			tokenKind: nullable(strEnum(["user", "account"])),
			last4: nullable(str({ description: "Last 4 characters of the token. The token itself is never returned." })),
			verifiedAt: nullable(int()),
			workerScriptName: str(),
			capabilities: arr(ref("CloudflareCapability")),
			templateUrl: str({ description: "Cloudflare dashboard link that prefills an account token with every permission this app uses." }),
		},
		["connected", "state", "source", "accountId", "accountName", "tokenKind", "last4", "verifiedAt", "workerScriptName", "capabilities", "templateUrl"],
	),
	Licence: obj(
		{
			status: strEnum(["off", "none", "trial", "trial_ended", "active", "grace", "expired", "invalid", "revoked"], {
				description:
					"trial: no licence yet and the 7-day free trial is running (not locked). trial_ended: the trial is over and no licence is active. none: no licence, and the licence server has not yet confirmed the trial. off: a development build with no licence (a deployed build never reports it). grace: the daily check-in has been failing and the token is past its expiry (not locked). none, trial_ended, expired, invalid and revoked lock the app.",
			}),
			locked: bool(),
			plan: nullable(str()),
			expiresAt: nullable(int({ description: "Unix seconds. When the current token lapses without a refresh. Licences are one-time; this is not a renewal date." })),
			lastRefreshAt: nullable(int()),
			failureCount: int(),
			graceDaysLeft: nullable(int({ description: "Days before a grace deployment locks. Null when it has no deadline (see lockAt)." })),
			lockAt: nullable(
				int({
					description:
						"Unix seconds. When the app locks if every check-in from now on fails. Null when it never does: a deployment that checks in with the default licence server keeps working however long that server is unreachable. Also null while the app is locked.",
				}),
			),
			trial: nullable(
				obj(
					{
						startedAt: int({ description: "Unix seconds." }),
						endsAt: int({ description: "Unix seconds. Without a licence the app locks from this moment." }),
						daysLeft: int({ description: "Whole days left, rounded up; 0 once it has ended." }),
					},
					["startedAt", "endsAt", "daysLeft"],
					{ description: "The deployment's free trial, as the licence server signed its dates. Null until the server has answered. Still present once a licence is active." },
				),
			),
			serverReason: nullable(str()),
			customerEmail: nullable(str()),
			instances: nullable(int()),
			planName: nullable(strEnum(["solo", "unlimited"], { description: "Solo covers one mail domain; Unlimited every domain. A licence from before plans reads as unlimited." })),
			maxDomains: nullable(int({ description: "Mail domains the plan covers; null is unlimited." })),
			maxDeployments: nullable(int({ description: "Deployments the licence runs at once." })),
			upgradeAvailable: bool({ description: "Solo → Unlimited can be bought from this deployment (POST /api/v1/licence/upgrade)." }),
			domains: obj(
				{
					configured: arr(str(), { description: "Configured mail domains, oldest first." }),
					notCovered: arr(str(), { description: "Past the plan's limit: they still receive mail but can't send." }),
				},
				["configured", "notCovered"],
				{ description: "Admins, on a plan with a domain limit." },
			),
			manageUrl: str(),
			deploymentId: str(),
			host: nullable(str()),
		},
		["status", "locked"],
	),
	CloudflareDnsRecordLite: obj(
		{
			id: str({ description: "Cloudflare record id, when the record exists." }),
			type: str({ description: "DNS type, or CATCH_ALL / WORKER for a routing rule or the catch-all target." }),
			name: str(),
			content: str(),
			priority: int(),
			ttl: int(),
		},
		["type", "name", "content"],
	),
	CloudflareRoutingRule: loose({ enabled: bool(), matchers: arr(loose()), actions: arr(loose()), name: str() }),
	CloudflareZoneDiscovery: obj(
		{
			zoneId: str(),
			name: str(),
			status: str({ description: "Cloudflare zone status; only `active` zones can be set up." }),
			plan: str(),
			nameServers: arr(str()),
			managed: bool({ description: "Already a domain in this app." }),
			envDomain: bool({ description: "From DOMAINS/ZONES: live, so every change needs a confirm." }),
			detail: strEnum(["list", "summary", "full"], { description: "How much was read: list (name only), summary (apex MX/SPF + routing), full." }),
			routing: nullable(obj({ enabled: bool(), status: str() }, ["enabled", "status"])),
			catchAll: nullable(ref("CloudflareRoutingRule")),
			catchAllToUs: bool(),
			sending: arr(obj({ tag: str(), name: str(), enabled: bool() }, ["tag", "name", "enabled"])),
			sendingPlanError: str(),
			sendingError: str(),
			dns: obj(
				{
					mx: arr(ref("CloudflareDnsRecordLite")),
					spf: arr(ref("CloudflareDnsRecordLite")),
					dmarc: arr(ref("CloudflareDnsRecordLite")),
					tlsRpt: arr(ref("CloudflareDnsRecordLite")),
					mtaSts: arr(ref("CloudflareDnsRecordLite")),
				},
				["mx", "spf", "dmarc", "tlsRpt", "mtaSts"],
			),
			mxProvider: strEnum(["cloudflare", "google", "microsoft", "zoho", "other", "none"]),
			spfLookups: nullable(int({ description: "DNS lookups the single apex SPF record needs; null when not counted." })),
			denied: arr(strEnum(CF_CAPABILITY_NAMES), { description: "Capabilities a call on this zone was refused for." }),
			error: str(),
		},
		["zoneId", "name", "status", "managed", "envDomain", "detail", "routing", "catchAll", "catchAllToUs", "sending", "dns", "mxProvider", "spfLookups", "denied"],
	),
	CloudflareWorkerDiscovery: obj(
		{
			configured: str(),
			source: strEnum(["env", "connection", "default"]),
			found: nullable(bool()),
			mailboxScripts: nullable(arr(str())),
			canPersist: bool(),
		},
		["configured", "source", "found", "mailboxScripts", "canPersist"],
	),
	CloudflareVectorizeDiscovery: obj(
		{
			indexName: str(),
			index: strEnum(["present", "missing", "unknown"]),
			metadataIndex: strEnum(["present", "missing", "unknown"]),
		},
		["indexName", "index", "metadataIndex"],
	),
	CloudflareDiscovery: obj(
		{
			accountId: nullable(str()),
			tokenSource: strEnum(["env", "connection"]),
			zones: arr(ref("CloudflareZoneDiscovery")),
			zoneCount: int(),
			truncated: bool(),
			worker: ref("CloudflareWorkerDiscovery"),
			vectorize: ref("CloudflareVectorizeDiscovery"),
			missingCapabilities: arr(strEnum(CF_CAPABILITY_NAMES)),
			errors: arr(str()),
			discoveredAt: int(),
			cached: bool(),
		},
		["accountId", "tokenSource", "zones", "zoneCount", "truncated", "worker", "vectorize", "missingCapabilities", "errors", "discoveredAt", "cached"],
	),
	CloudflarePlanItem: obj(
		{
			id: str({ description: "Stable: `${zoneId}:${kind}`, `account:${kind}` or `account:token_permission:${capability}`." }),
			zoneId: nullable(str()),
			hostname: nullable(str()),
			kind: strEnum(PLAN_ITEM_KINDS),
			tier: strEnum(["auto", "confirm", "manual", "done"], {
				description: "auto: additive, applied when sent. confirm: changes something the user has; needs `confirm: true`. manual: dashboard steps. done: already in place.",
			}),
			title: str(),
			detail: str(),
			before: arr(ref("CloudflareDnsRecordLite")),
			after: arr(ref("CloudflareDnsRecordLite")),
			manualSteps: arr(str()),
			dependsOn: arr(str()),
		},
		["id", "zoneId", "hostname", "kind", "tier", "title", "detail"],
	),
	CloudflarePlan: obj(
		{
			items: arr(ref("CloudflarePlanItem")),
			planHash: str({ description: "Send back with apply. Hash of each item's tier and `before` records." }),
			zones: arr(ref("CloudflareZoneDiscovery")),
			worker: ref("CloudflareWorkerDiscovery"),
			vectorize: ref("CloudflareVectorizeDiscovery"),
		},
		["items", "planHash", "zones", "worker", "vectorize"],
	),
	CloudflareApplyResult: obj(
		{
			ok: bool({ description: "Every item applied." }),
			results: arr(
				obj(
					{
						id: str(),
						status: strEnum(["ok", "skipped", "error"]),
						detail: str(),
						changeIds: arr(str({ description: "Change log ids this item wrote." })),
					},
					["id", "status", "detail"],
				),
			),
		},
		["ok", "results"],
	),
	CloudflareDnsChange: obj(
		{
			id: str(),
			zoneId: str(),
			zoneName: nullable(str()),
			recordType: str({ description: "DNS type, or catch_all." }),
			name: str(),
			action: strEnum(["create", "update", "delete"]),
			before: { description: "The exact record or rule before; null for a create." },
			after: { description: "The exact record or rule after; null for a delete." },
			planItem: nullable(str()),
			appliedAt: int(),
			appliedBy: nullable(str()),
			revertedAt: nullable(int()),
			revertedBy: nullable(str()),
		},
		["id", "zoneId", "zoneName", "recordType", "name", "action", "before", "after", "planItem", "appliedAt", "appliedBy", "revertedAt", "revertedBy"],
	),
	Error: obj({ error: str() }, ["error"]),
	ValidationError: obj(
		{
			error: str(),
			details: arr(obj({ path: str(), message: str() }, ["path", "message"])),
		},
		["error"],
		{ description: "Returned when a request body fails validation." },
	),
	Status: obj({ status: str() }, ["status"]),
	Success: obj({ success: bool() }, ["success"]),
	Affected: obj({ affected: int() }, ["affected"]),
	Attachment: obj(
		{
			id: str(),
			filename: str(),
			mimetype: str(),
			size: int(),
			content_id: str(),
			disposition: str(),
			blocked: { type: ["boolean", "integer"], description: "Refused at delivery; no blob stored." },
			url: str({ description: "Only for an image the body shows with `cid:`: a signed path that serves it without a session, for the web app's sandboxed message frame. Expires within two days." }),
		},
		["id", "filename", "mimetype", "size"],
	),
	AttachmentPayload: obj(
		{
			content: str({ contentEncoding: "base64", description: "Base64 file contents." }),
			filename: str({ description: "Executable and other blocked types are refused with 400." }),
			type: str({ description: "MIME type." }),
			disposition: strEnum(["attachment", "inline"]),
			contentId: str(),
		},
		["content", "filename", "type", "disposition"],
	),
	Email: {
		...loose(
			{
				id: str(),
				thread_id: nullable(str()),
				folder_id: nullable(str()),
				subject: str(),
				sender: str(),
				recipient: str(),
				cc: str(),
				bcc: str(),
				date: str({ format: "date-time" }),
				read: bool(),
				starred: bool(),
				body: nullable(str()),
				snippet: nullable(str()),
				summary_line: str({
					maxLength: 120,
					description:
						"AI one-line summary of the conversation, on list rows when generated. Plain text; never for Spam or Trash.",
				}),
				summary_status: strEnum(["blocked", "skipped"], {
					description: 'Present when summary_line is not a normal summary ("blocked": injection guard tripped).',
				}),
				in_reply_to: nullable(str()),
				message_id: nullable(str()),
				priority: nullable(strEnum(["high", "low"])),
				snoozed_until: nullable(str()),
				delivery_status: nullable(strEnum(["queued", "sent", "delivered", "failed", "bounced"])),
				// Engagement cache for mail this mailbox sent. "Opened" means the
				// tracking image loaded, which privacy proxies can trigger; it is not
				// proof the message was read. One pixel is shared by every recipient
				// of a multi-recipient message, so these count the message.
				opened_at: nullable(str({ format: "date-time", description: "First recorded open." })),
				last_opened_at: nullable(str({ format: "date-time", description: "Latest recorded open." })),
				open_count: int(),
				open_proxy_count: int(),
				clicked_at: nullable(str({ format: "date-time", description: "First tracked link click." })),
				click_count: int(),
				attachments: arr(ref("Attachment")),
				has_attachment: bool(),
				thread_count: int(),
				thread_unread_count: int(),
			},
			"A message. List views omit the body and attachments; thread aggregates appear only in threaded lists.",
		),
		required: ["id", "subject", "sender", "recipient", "date", "read", "starred"],
	},
	EmailPage: obj({ emails: arr(ref("Email")), totalCount: int() }, ["emails", "totalCount"]),
	DeliveryEvent: obj(
		{
			id: int(),
			email_id: str(),
			recipient: nullable(str()),
			event_type: str(),
			source: str(),
			provider_message_id: nullable(str()),
			error_cause: nullable(str()),
			error_detail: nullable(str()),
			metadata: nullable(str({ description: "Raw JSON string." })),
			occurred_at: str(),
			created_at: str(),
		},
		["id", "email_id", "event_type", "source", "occurred_at"],
	),
	SendEmailRequest: obj(
		{
			to: RecipientField,
			cc: RecipientField,
			bcc: RecipientField,
			from: {
				oneOf: [email(), obj({ email: email(), name: str() }, ["email", "name"])],
				description: "Must be the mailbox address in the path.",
			},
			subject: str(),
			html: str(),
			text: str({ description: "The plain-text part. With `markdown`, defaults to the Markdown rendered as text." }),
			markdown: str({
				maxLength: MARKDOWN_MAX_CHARS,
				description:
					"The body as Markdown, rendered by the server into clean email HTML and a matching plain-text part. GitHub-flavoured Markdown with mail rules: a single line break stays a line break, `--` under a line is a signature dash (not a heading), indented text is a paragraph, `~` alone is not strikethrough, raw HTML is shown as text, links work for http, https and mailto, and images become links. A link or footnote definition is hidden only when a link or note in the message uses it; any other is shown as written. Up to 100,000 characters; a body with quotes and lists nested more than 32 deep, counted together, is sent as plain text.",
			}),
			attachments: arr(ref("AttachmentPayload")),
			in_reply_to: str(),
			references: arr(str()),
			thread_id: str(),
			transactional: bool({
				description:
					"false marks bulk mail: suppressed recipients are dropped (422 when no To is left) and a single-recipient send gets RFC 8058 List-Unsubscribe headers. Default transactional.",
			}),
			list: bool({ description: "Shorthand for transactional: false." }),
			track: bool({
				description:
					"false sends this message without open/click tracking. Omit to follow the mailbox setting; true cannot override a mailbox that has tracking off or a recipient who opted out.",
			}),
			followup: ref("FollowupRequest"),
		},
		["to", "from", "subject"],
		{ description: "At least one of `html`, `text` or `markdown` is required; `html` and `markdown` can't both be set (400)." },
	),
	TrackingSettings: obj(
		{
			openTracking: bool(),
			clickTracking: bool(),
			attachmentTracking: bool(),
			disclosureEnabled: bool({ description: "Append a short tracking disclosure line to tracked mail." }),
			disclosureText: nullable(str({ maxLength: 300, description: "Null means the default wording." })),
		},
		["openTracking", "clickTracking", "attachmentTracking", "disclosureEnabled", "disclosureText"],
	),
	RetentionPolicy: obj(
		{
			trackingEventsDays: int({ minimum: 1, maximum: 3650 }),
			deliveryEventsDays: int({ minimum: 1, maximum: 3650 }),
			agentChatDays: int({ minimum: 1, maximum: 3650 }),
			auditLogDays: int({ minimum: 365, maximum: 3650 }),
			trashDays: int({ minimum: 1, maximum: 365 }),
		},
		["trackingEventsDays", "deliveryEventsDays", "agentChatDays", "auditLogDays", "trashDays"],
	),
	PrivacySettings: obj(
		{
			controllerName: str(),
			controllerContact: str(),
			grievanceOfficerName: str(),
			grievanceOfficerEmail: str(),
			dataLocation: str(),
			additionalText: str(),
			trackingDefault: bool({ description: "Whether new mailboxes start with tracking on." }),
			senderPictures: obj(
				{
					enabled: bool({ description: "Master switch. Off shows initials and makes no lookups." }),
					brandLogos: bool({ description: "Brand logos from the sender's DNS (BIMI)." }),
					websiteIcons: bool({ description: "Website icons through Google's favicon service." }),
					gravatar: bool({ description: "The sender's own picture from Gravatar." }),
					generated: bool({ description: "A drawn face when nothing else exists." }),
				},
				["enabled", "brandLogos", "websiteIcons", "gravatar", "generated"],
			),
			retention: ref("RetentionPolicy"),
			updatedAt: int({ description: "Epoch ms; 0 when never saved." }),
		},
		["controllerName", "controllerContact", "grievanceOfficerName", "grievanceOfficerEmail", "dataLocation", "additionalText", "trackingDefault", "retention", "updatedAt"],
	),
	AccountExport: obj(
		{
			id: str(),
			status: strEnum(["pending", "running", "ready", "failed"]),
			size: nullable(int()),
			error: nullable(str()),
			createdAt: int(),
			completedAt: nullable(int()),
			expiresAt: int(),
			downloadUrl: nullable(str({ description: "Signed link, valid 24 h, for the signed-in owner only." })),
		},
		["id", "status", "createdAt", "expiresAt", "downloadUrl"],
	),
	FollowupRequest: obj(
		{
			mode: strEnum(["off", "manual", "auto"]),
			delay_seconds: int({
				minimum: 1,
				maximum: 90 * 24 * 60 * 60,
				description: "manual only: seconds after the message goes out (its send_at, for a queued send).",
			}),
			at: str({ format: "date-time", description: "manual only: an absolute time instead of delay_seconds." }),
		},
		["mode"],
		{
			additionalProperties: false,
			description:
				"Remind me if no reply. Omit to use the mailbox default (settings.followups.default). " +
				"auto runs a yes/no classifier on the message (quoted text stripped) and sets a 3-day reminder only " +
				"when it asks a question or requests an action; on classifier error no reminder is set. Set in the " +
				"background after the send is accepted, so it never fails a send.",
		},
	),
	ImportJob: obj(
		{
			id: str(),
			source: strEnum(["mbox", "zip", "eml", "imap"]),
			status: strEnum(["uploading", "queued", "running", "paused", "completed", "failed", "cancelled"]),
			label: str({ description: "Upload filename, or user@host for IMAP." }),
			created_at: str({ format: "date-time" }),
			updated_at: str({ format: "date-time" }),
			started_at: nullable(str({ format: "date-time" })),
			finished_at: nullable(str({ format: "date-time" })),
			size_bytes: nullable(int()),
			upload: nullable(
				obj(
					{ part_size: int(), parts_uploaded: int(), parts_total: int() },
					["part_size", "parts_uploaded", "parts_total"],
				),
			),
			counts: obj(
				{ imported: int(), duplicates: int(), failed: int(), skipped: int() },
				["imported", "duplicates", "failed", "skipped"],
			),
			progress: obj(
				{
					done: int(),
					total: nullable(int()),
					unit: strEnum(["bytes", "messages"]),
				},
				["done", "total", "unit"],
			),
			last_error: nullable(str()),
			imap: nullable(
				obj({
					host: str(),
					username: str(),
					folders_total: int(),
					folders_done: int(),
					current_folder: nullable(str()),
				}),
			),
		},
		["id", "source", "status", "label", "counts", "progress"],
		{
			description:
				"A mail import. Never carries a credential. `skipped` counts messages over 25 MB and empty entries; " +
				"`duplicates` counts messages the mailbox already held (by Message-ID, or content hash when there is none).",
		},
	),
	Calendar: obj(
		{
			id: str(),
			name: str(),
			description: str(),
			color: nullable(str({ pattern: "^#[0-9A-F]{6}$" })),
			timezone: str({ description: "IANA zone floating times and new events default to." }),
			isDefault: bool(),
			syncToken: int({ description: "Change counter, the same one CalDAV sync tokens carry." }),
			count: int(),
		},
		["id", "name", "timezone", "isDefault", "syncToken", "count"],
		{ description: "A calendar. Also served over CalDAV at /dav/calendars/<mailbox>/<id>/." },
	),
	CalendarEvent: obj(
		{
			id: str(),
			calendar_id: str(),
			uid: str({ description: "iCalendar UID." }),
			etag: str(),
			summary: str(),
			location: str(),
			description: str(),
			start: nullable(str({ format: "date-time" })),
			end: nullable(str({ format: "date-time", description: "End of the first occurrence." })),
			all_day: bool(),
			timezone: nullable(str()),
			rrule: nullable(str()),
			status: nullable(str()),
			organizer: nullable(obj({ email: str(), name: str() }, ["email"])),
			attendees: arr(obj({ email: str(), name: str(), partstat: str(), role: str(), rsvp: bool() }, ["email", "partstat"])),
			sequence: int(),
			updated_at: nullable(str({ format: "date-time" })),
			ics: str({ description: "The stored iCalendar object, the source of truth." }),
		},
		["id", "calendar_id", "uid", "etag", "summary", "start", "all_day", "attendees"],
	),
	CalendarOccurrence: obj(
		{
			event_id: str(),
			calendar_id: str(),
			start: str({ format: "date-time" }),
			end: str({ format: "date-time" }),
			all_day: bool({ description: "Dates only: start and end are UTC midnight of the dates." }),
			summary: str(),
			location: str(),
			status: nullable(str()),
			recurring: bool(),
			recurrence_id: str({ format: "date-time" }),
			modified: bool({ description: "This occurrence was changed on its own." }),
		},
		["event_id", "calendar_id", "start", "end", "all_day", "summary"],
	),
	AddressBook: obj(
		{ id: str(), name: str(), description: str(), isDefault: bool(), syncToken: int(), count: int() },
		["id", "name", "isDefault", "syncToken", "count"],
		{ description: "An address book. Also served over CardDAV at /dav/addressbooks/<mailbox>/<id>/." },
	),
	Contact: obj(
		{
			id: str(),
			book_id: str(),
			uid: str(),
			etag: str(),
			fn: str({ description: "Display name." }),
			given_name: str(),
			family_name: str(),
			org: str(),
			title: str(),
			emails: arr(obj({ value: str(), types: arr(str()), pref: bool() }, ["value"])),
			phones: arr(obj({ value: str(), types: arr(str()), pref: bool() }, ["value"])),
			note: str(),
			updated_at: nullable(str({ format: "date-time" })),
			vcard: str({ description: "The stored vCard, the source of truth. Only on single-contact answers." }),
		},
		["id", "book_id", "uid", "fn", "emails", "phones"],
	),
	DirectoryEntry: obj({ address: email(), name: str(), kind: strEnum(["mailbox", "group"]) }, ["address", "name", "kind"]),
	Followup: obj(
		{
			email_id: str({ description: "The outbound message being watched." }),
			thread_id: str(),
			followup_at: str({ format: "date-time", description: "When the thread returns to the Inbox if nobody replies." }),
			followup_mode: strEnum(["manual", "auto"]),
			status: strEnum(["pending", "fired", "replied", "cancelled", "done"], {
				description:
					"pending waits; fired has returned the thread to the Inbox with the Follow up label; replied, cancelled and done are closed.",
			}),
			duration_seconds: int({ description: "Kept so replying again yourself restarts the same clock." }),
			created_at: str(),
			fired_at: nullable(str()),
			resolved_at: nullable(str()),
			surfaced_email_id: nullable(str()),
			subject: nullable(str()),
			recipient: nullable(str()),
			sent_at: nullable(str()),
		},
		["email_id", "thread_id", "followup_at", "followup_mode", "status"],
	),
	SendAccepted: obj(
		{
			id: str(),
			status: str({ const: "sent" }),
			suppressed: arr(ref("SuppressedRecipient"), {
				description:
					"Recipients dropped by the pre-send gate: any suppression on a bulk send; a hard bounce or complaint on a transactional one.",
			}),
			suppression_warnings: arr(ref("SuppressedRecipient"), {
				description: "Transactional sends only: suppressed (unsubscribed, manual) recipients the message was still sent to.",
			}),
		},
		["id", "status"],
	),
	SuppressionInput: obj(
		{
			address: email(),
			scope: str({ description: 'Sending domain; omit or "global" for all.' }),
			reason: strEnum(["unsubscribed", "hard_bounce", "complaint", "manual"], { default: "manual" }),
		},
		["address"],
	),
	SuppressionAddResult: obj(
		{
			added: int(),
			existing: int(),
			items: arr(ref("Suppression")),
			errors: arr(obj({ index: int(), error: str() })),
		},
		["added", "existing"],
	),
	TemplateSendResult: obj(
		{
			sent: int(),
			suppressed: int(),
			failed: int(),
			results: arr(
				obj(
					{
						email: email(),
						status: strEnum(["sent", "suppressed", "failed"]),
						id: str(),
						reason: str(),
						error: str(),
					},
					["email", "status"],
				),
			),
		},
		["sent", "suppressed", "failed", "results"],
	),
	SuppressedRecipient: obj({ address: email(), reason: str(), scope: str() }, ["address", "reason", "scope"]),
	SendingDomainHealth: obj(
		{
			domain: str(),
			level: strEnum(["ok", "warning", "critical", "insufficient_volume"]),
			spam_rate: nullable(num({ description: "complaints / delivered over 7 days" })),
			complaints: int(),
			delivered: int(),
			source: nullable(strEnum(["local", "cloudflare", "local+cloudflare"])),
			provider_status: nullable(str({ description: "Cloudflare account reputation status" })),
			evaluated_at: nullable(int({ description: "Epoch ms" })),
			bulk_paused: bool(),
			paused_at: nullable(int()),
			paused_reason: nullable(str()),
			resumed_at: nullable(int()),
			resumed_by: nullable(str()),
			notified_level: nullable(str()),
		},
		["domain", "level", "bulk_paused"],
	),
	UsageBudget: obj(
		{
			ai_usd: nullable(num({ description: "Monthly Workers AI threshold in USD; null for none." })),
			email_usd: nullable(num({ description: "Monthly Email Service threshold in USD; null for none." })),
			updated_at: nullable(int()),
			updated_by: nullable(str()),
		},
		["ai_usd", "email_usd"],
	),
	Usage: loose(
		{
			window: loose({ month: str(), start: str(), end: str(), days_in_month: int(), elapsed_fraction: num() }),
			email: loose({
				source: strEnum(["cloudflare", "local"]),
				unit: strEnum(["recipients", "messages"]),
				included: int(),
				sent_mtd: int(),
				projected: int(),
				cost_mtd: num(),
				projected_cost: num(),
			}),
			ai: loose({
				by_feature: arr(obj({ feature: str(), label: str(), calls_mtd: int(), calls_today: int() })),
				by_provider: arr(
					obj({
						provider_id: str(),
						label: str(),
						calls_mtd: int(),
						calls_today: int(),
						input_tokens_mtd: nullable(int()),
						output_tokens_mtd: nullable(int()),
						cost_mtd_usd: nullable(num()),
					}),
				),
				by_role: arr(
					obj({
						role: str(),
						label: str(),
						provider_id: str(),
						calls_mtd: int(),
						calls_today: int(),
						input_tokens_mtd: nullable(int()),
						output_tokens_mtd: nullable(int()),
					}),
				),
				calls_mtd: int(),
				neurons: nullable(
					loose({
						neurons_mtd: num(),
						neurons_projected: num(),
						today: num(),
						cost_mtd: num(),
						projected_cost: num(),
						by_model: arr(obj({ model: str(), neurons: num(), requests: int() })),
					}),
				),
			}),
			r2: nullable(obj({ bucket: str(), bytes: int(), objects: int() })),
			durable_objects: nullable(obj({ requests_mtd: int(), projected: int(), included: int() })),
			quota: nullable(obj({ limit: int(), used: int(), unit: str(), resets_at: nullable(str()) })),
			mailboxes: arr(
				obj({
					email: email(),
					triage: obj({ enabled: bool(), daily_ai_cap: int(), calls_today: int() }),
					send_caps: nullable(obj({ hourly: int(), daily: int(), sent_last_hour: int(), sent_last_day: int(), default: bool() })),
				}),
			),
			budget: loose({
				ai_usd: nullable(num()),
				email_usd: nullable(num()),
				exceeded: bool(),
				alerts: arr(obj({ kind: strEnum(["ai", "email"]), projected_usd: num(), threshold_usd: num(), exceeded: bool() })),
			}),
			pricing: loose(),
			provider: loose({ configured: bool(), cached_at: str(), error: str(), sampled: bool() }),
		},
		"Month-to-date usage. Cloudflare-only parts (neurons, r2, durable_objects, quota) are null without CF_ANALYTICS_TOKEN.",
	),
	SendLimits: obj(
		{
			caps: obj({ hourly: int(), daily: int() }, ["hourly", "daily"]),
			default: bool({ description: "True when the caps are the defaults (20/hour, 100/day)." }),
			sent_last_hour: int(),
			sent_last_day: int(),
			maxima: obj({ hourly: int(), daily: int() }),
			editable: bool(),
			account_quota: nullable(
				obj({ limit: int(), used: int(), unit: str(), resets_at: nullable(str()) }, undefined, {
					description: "Cloudflare account sending quota (administrators only).",
				}),
			),
		},
		["caps", "sent_last_hour", "sent_last_day"],
	),
	Suppression: obj(
		{
			id: str(),
			address: email(),
			scope: str({ description: '"global" or a sending domain.' }),
			reason: strEnum(["unsubscribed", "hard_bounce", "complaint", "manual"]),
			source: str({ description: "What added it, e.g. unsubscribe-link:<mailbox>, dsn:<mailbox>, api:<user>." }),
			created_at: int({ description: "Epoch milliseconds." }),
		},
		["id", "address", "scope", "reason", "source", "created_at"],
	),
	Mailbox: obj(
		{
			id: str(),
			email: email(),
			name: str(),
			domain: str(),
			look: nullable(ref("MailboxLook")),
			settings: ref("MailboxSettings"),
		},
		["id", "email", "name"],
	),
	MailboxLook: obj(
		{
			name: nullable(str({ description: "Internal name. Never sent; the From name is settings.fromName." })),
			kind: strEnum([...MAILBOX_LOOK_KINDS], { description: "auto: an icon chosen from the address." }),
			icon: nullable(strEnum([...MAILBOX_ICONS])),
			text: nullable(str({ description: "One or two letters, or an emoji." })),
			color: nullable(str({ description: "Hex. Null: the domain's colour." })),
			imageUrl: nullable(str({ description: "Path of the uploaded picture; needs access to the mailbox." })),
		},
		["name", "kind", "icon", "text", "color", "imageUrl"],
	),
	MailboxSettings: loose(
		{
			fromName: str(),
			forwarding: loose(),
			signature: loose(),
			autoReply: loose(),
			autoDraft: loose(),
			agentSystemPrompt: str(),
		},
		"Resolved mailbox settings.",
	),
	MailboxSettingsPatch,
	Folder: obj({ id: str(), name: str(), unreadCount: int() }, ["id", "name"]),
	Label: obj(
		{
			id: str(),
			name: str(),
			color: str(),
			parent_id: nullable(str()),
			sort_order: int(),
			email_count: int(),
			unread_count: int(),
			prompt: nullable(str({ description: "Auto-label description. A label with a prompt is applied by AI triage." })),
			auto_archive: bool({ description: "Matches skip the Inbox." }),
			show_tab: bool({ description: "Shown as an inbox tab." }),
			move_to_folder: nullable(str({ description: "Folder matches are moved to, e.g. spam or sales-pitch." })),
		},
		["id", "name", "color"],
	),
	EmailLabel: obj(
		{
			id: str(),
			name: str(),
			color: str(),
			source: nullable(strEnum(["user", "rule", "heuristic", "ai"], { description: "Who applied it; null means a person." })),
		},
		["id", "name", "color"],
	),
	LabelPrompt: obj(
		{
			id: str(),
			name: str(),
			color: str(),
			prompt: nullable(str()),
			preset_key: nullable(str()),
			auto_archive: bool(),
			show_tab: bool(),
			move_to_folder: nullable(str({ description: "Folder matches are moved to (high-confidence answers, unknown senders only)." })),
		},
		["id", "name", "prompt", "auto_archive", "show_tab"],
	),
	TriagePreset: obj(
		{
			key: strEnum(TRIAGE_PRESET_KEYS),
			name: str(),
			prompt: str(),
			enabled: bool(),
			label_id: nullable(str()),
			auto_archive: bool(),
			show_tab: bool(),
			move_to_folder: nullable(str()),
			suggested_folder: nullable(str({ description: "Folder the preset moves matches to when first turned on." })),
		},
		["key", "name", "enabled"],
	),
	InboxTab: obj(
		{
			id: str({ description: "`primary` or a label id." }),
			name: str(),
			color: str(),
			query: str({ description: "Saved search; run it with GET /search?query=." }),
		},
		["id", "name", "query"],
	),
	ScreenerSender: obj(
		{
			sender: email(),
			sender_name: nullable(str()),
			count: int(),
			unread: int(),
			latest_date: str({ format: "date-time" }),
			latest_subject: nullable(str()),
			latest_id: str(),
			sender_kind: nullable(strEnum(SENDER_KINDS)),
			sender_confidence: nullable(strEnum(["high", "medium", "low"])),
			verdict: nullable(str({ description: 'AI pre-verdict, e.g. "Looks like cold sales (high)".' })),
		},
		["sender", "count", "latest_id"],
	),
	Signature: obj(
		{ id: str(), name: str(), body_html: str(), is_default: bool() },
		["id", "name", "body_html", "is_default"],
	),
	ScheduledSend: obj(
		{
			email_id: str(),
			send_at: str(),
			status: strEnum(["pending", "sending", "sent", "failed", "unconfirmed"], {
				description:
					"`unconfirmed`: the mail provider gave no clear answer, so it is not known whether the message was sent. It is not sent again automatically; a person decides in the app.",
			}),
			attempts: int(),
			last_error: nullable(str()),
			subject: nullable(str()),
			sender: str(),
			recipient: str(),
			cc: nullable(str()),
			bcc: nullable(str()),
			snippet: nullable(str()),
		},
		["email_id", "send_at", "status"],
	),
	SenderRule: obj(
		{
			id: str(),
			pattern: str({ description: 'Full address ("spam@example.com") or domain suffix ("@example.com").' }),
			reason: nullable(str()),
			created_at: str(),
		},
		["id", "pattern"],
	),
	RuleCondition,
	RuleAction,
	Rule: obj(
		{
			id: str(),
			name: str(),
			enabled: bool(),
			sort_order: int(),
			match_type: strEnum(["all", "any"]),
			conditions: arr(ref("RuleCondition")),
			actions: arr(ref("RuleAction")),
			stop_processing: bool(),
			trigger: strEnum([...RULE_TRIGGERS], { description: "`received`, or `reply_received`: only replies to mail this mailbox sent." }),
			unless: arr(ref("RuleCondition"), { description: "If any of these matches, the rule is skipped." }),
		},
		["id", "name", "enabled", "conditions", "actions"],
	),
	RuleOutcome: obj(
		{
			folder: str(),
			labelIds: arr(str()),
			markRead: bool(),
			star: bool(),
			priority: strEnum(["high", "low"]),
			muteThread: bool(),
			skipAutoDraft: bool(),
			jobs: arr(obj({ type: strEnum(["forward", "copy_to_mailbox"]), target: str(), ruleId: str() }, ["type", "target"])),
		},
		["labelIds", "jobs"],
	),
	RulePreview: obj(
		{
			scanned: int({ description: "Messages looked at, newest first." }),
			matches: arr(
				obj(
					{ emailId: str(), subject: str(), sender: str(), date: nullable(str()), outcome: ref("RuleOutcome") },
					["emailId", "subject", "sender", "outcome"],
				),
			),
		},
		["scanned", "matches"],
	),
	RuleTest: obj(
		{
			rule_id: str(),
			email_id: str(),
			matched: bool({ description: "Whether the rule, as saved, would act on this message (an off rule never does)." }),
			enabled: bool(),
			trigger: strEnum([...RULE_TRIGGERS]),
			match_type: strEnum(["all", "any"]),
			triggerMatched: bool(),
			conditions: arr(obj({ condition: ref("RuleCondition"), matched: bool() }, ["condition", "matched"])),
			unless: arr(obj({ condition: ref("RuleCondition"), matched: bool() }, ["condition", "matched"])),
			outcome: nullable(ref("RuleOutcome")),
		},
		["rule_id", "email_id", "matched", "enabled", "trigger", "match_type", "triggerMatched", "conditions", "unless", "outcome"],
	),
	RuleRun: obj(
		{ ruleId: str(), emailId: str(), subject: nullable(str()), sender: nullable(str()), actions: arr(str()), at: str() },
		["ruleId", "emailId", "actions", "at"],
	),
	Adapter: obj(
		{
			type: ADAPTER_TYPE,
			kind: strEnum(["notify", "ticket"], { description: "`notify` posts a message (rule action `notify`); `ticket` opens a ticket per conversation (rule action `create_ticket`)." }),
			label: str(),
			description: str(),
			secretLabel: str({ description: "What the credential is." }),
			secretHelp: str({ description: "Where to get it." }),
			needsPairing: bool({ description: "Telegram: a chat must be paired (POST /connections/{id}/pair) before anything is sent." }),
			optionFields: arr(
				obj(
					{
						key: strEnum(["repo", "teamId"]),
						label: str(),
						help: str(),
						placeholder: str(),
						required: bool(),
					},
					["key", "label", "help", "placeholder", "required"],
				),
				{ description: "Settings a connection needs beside the credential, sent in `options` (GitHub Issues: `repo`)." },
			),
			preview: bool({ description: "Built but not offered yet; listed only when the deployment turns it on." }),
			installed: bool(),
		},
		["type", "kind", "label", "description", "secretLabel", "secretHelp", "installed"],
	),
	Connection: obj(
		{
			id: str({ description: "`con_` and 24 hex characters." }),
			adapter: ADAPTER_TYPE,
			name: str(),
			mailboxes: nullable(arr(str({ description: "Mailboxes whose rules may use it; null for every mailbox." }))),
			status: strEnum(["active", "paused"]),
			pausedReason: nullable(str()),
			secretHint: str({ description: "The end of the credential (for ntfy, also its server). The credential itself is never returned." }),
			options: ref("ConnectionOptions"),
			createdBy: nullable(str()),
			createdAt: str(),
			updatedAt: str(),
		},
		["id", "adapter", "name", "mailboxes", "status", "secretHint", "options", "createdAt", "updatedAt"],
	),
	ConnectionOptions: obj({
		chatId: str({ description: "Telegram: the paired chat (a user or group id, or a channel's @name)." }),
		chatName: str({ description: "Telegram: the chat's name when it was paired." }),
		repo: str({ description: "GitHub Issues: the repository issues go to, `owner/name`. Required for GitHub Issues." }),
		teamId: str({ description: "A team's id (a UUID), for adapters that need one." }),
	}),
	Ticket: obj(
		{
			id: str({ description: "`tkt_` and 20 hex characters." }),
			state: strEnum(["pending", "searching", "creating", "linked", "failed"], {
				description:
					"`pending`: waiting to be created; `creating`: a create was sent; `searching`: looking for an issue a create may have made, before creating again; `linked`: the issue exists; `failed`: given up (retry it).",
			}),
			remoteKey: nullable(str({ description: "The issue's key, such as `#12`." })),
			url: nullable(str()),
			subject: str(),
			mailbox: str(),
			deliveredTo: str({ description: "The address the conversation was delivered to. Replies to it are kept apart per address." }),
			lastError: nullable(str()),
			comments: obj({ sent: int(), pending: int(), failed: int() }, ["sent", "pending", "failed"]),
			createdAt: str(),
			updatedAt: str(),
		},
		["id", "state", "remoteKey", "url", "subject", "mailbox", "deliveredTo", "lastError", "comments", "createdAt", "updatedAt"],
	),
	TelegramChat: obj({ id: str(), name: str(), type: str({ description: "private, group, supergroup or channel." }) }, ["id", "name", "type"]),
	NotifyDelivery: obj(
		{
			id: str(),
			status: strEnum(["pending", "sent", "failed"]),
			attempts: int(),
			subject: str(),
			mailbox: str(),
			lastStatus: nullable(int()),
			lastError: nullable(str()),
			createdAt: str(),
			updatedAt: str(),
		},
		["id", "status", "attempts", "createdAt", "updatedAt"],
	),
	ForwardAddress: obj(
		{
			address: str(),
			status: strEnum(["pending", "verified"]),
			source: strEnum(["added", "grandfathered"]),
			requestedAt: str(),
			expiresAt: nullable(str()),
			verifiedAt: nullable(str()),
			requestedBy: nullable(str()),
		},
		["address", "status", "source", "requestedAt"],
	),
	ForwardAddressRequest: obj(
		{
			address: str(),
			status: strEnum(["pending", "verified"]),
			confirmation_error: str({ description: "Set when the confirmation email could not be sent." }),
		},
		["address", "status"],
	),
	Template: obj(
		{
			id: str(),
			slug: str(),
			name: str(),
			subject: str(),
			bodyHtml: str(),
			createdAt: int(),
			updatedAt: int(),
		},
		["id", "slug", "name", "subject", "bodyHtml"],
	),
	SequenceStep,
	Sequence: obj(
		{ id: str(), name: str(), steps: arr(ref("SequenceStep")), createdAt: int(), updatedAt: int() },
		["id", "name", "steps"],
	),
	SequenceEnrollment: loose(
		{
			id: str(),
			sequenceId: str(),
			personId: str(),
			personEmail: str(),
			personName: nullable(str()),
			fromAddress: str(),
			status: strEnum(["active", "completed", "cancelled"]),
			variables: { type: "object", additionalProperties: str() },
			enrolledAt: int(),
			cancelledAt: nullable(int()),
		},
	),
	AuditEntry: loose(
		{
			id: str(),
			at: int({ description: "Unix seconds." }),
			action: str(),
			actor: nullable(str()),
			actorRole: strEnum(["owner", "delegate", "admin", "system"]),
			mailboxId: nullable(str()),
			target: str(),
			detail: { type: "object", additionalProperties: true },
		},
	),
	PendingApproval: obj(
		{
			status: str({ const: "pending_approval" }),
			approval_id: str(),
			approval_url: str({ format: "uri", description: "Full link to the deployment's app (APP_URL or the recorded origin, else the host the request used). It opens the held message inside its conversation, where a person approves or rejects it, and can edit a single pending message." }),
			expires_at: str({ format: "date-time" }),
			reason: strEnum(["approval_required", "injection_suspected"]),
			message: str(),
		},
		["status", "approval_id", "approval_url"],
		{ description: "The send was held for a person to approve; nothing was sent. Do not retry." },
	),
	SendApproval: loose(
		{
			id: str(),
			kind: strEnum([
				"send_email",
				"send_reply",
				"forward_email",
				"send_template",
				"schedule_send",
				"rest_send",
				"rest_reply",
				"rest_forward",
				"rest_schedule",
				"rest_template",
				"sequence_enroll",
			]),
			status: strEnum(["pending", "sending", "sent", "sent_unconfirmed", "rejected", "failed"], {
				description:
					"sent_unconfirmed: the provider may have accepted it (a timeout or ambiguous error, or a send interrupted mid-flight). Final; never retried.",
			}),
			reason: str({ description: "approval_required or injection_suspected" }),
			recipients: arr(email()),
			subject: str(),
			messages: arr(
				loose({
					to: arr(email()),
					cc: arr(email()),
					bcc: arr(email()),
					from: { oneOf: [str(), loose({ email: email(), name: str() })] },
					subject: str(),
					html: nullable(str()),
					text: nullable(str()),
					attachments: arr(
						loose({
							filename: str(),
							type: str(),
							disposition: strEnum(["attachment", "inline"]),
							content_id: nullable(str({ description: "For an inline part, the Content-ID the HTML shows as `cid:`." })),
							sig: str({ description: "While the send can still go out: a signature that lets `GET /held/:mailbox/:id/:m/:a?sig=…` serve this part without a session, for the web app's sandboxed message frame. Expires within two days." }),
						}),
						{ description: "In order: the bytes of attachment `a` of message `m` are at `GET …/approvals/:id/messages/:m/attachments/:a`." },
					),
					send_at: nullable(str({ format: "date-time" })),
					bulk: bool(),
					track: nullable(bool({ description: "false: the sender asked for no open/click tracking. Null follows the mailbox." })),
				}),
				{ description: "Exactly what approve sends, as stored at hold time (templates rendered, the draft verified)." },
			),
			note: nullable(str()),
			thread_id: nullable(
				str({
					description:
						"The conversation a single held message joins (read it with GET /threads/:thread_id), so a reviewer can see what a reply answers. Always an id that route can read: null for a new conversation, a batch, or a conversation this mailbox does not hold.",
				}),
			),
			in_reply_to: nullable(str({ description: "Message-ID (or email id) of the email a held reply or forward answers. Null when it answers none." })),
			enrollment: nullable(
				loose({
					sequence_id: str(),
					sequence_name: str(),
					person: email(),
					from: email(),
					steps: arr(loose({ order: int(), delayHours: num(), subject: str(), bodyHtml: str() })),
				}),
			),
			mailbox: str({ description: "The mailbox it was sent from." }),
			approval_url: str({ description: "The page that opens this approval directly (the same link a held send returns)." }),
			tracking_added_at_send: bool({ description: "Open and click tracking is added when it is sent, per the mailbox settings and recipient opt-outs. False when the sender turned tracking off (`track: false`)." }),
			sent_messages: arr(
				loose({
					email_id: nullable(str()),
					provider_message_id: nullable(str()),
					scheduled: bool(),
					delivery_status: nullable(str({ description: "Single-item responses: sent, queued, failed or bounced (null: nothing known to be wrong)." })),
					delivery_error: nullable(str()),
				}),
				{ description: "What approving produced: the Sent row and provider id of each message. Empty until it is sent." },
			),
			edit_unchecked: bool({ description: "true: the draft check gave no answer when the text was last changed, so it was stored as written. A signed-in person has to approve it; an API token gets 403 `person_required`. Saving the text again checks it again." }),
			editable: bool({ description: "A pending single message can be edited with PATCH, or revised by its requester with POST …/revise." }),
			revision: int({ description: "1 when stored, +1 per edit or revision. Pass it to approve so a newer version is never sent unseen." }),
			revised_at: nullable(str({ format: "date-time" })),
			revised_by: nullable(strEnum(["requester", "reviewer"], { description: "requester: the agent revised its own send; reviewer: a person edited it." })),
			requested_by: loose({ user: nullable(str()), via: strEnum(["mcp", "agent", "api"]), method: nullable(str()) }),
			result: nullable(loose()),
			error: nullable(str()),
			decided_by: nullable(str()),
			created_at: str({ format: "date-time" }),
			decided_at: nullable(str({ format: "date-time" })),
			expires_at: str({ format: "date-time" }),
		},
		"An agent or MCP send waiting for a person.",
	),
	Branding: obj(
		{
			appName: str(),
			tagline: nullable(str()),
			accentColor: str(),
			logoMimeType: nullable(str()),
			logoFilename: nullable(str()),
			logoUpdatedAt: nullable(int()),
			updatedAt: int(),
		},
		["appName", "accentColor"],
	),
	ThreadSummary: obj(
		{
			thread_id: str(),
			line: nullable(str({ maxLength: 120 })),
			bullets: nullable(arr(str(), { maxItems: 3, description: "Up to 3 bullets covering the conversation so far; fewer when there is less to say." })),
			message_count: int({ description: "Messages the summary was generated from." }),
			status: strEnum(["ok", "blocked", "skipped"]),
			generated_at: str({ format: "date-time" }),
			stale: bool({ description: "The conversation changed since; a regeneration is queued or can be requested." }),
		},
		["thread_id", "message_count", "status", "stale"],
	),
	AiSettings: obj(
		{
			summaries: bool(),
			bulkSummaries: bool({ description: "Summarise newsletters and notifications too (one-liner and bullets)." }),
			dailyCapPerMailbox: int({ minimum: 0, maximum: 5000 }),
			semantic: bool({ description: "Semantic search and Ask: embed new mail. Off falls back to full-text." }),
			embedDailyCapPerMailbox: int({ minimum: 0, maximum: 20000, description: "Embedding calls per mailbox per UTC day." }),
		},
		["summaries", "bulkSummaries", "dailyCapPerMailbox", "semantic", "embedDailyCapPerMailbox"],
	),
	AiCap: obj(
		{
			value: nullable(bool()),
			source: strEnum(["provider", "hint", "probe", "admin"], {
				description: "provider: the gateway said so; hint: inferred from the model family; probe: passed or failed Test; admin: set by an administrator.",
			}),
		},
		["value", "source"],
	),
	AiCatalogModel: obj(
		{
			id: str({ description: "Exact string sent as `model`." }),
			label: str(),
			kind: strEnum(["chat", "embedding", "other"]),
			contextTokens: nullable(int()),
			maxOutputTokens: nullable(int()),
			caps: obj(
				{ tools: ref("AiCap"), json: ref("AiCap"), vision: ref("AiCap"), reasoning: ref("AiCap"), embed: ref("AiCap") },
				["tools", "json", "vision", "reasoning", "embed"],
			),
			embeddingDims: nullable(int()),
			lifecycle: strEnum(["active", "deprecated", "retired"]),
			pricing: nullable(obj({ inputPerMTok: num(), outputPerMTok: num() }, ["inputPerMTok", "outputPerMTok"])),
			tier: nullable(strEnum(["small", "mid", "strong"])),
			custom: bool(),
			testedAt: nullable(str({ format: "date-time" })),
		},
		["id", "label", "kind", "caps"],
	),
	AiProviderAuth: obj(
		{
			scheme: strEnum(["bearer", "x-api-key", "api-key", "custom", "none"]),
			header: str({ description: "Header name, for `custom` only." }),
		},
		["scheme"],
	),
	AiProviderOptions: obj({
		structuredOutputs: strEnum(["auto", "on", "off"]),
		includeUsage: bool(),
		timeoutScale: num({ minimum: 0.5, maximum: 4 }),
		allowCustomPorts: bool(),
		litellmInfo: bool(),
	}),
	AiProvider: obj(
		{
			id: str(),
			label: str(),
			wire: strEnum(["openai", "anthropic"]),
			baseUrl: str(),
			exactBaseUrl: bool(),
			apiBase: str({ description: "Where API paths go: the base URL with `/v1` (or the gateway's own prefix)." }),
			auth: ref("AiProviderAuth"),
			tokenSet: bool({ description: "The token is never returned." }),
			tokenHint: nullable(str({ description: "Last four characters, e.g. …a1b2." })),
			headers: arr(
				obj(
					{ name: str(), secret: bool(), value: str({ description: "Plain headers only." }), set: bool() },
					["name", "secret", "set"],
				),
			),
			options: ref("AiProviderOptions"),
			enabled: bool(),
			catalogue: obj(
				{
					fetchedAt: nullable(str({ format: "date-time" })),
					status: strEnum(["never", "ok", "no-discovery", "auth-failed", "error"]),
					detail: nullable(str()),
					count: int(),
				},
				["fetchedAt", "status", "count"],
			),
			models: arr(ref("AiCatalogModel")),
			needsCustomIds: bool({ description: "Azure and Cloudflare AI Gateway: enter model or deployment ids yourself." }),
			breaker: obj({ state: strEnum(["closed", "open", "half-open"]), openUntil: nullable(int()) }, ["state"]),
			createdAt: str({ format: "date-time" }),
			updatedAt: str({ format: "date-time" }),
		},
		["id", "label", "wire", "baseUrl", "auth", "tokenSet", "headers", "options", "enabled", "catalogue", "models"],
	),
	AiRouting: obj(
		{
			gatewayProviderId: nullable(str({ description: "The active gateway; null means Workers AI for everything." })),
			models: loose({}, "Role → `{ modelId }`."),
			default: obj({ modelId: str() }, ["modelId"]),
			fallbackToWorkersAi: bool(),
			workersAiExceptions: arr(str()),
			disabledRoles: arr(str()),
			embeddingsMode: strEnum(["gateway", "workers-ai", "off"]),
			injectionScanner: strEnum(["gateway", "workers-ai"], { description: "Where the prompt-injection check runs while a gateway is active." }),
		},
		["gatewayProviderId", "models", "fallbackToWorkersAi", "workersAiExceptions", "disabledRoles", "embeddingsMode", "injectionScanner"],
	),
	AiRoleProblem: obj({ role: strEnum(AI_ROLES), reason: str() }, ["role", "reason"]),
	WorkersAiCap: obj({ value: nullable(bool()), source: strEnum(["provider", "hint", "probe"]) }, ["value", "source"]),
	WorkersAiModel: obj(
		{
			id: str(),
			task: strEnum(["Text Generation", "Text Embeddings"]),
			description: str(),
			contextTokens: nullable(int()),
			tools: ref("WorkersAiCap"),
			json: ref("WorkersAiCap"),
			reasoning: bool(),
			vision: bool(),
			dims: nullable(int({ description: "Embedding vector size, when known." })),
			price: nullable(obj({ input: nullable(num()), output: nullable(num()) }, ["input", "output"], { description: "USD per million tokens." })),
			beta: bool(),
			lora: bool(),
			paid: bool({ description: "Needs the Workers Paid plan." }),
			deprecated: bool(),
		},
		["id", "task", "contextTokens", "tools", "json", "reasoning", "vision", "dims", "price", "beta", "lora", "paid", "deprecated"],
	),
	WorkersAiProvider: obj(
		{
			id: strEnum(["workers-ai"]),
			label: str(),
			builtIn: bool(),
			roles: arr(
				obj(
					{
						role: strEnum(AI_ROLES),
						modelId: str(),
						defaultModelId: str(),
						source: strEnum(["admin", "env", "default"], { description: "admin: picked in settings; env: SUMMARY_MODEL; default: built in." }),
						locked: bool({ description: "Shown, but not changeable. No role is locked today." }),
					},
					["role", "modelId", "defaultModelId", "source", "locked"],
				),
			),
			tested: loose({}, "Model id → what Test found."),
		},
		["id", "label", "builtIn", "roles", "tested"],
	),
	AiStatus: obj(
		{
			mode: strEnum(["workers-ai", "gateway"]),
			activeProviderId: str(),
			activeLabel: str(),
			line: str({ description: "e.g. All AI runs on Cloudflare Workers AI." }),
			exceptions: arr(obj({ role: nullable(strEnum(AI_ROLES)), text: str() }, ["role", "text"])),
		},
		["mode", "activeProviderId", "activeLabel", "line", "exceptions"],
	),
	AssistantPrefs: obj(
		{
			listSummaries: bool(),
			brief: obj(
				{
					enabled: bool(),
					time: str({ pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" }),
					timeZone: str({ description: "IANA zone, e.g. Europe/Berlin" }),
					email: bool(),
				},
				["enabled", "time", "timeZone", "email"],
			),
		},
		["listSummaries", "brief"],
	),
	PushPrefs: obj(
		{
			newMail: bool(),
			approvals: bool({ description: "Notify when a send waits in Pending approval." }),
			approvalEmails: bool({ description: "Also email the person a token acts for when its send waits in Pending approval. Default false." }),
			followups: bool({ description: "Notify when a follow-up reminder comes due." }),
			mode: strEnum(["all", "important", "products"], {
				description: "all: every Inbox message. important: needs-reply (you are in the thread), high priority or a VIP sender. products: only mail to the listed products.",
			}),
			products: arr(str(), { description: "Product ids for mode=products." }),
			mailboxes: loose({}, "Per-mailbox override, keyed by address: all, important or off. PUT `inherit` to remove one."),
			vipSenders: arr(str(), { description: "Addresses or @domains that always count as important." }),
			hideContent: bool({ description: "Show only \"New mail in <mailbox>\": no sender or subject." }),
			quietHours: obj(
				{
					enabled: bool(),
					start: str({ pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" }),
					end: str({ pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" }),
					timeZone: nullable(str({ description: "IANA zone; null uses the zone from AI assistant settings." })),
				},
				["enabled", "start", "end", "timeZone"],
			),
		},
		["newMail", "approvals", "approvalEmails", "followups", "mode", "products", "mailboxes", "vipSenders", "hideContent", "quietHours"],
	),
	PushDevice: obj(
		{
			id: str(),
			label: str({ description: "e.g. Chrome on Android" }),
			user_agent: nullable(str()),
			push_service: str({ description: "Host of the push service endpoint" }),
			created_at: str({ format: "date-time" }),
			last_success_at: nullable(str({ format: "date-time" })),
			failures: int(),
		},
		["id", "label", "push_service", "created_at", "last_success_at", "failures"],
	),
	BriefItem: obj(
		{
			id: str(),
			thread_id: nullable(str()),
			subject: str(),
			who: nullable(str()),
			who_name: nullable(str()),
			date: str({ format: "date-time" }),
			summary_line: nullable(str()),
			unread: bool(),
		},
		["id", "subject", "date"],
	),
	DailyBrief: obj(
		{
			id: str(),
			v: int(),
			generatedAt: str({ format: "date-time" }),
			timeZone: str(),
			since: str({ format: "date-time" }),
			until: str({ format: "date-time" }),
			dateLabel: str(),
			totals: obj({ new: int(), needsReply: int(), waitingOn: int() }),
			mailboxes: arr(
				obj({
					mailbox: str(),
					newCount: int(),
					newTruncated: bool(),
					newByImportance: obj({
						important: arr(ref("BriefItem")),
						people: arr(ref("BriefItem")),
						updates: arr(ref("BriefItem")),
					}),
					needsReply: arr(ref("BriefItem")),
					needsReplyCount: int(),
					waitingOn: arr(ref("BriefItem")),
					waitingOnCount: int(),
					waitingSource: strEnum(["followups", "derived", "mixed"]),
					topSenders: arr(obj({ address: str(), name: nullable(str()), count: int() })),
				}),
			),
		},
		["id", "since", "until", "mailboxes", "totals"],
	),
	BriefState: obj(
		{
			brief: nullable(ref("DailyBrief")),
			dismissed: bool(),
			nextRunAt: nullable(str({ format: "date-time" })),
		},
		["brief", "dismissed"],
	),
	Preferences: obj({
		notifications: obj({ desktop: bool(), onlyImportant: bool(), playSound: bool() }),
		display: obj({
			density: strEnum(["comfortable", "cozy", "compact"]),
			hideSignaturesInChat: bool(),
			previewText: bool(),
			readingPanePosition: strEnum(["right", "bottom", "off"]),
		}),
		sending: obj({ undoWindowEnabled: bool(), undoWindowSeconds: int({ minimum: 5, maximum: 120 }) }),
		updatedAt: int(),
	}),
	AnalyticsProvider: obj(
		{
			configured: bool(),
			window_capped: bool(),
			cached_at: str({ format: "date-time" }),
			error: str(),
			sampled: bool({ description: "Some Cloudflare rows were sampled; counts are estimates." }),
		},
		["configured", "window_capped"],
	),
	AnalyticsWindow: obj(
		{ days: int({ enum: [1, 7, 30, 90] }), start: str({ format: "date-time" }), end: str({ format: "date-time" }) },
		["days", "start", "end"],
	),
	AnalyticsOverview: loose(
		{
			window: ref("AnalyticsWindow"),
			scope: strEnum(["app", "zone"]),
			provider: ref("AnalyticsProvider"),
			sending: loose({ unit: strEnum(["messages", "recipients"]), rates: loose() }),
			reputation: nullable(loose({ status: str(), metrics: arr(loose()) })),
			quota: nullable(loose({ used: int(), limit: int() })),
			timeseries: arr(loose({ date: str() })),
			domains: arr(loose({ domain: str() })),
			senders: arr(loose({ from: str(), app: bool() })),
			errors: arr(loose({ cause: str() })),
			mailboxes: arr(loose({ mailbox: str() })),
			suppressions: loose(),
		},
		"See shared/analytics-types.ts (Overview). Rates are fractions 0..1, or null when the denominator is 0.",
	),
	AnalyticsEngagement: loose(
		{
			window: ref("AnalyticsWindow"),
			provider: ref("AnalyticsProvider"),
			totals: loose(),
			messages: arr(loose({ email_id: str(), mailbox: str() })),
			links: arr(loose({ url: str() })),
			note: str(),
		},
		"See shared/analytics-types.ts (Engagement).",
	),
	AnalyticsInbound: loose(
		{
			window: ref("AnalyticsWindow"),
			provider: ref("AnalyticsProvider"),
			received: int(),
			stored: int(),
			spam_filed: int(),
			auth: loose(),
			actions: arr(loose({ label: str() })),
			rules: arr(loose({ id: str() })),
			by_address: arr(loose({ address: str() })),
			routing_errors: arr(loose()),
			timeseries: arr(loose({ date: str() })),
		},
		"See shared/analytics-types.ts (Inbound).",
	),
	AnalyticsDmarc: loose(
		{
			window: ref("AnalyticsWindow"),
			provider: ref("AnalyticsProvider"),
			totals: loose(),
			sources: arr(loose({ org: str() })),
			reporters: arr(loose({ org: str() })),
			failures: arr(loose({ source_ip: str() })),
			timeseries: arr(loose({ date: str() })),
		},
		"See shared/analytics-types.ts (Dmarc).",
	),
	AccessGrant: loose(
		{
			id: str(),
			kind: strEnum(["user", "service"]),
			role: strEnum(["admin", "member"]),
			mailboxes: arr({}),
			label: str(),
		},
		"A grant record.",
	),
};

// -- Shared responses ---------------------------------------------------

const errorContent = (name = "Error") => ({ "application/json": { schema: ref(name) } });

const responses: Record<string, ResponseObject> = {
	BadRequest: { description: "Invalid request", content: errorContent("ValidationError") },
	Unauthorized: { description: "Not signed in, or the token is invalid", content: errorContent() },
	Forbidden: {
		description: "Authenticated, but the grant or token scope does not allow this",
		content: errorContent(),
	},
	NotFound: { description: "Not found", content: errorContent() },
	Conflict: { description: "Conflicts with existing state", content: errorContent() },
	PayloadTooLarge: { description: "Message or upload too large", content: errorContent() },
	PreconditionFailed: { description: "A required configuration (such as a Cloudflare connection) is missing", content: errorContent() },
	PreconditionRequired: { description: "Explicit confirmation required; resend with the named flag", content: errorContent() },
	Unprocessable: { description: "Rejected by a storage-layer limit", content: errorContent() },
	TooManyRequests: { description: "Rate limited", content: errorContent() },
	Locked: {
		description:
			"`code: bulk_paused`: bulk sending from this domain is paused by the spam-rate circuit breaker until an administrator resumes it.",
		content: errorContent(),
	},
	ServiceUnavailable: { description: "Upstream unavailable; retry later", content: errorContent() },
	BadGateway: { description: "An upstream service answered with an error", content: errorContent() },
	IdempotencyConflict: {
		description:
			"`code: idempotency_key_reused`: the Idempotency-Key was already used with a different request. " +
			"`code: idempotency_request_in_progress`: a request with this key is still running; retry after `Retry-After` seconds. " +
			"On routes that create something, a plain conflict with existing state also answers 409.",
		headers: {
			"Retry-After": { description: "Seconds to wait; sent with idempotency_request_in_progress.", schema: int() },
		},
		content: errorContent(),
	},
};

const ERROR_RESPONSE: Record<number, string> = {
	400: "BadRequest",
	401: "Unauthorized",
	403: "Forbidden",
	404: "NotFound",
	409: "Conflict",
	412: "PreconditionFailed",
	413: "PayloadTooLarge",
	422: "Unprocessable",
	423: "Locked",
	428: "PreconditionRequired",
	429: "TooManyRequests",
	502: "BadGateway",
	503: "ServiceUnavailable",
};

const json = (schema: SchemaObject, description = "OK"): ResponseObject => ({
	description,
	content: { "application/json": { schema } },
});
const binary = (mediaType: string, description: string): ResponseObject => ({
	description,
	content: { [mediaType]: { schema: str({ contentMediaType: mediaType }) } },
});
const noContent = (description = "No content"): ResponseObject => ({ description });

// -- Parameters ---------------------------------------------------------

const PATH_PARAM_DESCRIPTIONS: Record<string, string> = {
	mailboxId: "Mailbox address, e.g. support@example.com (URL-encoded).",
	id: "Resource id.",
	emailId: "Message id.",
	threadId: "Thread id.",
	labelId: "Label id.",
	attachmentId: "Attachment id.",
	signatureId: "Signature id.",
	ruleId: "Rule id.",
	type: "Adapter type, such as discord.",
	address: "Forward address (URL-encoded).",
	blockId: "Blocked-sender entry id.",
	allowId: "Allowed-sender entry id.",
	kind: 'Principal kind: "user" or "service".',
	person: "Correspondent address (URL-encoded).",
	slug: "Template slug.",
	personId: "Person id.",
	enrollmentId: "Enrollment id.",
	deliveryId: "Webhook delivery id (whd_…).",
	briefId: "Brief id, from GET /api/v1/me/brief.",
	domain: "Sending domain, e.g. example.com.",
};

const UNCONFIRMED_PERSON =
	" Only a signed-in person who may send from the mailbox: an API token or connected app gets 403 `person_required`, so that a message of unknown outcome is never sent again by a program.";

const q = (name: string, schema: SchemaObject, description?: string): ParameterObject => ({
	name,
	in: "query",
	required: false,
	...(description ? { description } : {}),
	schema,
});

const PAGE = q("page", int({ minimum: 1 }), "1-based page number.");
const LIMIT = q("limit", int({ minimum: 1 }), "Page size.");
const FOLDER = q("folder", str(), "Folder id, e.g. inbox, sent, draft, trash.");
const SORT_COLUMN = q("sortColumn", str(), "Column to sort by, e.g. date.");
const SORT_DIRECTION = q("sortDirection", strEnum(["asc", "desc", "ASC", "DESC"]));
const FLAG_FILTERS = [
	q("unread", bool(), "Only unread (true/1)."),
	q("starred", bool(), "Only starred (true/1)."),
	q("has_attachment", bool(), "Only messages with attachments (true/1)."),
];
const MIGRATION_TOKEN: ParameterObject = {
	name: "X-Migration-Token",
	in: "header",
	required: true,
	description: "The deployment's MIGRATION_TOKEN secret.",
	schema: str(),
};
/** Added to every route in `IDEMPOTENT_PATHS` by `buildOperation`. */
const IDEMPOTENCY_KEY_PARAM: ParameterObject = {
	name: "Idempotency-Key",
	in: "header",
	required: false,
	description:
		"Makes a retry safe. The first request with a key runs and its response is kept for 24 hours, per caller " +
		"(user and API token) and route. A repeat with the same body returns that response with " +
		"`Idempotent-Replayed: true` and does nothing; the same key with a different body is 409 " +
		"`idempotency_key_reused`; a repeat while the first is still running is 409 " +
		"`idempotency_request_in_progress` with `Retry-After: 1`. 5xx responses are not kept, so a retry can succeed. " +
		"1-256 printable ASCII characters; a UUID per logical operation works well.",
	schema: str({ minLength: 1, maxLength: 256, pattern: "^[\\x20-\\x7E]+$" }),
};
const IDEMPOTENT_REPLAYED = {
	description: "`true` when this response is a replay of an earlier request with the same Idempotency-Key.",
	schema: strEnum(["true"]),
};
const AUDIT_LIMIT = q("limit", int({ minimum: 1 }), "Entries to return (default 50, capped).");
const AUDIT_FILTERS = [
	q("category", strEnum(["mail", "settings", "access", "security", "agent"]), "Only one family of actions."),
	q("action", str(), "Only this action, e.g. agent.send_held."),
	q("actor", str(), "Substring of the actor, target, API token or OAuth client."),
];
const ANALYTICS_DAYS_PARAM = q(
	"days",
	int({ enum: [1, 7, 30, 90] }),
	"Window in days (default 7). Cloudflare data covers at most 31 days.",
);
const ANALYTICS_REFRESH_PARAM = q(
	"refresh",
	strEnum(["1"]),
	"Reload Cloudflare data instead of the 5-minute cache, at most once per 30 s per query. Ignored for non-administrators, whose data is local.",
);

// -- Operation table ------------------------------------------------------

/**
 * Maps a mailbox capability to the token scope `authz.ts` intersects it with.
 * Mirrors the enforcement in `workers/lib/authz.ts`.
 */
const CAPABILITY_SCOPE: Record<MailboxCapability, TokenScope> = {
	read: "mail:read",
	sendAs: "mail:send",
	sendOnBehalf: "mail:send",
	draft: "mail:draft",
	organise: "mail:organize",
	delete: "mail:organize",
	deletePermanently: "mail:organize",
	manageRules: "mailboxes:manage",
	manageSettings: "mailboxes:manage",
	manageDelegates: "mailboxes:manage",
};

interface RouteDef {
	method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
	/** Hono-style path, `:param` segments. */
	path: string;
	operationId: string;
	tag: string;
	summary: string;
	description?: string;
	/** Mailbox capability the path gate checks (any one suffices). */
	capability?: MailboxCapability[];
	query?: ParameterObject[];
	headers?: ParameterObject[];
	body?: SchemaObject;
	bodyOptional?: boolean;
	/** Request body media type; JSON unless set (e.g. raw upload bytes). */
	bodyMediaType?: string;
	responses: Record<string, ResponseObject>;
	/** Extra error statuses beyond the automatic 400/401/403/404. */
	errors?: number[];
	/** No authentication required. */
	public?: boolean;
}

const PERSON_ONLY =
	" Changes need a signed-in person: an API token or connected app gets 403 `person_required`.";

const FRESH_SESSION =
	" Needs a browser session that re-confirmed its password or passkey in the last 15 minutes (POST /api/auth/passkeys/reauth): 403 `session_required` or `reauth_required` otherwise.";

/** Settings → Cloudflare connection. See workers/routes/cloudflare.ts. */
function cloudflareRouteDefs(): RouteDef[] {
	const P = "/api/v1/cloudflare/connection";
	const out = json(ref("CloudflareConnection"));
	return [
		{
			method: "GET",
			path: P,
			operationId: "getCloudflareConnection",
			tag: "Domains",
			summary: "The Cloudflare token this app uses: source, account, last 4 characters and capabilities (admin)",
			description: "CF_API_TOKEN in env wins over a stored connection. The token is never returned.",
			responses: { 200: out },
		},
		{
			method: "PUT",
			path: P,
			operationId: "putCloudflareConnection",
			tag: "Domains",
			summary: "Verify a Cloudflare API token, probe what it can do and store it encrypted (admin)",
			description:
				"400 `invalid_token` when Cloudflare does not report it active. 409 `multiple_accounts` (with `accounts`) when the token reaches several accounts and no `accountId` was given. 409 `env_token_active` while CF_API_TOKEN is set." +
				FRESH_SESSION,
			body: obj(
				{
					token: str({ minLength: 20, maxLength: 512, description: "Write-only: never returned or logged." }),
					accountId: str({ pattern: "^[a-fA-F0-9]{32}$" }),
				},
				["token"],
				{ additionalProperties: false },
			),
			responses: { 200: out },
			errors: [409],
		},
		{
			method: "POST",
			path: `${P}/verify`,
			operationId: "verifyCloudflareConnection",
			tag: "Domains",
			summary: "Re-check the stored token and its capabilities (admin)",
			description: "400 `invalid_token` when the token is no longer active (the view is returned with every capability missing)." + FRESH_SESSION,
			bodyOptional: true,
			responses: { 200: out },
			errors: [409],
		},
		{
			method: "DELETE",
			path: P,
			operationId: "deleteCloudflareConnection",
			tag: "Domains",
			summary: "Forget the stored Cloudflare token (admin)",
			description: "Takes effect on every isolate within 30 s. CF_API_TOKEN in env, if set, is unaffected." + FRESH_SESSION,
			responses: { 200: out },
		},
	];
}

/** The app licence. See workers/routes/licence.ts. */
function licenceRouteDefs(): RouteDef[] {
	const P = "/api/v1/licence";
	const out = json(ref("Licence"));
	const key = obj(
		{ licenceKey: str({ minLength: 8, maxLength: 256, description: "Write-only: sent to the licence server once, never stored." }) },
		["licenceKey"],
		{ additionalProperties: false },
	);
	const activateBody = obj(
		{
			licenceKey: str({ minLength: 8, maxLength: 256, description: "Write-only: sent to the licence server once, never stored." }),
			takeover: bool({ description: "Move the licence here from the deployment that holds it. A live deployment can be displaced once per 24 hours." }),
		},
		["licenceKey"],
		{ additionalProperties: false },
	);
	const SESSION = " Needs a browser session: an API token gets 403 `session_required`.";
	return [
		{
			method: "GET",
			path: P,
			operationId: "getLicence",
			tag: "Licence",
			summary: "Licence and free-trial status. Members see only status and locked; admins see the trial dates, plan, expiry and refresh state",
			description:
				"Reachable while the app is locked. Every other /api, /mcp and /agents call answers 402 `licence_required` then. A new deployment runs unlocked on a 7-day free trial (`status: trial`, with `trial.endsAt`); after it, the deployment is locked (`trial_ended`) until a licence is activated.",
			responses: { 200: out },
		},
		{
			method: "POST",
			path: `${P}/activate`,
			operationId: "activateLicence",
			tag: "Licence",
			summary: "Activate this deployment with a licence key (admin)",
			description:
				"Exchanges the key at the licence server for a signed token bound to this deployment and host, and stores only the token. A licence runs one deployment at a time: 422 `activation_limit_reached` (with `active`, the masked hosts holding it) when it is active elsewhere; send `takeover: true` to move it here. 422 `takeover_cooldown` when it already moved in the last 24 hours; 400 `invalid_licence_key`; 502 when the licence server fails." +
				SESSION,
			body: activateBody,
			responses: { 200: out },
			errors: [422, 502],
		},
		{
			method: "POST",
			path: `${P}/refresh`,
			operationId: "refreshLicence",
			tag: "Licence",
			summary: "Refresh the licence token now (admin)",
			description: "On failure the current token is kept. `outcome` is refreshed, failed, terminal, skipped or no_token. With no licence (`no_token`) it reads the free trial's dates from the licence server again.",
			bodyOptional: true,
			responses: { 200: json(obj({ outcome: strEnum(["refreshed", "failed", "terminal", "skipped", "no_token"]) }, ["outcome"])) },
		},
		{
			method: "POST",
			path: `${P}/deactivate`,
			operationId: "deactivateLicence",
			tag: "Licence",
			summary: "Free this deployment's licence slot and remove the token (admin)",
			description: "Needs the licence key again; it is not stored. The app locks afterwards, unless its free trial is still running." + SESSION,
			body: key,
			responses: { 200: out },
			errors: [502],
		},
		{
			method: "POST",
			path: `${P}/upgrade`,
			operationId: "startLicenceUpgrade",
			tag: "Licence",
			summary: "Start the Solo → Unlimited upgrade (admin)",
			description:
				"Answers a single-use checkout URL at the payment provider that returns to Settings → Licence. The upgrade applies when the payment clears; the token picks it up on the next refresh. 400 `not_upgradable` or `already_upgraded`." +
				SESSION,
			bodyOptional: true,
			responses: { 200: json(obj({ checkoutUrl: str() }, ["checkoutUrl"])) },
			errors: [502],
		},
	];
}

/** Cloudflare onboarding: discover, plan, apply, change log. See workers/routes/cloudflare-setup.ts. */
function cloudflareSetupRouteDefs(): RouteDef[] {
	const P = "/api/v1/cloudflare";
	const zoneIds = arr(str({ pattern: "^[a-fA-F0-9]{32}$" }), { minItems: 1, maxItems: 5, description: "Chosen zone ids (at most 5)." });
	const notConnected = " 412 `not_connected` / `reconnect_required` without a usable token.";
	return [
		{
			method: "GET",
			path: `${P}/discover`,
			operationId: "discoverCloudflare",
			tag: "Domains",
			summary: "Read-only: every zone the token sees, with apex mail DNS and routing, plus Worker and Vectorize state (admin)",
			description:
				"Pages zones (cap 200, active first); a summary is read for the first 12 active zones, the rest are listed by name. Cached 60 s per isolate; `?refresh=1` skips the cache." +
				notConnected,
			query: [q("refresh", strEnum(["1"]), "Skip the 60 s cache.")],
			responses: { 200: json(ref("CloudflareDiscovery")) },
			errors: [412],
		},
		{
			method: "POST",
			path: `${P}/plan`,
			operationId: "planCloudflareSetup",
			tag: "Domains",
			summary: "Read-only: the setup plan for the chosen zones, each item tiered auto / confirm / manual / done (admin)",
			description: "400 `zone_not_visible` (with `zones`) for a zone the token can't see." + notConnected,
			body: obj({ zones: zoneIds }, ["zones"], { additionalProperties: false }),
			responses: { 200: json(ref("CloudflarePlan")) },
			errors: [412],
		},
		{
			method: "POST",
			path: `${P}/apply`,
			operationId: "applyCloudflareSetup",
			tag: "Domains",
			summary: "Apply chosen plan items: auto items, and confirm items sent with confirm: true (admin)",
			description:
				"Recomputes the plan from fresh discovery. 409 `plan_stale` (with the new `items` and `planHash`) when the hash differs. 400 `zone_not_selected`, `zone_not_visible`, `unknown_item`, `not_applicable` (manual/done) or `confirm_required`. Items run in dependency order; failures are per-item results, and dependents are skipped. Every DNS write and catch-all overwrite is logged for revert." +
				notConnected +
				FRESH_SESSION,
			body: obj(
				{
					zones: zoneIds,
					planHash: str(),
					items: arr(obj({ id: str(), confirm: { const: true } }, ["id"], { additionalProperties: false }), { minItems: 1, maxItems: 200 }),
				},
				["zones", "planHash", "items"],
				{ additionalProperties: false },
			),
			responses: { 200: json(ref("CloudflareApplyResult")) },
			errors: [409, 412],
		},
		{
			method: "GET",
			path: `${P}/changes`,
			operationId: "listCloudflareChanges",
			tag: "Domains",
			summary: "Recent Cloudflare changes made by apply, newest first (admin)",
			query: [q("limit", int({ minimum: 1, maximum: 500 }), "Default 100."), q("zoneId", str({ pattern: "^[a-fA-F0-9]{32}$" }))],
			responses: { 200: json(obj({ changes: arr(ref("CloudflareDnsChange")) }, ["changes"])) },
		},
		{
			method: "POST",
			path: `${P}/changes/:id/revert`,
			operationId: "revertCloudflareChange",
			tag: "Domains",
			summary: "Put back what a logged change replaced (admin)",
			description:
				"Deletes a created record, restores a deleted one, or restores the previous content or catch-all rule. 409 `already_reverted`, or `revert_conflict` when the record was edited since (left alone). 502 when Cloudflare refuses." +
				notConnected +
				FRESH_SESSION,
			bodyOptional: true,
			responses: {
				200: json(obj({ change: ref("CloudflareDnsChange"), detail: str() }, ["change", "detail"])),
				502: { description: "Cloudflare refused the revert", content: { "application/json": { schema: ref("Error") } } },
			},
			errors: [409, 412],
		},
	];
}

/** Settings → AI providers. See workers/routes/ai-providers.ts. */
function aiProviderRouteDefs(): RouteDef[] {
	const P = "/api/v1/ai/providers";
	const providerOut = json(obj({ provider: ref("AiProvider") }, ["provider"]));
	const headerIn = arr(obj({ name: str(), value: str(), secret: bool() }, ["name"]), { maxItems: 8 });
	const providerFields = {
		label: str({ minLength: 1, maxLength: 60 }),
		wire: strEnum(["openai", "anthropic"]),
		baseUrl: str({ description: "https only; private hosts, this app's own host and workers.dev are refused." }),
		exactBaseUrl: bool({ description: "Use the base URL as entered, without adding /v1." }),
		auth: ref("AiProviderAuth"),
		headers: headerIn,
		options: ref("AiProviderOptions"),
	};
	const routingOut = json(obj({ routing: ref("AiRouting"), problems: arr(ref("AiRoleProblem")) }, ["routing", "problems"]));
	return [
		{
			method: "GET",
			path: P,
			operationId: "listAiProviders",
			tag: "AI",
			summary: "AI providers (the built-in Workers AI and any gateways), routing, status and this month's usage (admin)",
			responses: {
				200: json(
					obj(
						{
							providers: arr(ref("AiProvider")),
							routing: ref("AiRouting"),
							problems: arr(ref("AiRoleProblem")),
							roles: arr(obj({ role: strEnum(AI_ROLES), label: str(), needs: strEnum(["text", "json", "tools", "embed"]), pinned: bool() })),
							authSecretSet: bool({ description: "False: tokens are encrypted with a key stored in the app. Set AUTH_SECRET." }),
							workersAi: ref("WorkersAiProvider"),
							status: ref("AiStatus"),
							usage: obj(
								{
									month: str({ description: "YYYY-MM, UTC." }),
									byProvider: arr(
										obj(
											{
												providerId: str({ description: "A gateway id, or workers-ai." }),
												calls: int(),
												inputTokens: nullable(int()),
												outputTokens: nullable(int()),
												costUsd: nullable(num()),
											},
											["providerId", "calls"],
										),
									),
								},
								["month", "byProvider"],
							),
						},
						["providers", "routing", "problems", "roles", "authSecretSet", "workersAi", "status", "usage"],
					),
				),
			},
		},
		{
			method: "POST",
			path: P,
			operationId: "createAiProvider",
			tag: "AI",
			summary: "Add an Anthropic- or OpenAI-compatible gateway (admin, signed-in person)",
			description: "The token is encrypted at rest and never returned; responses carry `tokenSet` and `tokenHint`." + PERSON_ONLY,
			body: obj(
				{ ...providerFields, token: str({ description: "Write-only: never returned." }), id: str({ pattern: "^[a-z0-9-]{1,32}$" }) },
				["label", "wire", "baseUrl", "auth"],
			),
			responses: { 201: { ...providerOut, description: "Created" } },
			errors: [409],
		},
		{
			method: "PATCH",
			path: `${P}/:id`,
			operationId: "updateAiProvider",
			tag: "AI",
			summary: "Change a gateway (admin, signed-in person)",
			description:
				"`token`: a string replaces it, null clears it, absent keeps it. `headers` replaces the list; a secret header sent without a value keeps its stored value." +
				PERSON_ONLY,
			body: obj({ ...providerFields, token: nullable(str({ description: "Write-only." })), enabled: bool() }),
			responses: { 200: providerOut },
			errors: [409],
		},
		{
			method: "DELETE",
			path: `${P}/:id`,
			operationId: "deleteAiProvider",
			tag: "AI",
			summary: "Remove a gateway (admin, signed-in person; not while active)",
			responses: { 204: noContent("Removed") },
			errors: [409],
		},
		{
			method: "POST",
			path: `${P}/:id/discover`,
			operationId: "discoverAiProviderModels",
			tag: "AI",
			summary: "Fetch the gateway's model list and cache it (admin)",
			description: "`catalogue.status` says why a list is empty: no-discovery (404/405), auth-failed (401/403) or error. The gateway's response body is never echoed.",
			responses: { 200: providerOut },
		},
		{
			method: "PATCH",
			path: `${P}/:id/models`,
			operationId: "updateAiProviderModels",
			tag: "AI",
			summary: "Add or remove custom model ids, override capabilities (admin, signed-in person)",
			description: "Azure deployment names and Cloudflare AI Gateway ids go in `add`. In `caps`, null clears an override." + PERSON_ONLY,
			body: obj({
				add: arr(obj({ id: str(), label: str(), kind: strEnum(["chat", "embedding"]) }, ["id"]), { maxItems: 50 }),
				remove: arr(str(), { maxItems: 50 }),
				caps: arr(
					obj({ id: str(), tools: nullable(bool()), json: nullable(bool()), vision: nullable(bool()), embed: nullable(bool()) }, ["id"]),
					{ maxItems: 100 },
				),
			}),
			responses: { 200: providerOut },
		},
		{
			method: "POST",
			path: `${P}/:id/test`,
			operationId: "testAiProviderModel",
			tag: "AI",
			summary: "Probe one model: text, JSON, tool call, embeddings (admin)",
			description: "Results are stored as tested capabilities. Errors are redacted.",
			body: obj(
				{ modelId: str(), checks: arr(strEnum(["text", "json", "tools", "embed"]), { minItems: 1, maxItems: 4 }) },
				["modelId"],
			),
			responses: {
				200: json(
					obj(
						{
							results: arr(
								obj(
									{ check: strEnum(["text", "json", "tools", "embed"]), ok: bool(), ms: int(), error: str(), dims: int() },
									["check", "ok", "ms"],
								),
							),
							provider: ref("AiProvider"),
						},
						["results", "provider"],
					),
				),
			},
		},
		{
			method: "GET",
			path: "/api/v1/ai/routing",
			operationId: "getAiRouting",
			tag: "AI",
			summary: "Which model each AI role uses (admin)",
			responses: { 200: routingOut },
		},
		{
			method: "PATCH",
			path: "/api/v1/ai/routing",
			operationId: "updateAiRouting",
			tag: "AI",
			summary: "Pick models per role, activate a gateway, fallback and embeddings (admin, signed-in person)",
			description:
				"With a gateway active every role runs on it, except the ones kept on Workers AI: embeddings (`embeddings: \"workers-ai\"`) and the prompt-injection check (`injectionScanner: \"workers-ai\"`). " +
				"A pick that fails its role's check (tools for agent chat and auto-draft, JSON for triage) is refused with 422 `capability_check_failed` and `problems`, as is activating while any role has one." +
				PERSON_ONLY,
			body: obj({
				gatewayProviderId: nullable(str()),
				models: loose({}, "Role → model id, or null to clear."),
				default: nullable(str()),
				fallbackToWorkersAi: bool(),
				embeddings: strEnum(["gateway", "workers-ai", "off"]),
				injectionScanner: strEnum(["gateway", "workers-ai"], { description: "`workers-ai` keeps the prompt-injection check on Workers AI while a gateway is active." }),
			}),
			responses: { 200: routingOut },
			errors: [409, 422],
		},
		{
			method: "GET",
			path: `${P}/workers-ai/models`,
			operationId: "listWorkersAiModels",
			tag: "AI",
			summary: "The Workers AI model catalogue, and each role's model on it (admin)",
			description:
				"Text generation and embedding models from Cloudflare's model search, cached for an hour. Needs `CF_ANALYTICS_TOKEN` with Workers AI Read; " +
				"without it `source` is `fallback` and `models` is a short built-in list. `roles[].unlisted` is set when a role's model is no longer in the live catalogue, with a suggested `successor` (never applied automatically).",
			query: [
				q("task", strEnum(["Text Generation", "Text Embeddings"]), "Only models for this task."),
				q("search", str({ maxLength: 100 }), "Substring of the id or description."),
				q("refresh", strEnum(["1", "true"]), "Read through the cache (at most once every 30 seconds)."),
			],
			responses: {
				200: json(
					obj(
						{
							source: strEnum(["live", "fallback"]),
							fetchedAt: str({ format: "date-time" }),
							detail: nullable(str()),
							count: int(),
							models: arr(ref("WorkersAiModel")),
							roles: arr(
								obj(
									{
										role: strEnum(AI_ROLES),
										modelId: str(),
										unlisted: nullable(obj({ successor: nullable(str()) }, ["successor"])),
									},
									["role", "modelId", "unlisted"],
								),
							),
						},
						["source", "fetchedAt", "count", "models", "roles"],
					),
				),
			},
		},
		{
			method: "PATCH",
			path: `${P}/workers-ai/routing`,
			operationId: "updateWorkersAiRouting",
			tag: "AI",
			summary: "Pick the Workers AI model per role (admin, signed-in person)",
			description:
				"`models` maps a role to a `@cf/…` or `@hf/…` id, or null for the default. Used whenever a role runs on Workers AI: no active gateway, an exception, or fallback. " +
				"Checked like gateway picks: agent chat and auto-draft need verified function calling, triage verified JSON mode (run Test first when the catalogue doesn't say), embeddings a 1024-dimension embedding model. " +
				"The prompt-injection scanner's default is made for that check; another text model finds less. Changing the embeddings model re-indexes every mailbox, so it needs `confirmReindex: true` (else 422 `reindex_confirm_required`). " +
				"`SUMMARY_MODEL` applies only while summaries have no pick here." +
				PERSON_ONLY,
			body: obj({ models: loose({}, "Role → model id, or null for the default."), confirmReindex: bool() }, ["models"]),
			responses: {
				200: json(
					obj({ workersAi: ref("WorkersAiProvider"), status: ref("AiStatus"), reindex: bool() }, ["workersAi", "status", "reindex"]),
				),
			},
			errors: [422],
		},
		{
			method: "POST",
			path: `${P}/workers-ai/test`,
			operationId: "testWorkersAiModel",
			tag: "AI",
			summary: "Probe one Workers AI model: text, JSON mode, a tool call, embeddings (admin)",
			description: "Results are stored per model and count as verified capabilities when picking it for a role.",
			body: obj(
				{ modelId: str({ pattern: "^@(cf|hf)/" }), checks: arr(strEnum(["text", "json", "tools", "embed"]), { minItems: 1, maxItems: 4 }) },
				["modelId"],
			),
			responses: {
				200: json(
					obj(
						{
							results: arr(
								obj(
									{ check: strEnum(["text", "json", "tools", "embed"]), ok: bool(), ms: int(), error: str(), dims: int() },
									["check", "ok", "ms"],
								),
							),
							tested: nullable(loose({}, "What Test has found on this model so far.")),
						},
						["results", "tested"],
					),
				),
			},
			errors: [409],
		},
	];
}

const SEND: MailboxCapability[] = ["sendAs", "sendOnBehalf"];
const ORGANISE: MailboxCapability[] = ["organise"];
const RULES: MailboxCapability[] = ["manageRules"];
const SETTINGS: MailboxCapability[] = ["manageSettings"];
const MB = "/api/v1/mailboxes/:mailboxId";

const routes: RouteDef[] = [
	// ---- Meta
	{
		method: "GET",
		path: "/api/v1/openapi.json",
		operationId: "getOpenApiDocument",
		tag: "Meta",
		summary: "This OpenAPI document",
		public: true,
		responses: { 200: json({ type: "object", additionalProperties: true }, "OpenAPI 3.1 document") },
	},

	// ---- Me / config
	{
		method: "GET",
		path: "/api/v1/me",
		operationId: "getMe",
		tag: "Me/Config",
		summary: "The current caller, their role and per-mailbox capabilities",
		responses: {
			200: json(
				loose({
					email: nullable(str()),
					name: str(),
					authenticated: bool(),
					role: str(),
					mailboxes: nullable(arr(str())),
					capabilities: nullable(
						arr(
							obj({
								mailboxId: str(),
								role: str(),
								capabilities: arr(strEnum(MAILBOX_CAPABILITY_VALUES)),
							}),
						),
					),
					enforced: bool(),
					kind: nullable(strEnum(["user", "service"])),
					authMode: str(),
					authMethod: nullable(str()),
					userId: nullable(str()),
					isOwner: bool(),
					totpEnabled: bool(),
				}),
			),
		},
	},
	{
		method: "GET",
		path: "/api/v1/config",
		operationId: "getConfig",
		tag: "Me/Config",
		summary: "Served zones and configured mailbox addresses",
		responses: {
			200: json(
				obj({
					domains: arr(str()),
					emailAddresses: arr(str()),
					zones: arr(loose({ id: str(), domain: str(), name: str() })),
				}),
			),
		},
	},

	// ---- Branding
	{
		method: "GET",
		path: "/api/v1/branding",
		operationId: "getBranding",
		tag: "Branding",
		summary: "Instance name, tagline, accent colour and logo metadata",
		description: "Public: the sign-in page renders it.",
		public: true,
		responses: { 200: json(ref("Branding")) },
	},
	{
		method: "PUT",
		path: "/api/v1/branding",
		operationId: "updateBranding",
		tag: "Branding",
		summary: "Update branding (admin)",
		body: obj(
			{
				appName: str({ minLength: 1, maxLength: 40 }),
				tagline: nullable(str({ maxLength: 120 })),
				accentColor: str({ pattern: HEX_COLOR_PATTERN }),
			},
			undefined,
			{ additionalProperties: false },
		),
		responses: { 200: json(ref("Branding")) },
	},
	{
		method: "DELETE",
		path: "/api/v1/branding",
		operationId: "resetBranding",
		tag: "Branding",
		summary: "Reset branding to defaults (admin)",
		responses: { 200: json(ref("Branding")) },
	},
	{
		method: "GET",
		path: "/api/v1/branding/logo",
		operationId: "getBrandingLogo",
		tag: "Branding",
		summary: "The uploaded logo image",
		public: true,
		query: [q("v", str(), "Cache-busting version (logoUpdatedAt); a match makes the response immutable.")],
		responses: { 200: binary("image/*", "Logo image") },
		errors: [404],
	},
	{
		method: "PUT",
		path: "/api/v1/branding/logo",
		operationId: "uploadBrandingLogo",
		tag: "Branding",
		summary: "Upload a logo (admin)",
		body: obj(
			{
				content: str({ minLength: 1, contentEncoding: "base64", description: "Base64, no data-URL prefix. Max 512 KiB decoded." }),
				filename: str({ minLength: 1, maxLength: 255 }),
				type: str({ minLength: 1, maxLength: 120 }),
			},
			["content", "filename", "type"],
			{ additionalProperties: false },
		),
		responses: { 200: json(ref("Branding")) },
	},
	{
		method: "DELETE",
		path: "/api/v1/branding/logo",
		operationId: "deleteBrandingLogo",
		tag: "Branding",
		summary: "Remove the logo (admin)",
		responses: { 200: json(ref("Branding")) },
	},

	// ---- Preferences
	{
		method: "GET",
		path: "/api/v1/preferences",
		operationId: "getPreferences",
		tag: "Preferences",
		summary: "Instance-wide display, notification and sending preferences",
		responses: { 200: json(ref("Preferences")) },
	},
	{
		method: "PUT",
		path: "/api/v1/preferences",
		operationId: "updatePreferences",
		tag: "Preferences",
		summary: "Patch preferences (admin)",
		body: obj(
			{
				notifications: obj({ desktop: bool(), onlyImportant: bool(), playSound: bool() }, undefined, {
					additionalProperties: false,
				}),
				display: obj(
					{
						density: strEnum(["comfortable", "cozy", "compact"]),
						hideSignaturesInChat: bool(),
						previewText: bool(),
						readingPanePosition: strEnum(["right", "bottom", "off"]),
					},
					undefined,
					{ additionalProperties: false },
				),
				sending: obj(
					{ undoWindowEnabled: bool(), undoWindowSeconds: int({ minimum: 5, maximum: 120 }) },
					undefined,
					{ additionalProperties: false },
				),
			},
			undefined,
			{ additionalProperties: false },
		),
		responses: { 200: json(ref("Preferences")) },
	},

	// ---- AI summaries and the daily brief
	{
		method: "GET",
		path: "/api/v1/ai/settings",
		operationId: "getAiSettings",
		tag: "AI",
		summary: "Instance AI summary settings",
		responses: { 200: json(ref("AiSettings")) },
	},
	{
		method: "PUT",
		path: "/api/v1/ai/settings",
		operationId: "updateAiSettings",
		tag: "AI",
		summary: "Patch instance AI summary settings (admin)",
		body: obj(
			{
				summaries: bool(),
				bulkSummaries: bool(),
				bulkOneLiners: bool({ description: "Deprecated: the old name for bulkSummaries, still accepted." }),
				dailyCapPerMailbox: int({ minimum: 0, maximum: 5000 }),
				semantic: bool(),
				embedDailyCapPerMailbox: int({ minimum: 0, maximum: 20000 }),
			},
			undefined,
			{ additionalProperties: false },
		),
		responses: { 200: json(ref("AiSettings")) },
	},

	// ---- Bring-your-own AI gateway (admin)
	...aiProviderRouteDefs(),
	...cloudflareRouteDefs(),
	...licenceRouteDefs(),
	...cloudflareSetupRouteDefs(),
	{
		method: "GET",
		path: "/api/v1/me/assistant",
		operationId: "getAssistantPrefs",
		tag: "AI",
		summary: "My AI preferences: list one-liners and daily brief schedule",
		responses: { 200: json(ref("AssistantPrefs")) },
		errors: [409],
	},
	{
		method: "PUT",
		path: "/api/v1/me/assistant",
		operationId: "updateAssistantPrefs",
		tag: "AI",
		summary: "Patch my AI preferences (re-arms the brief alarm)",
		body: obj(
			{
				listSummaries: bool(),
				brief: obj(
					{
						enabled: bool(),
						time: str({ pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" }),
						timeZone: str(),
						email: bool(),
					},
					undefined,
					{ additionalProperties: false },
				),
			},
			undefined,
			{ additionalProperties: false },
		),
		responses: { 200: json(ref("AssistantPrefs")) },
		errors: [409],
	},
	{
		method: "GET",
		path: "/api/v1/me/brief",
		operationId: "getDailyBrief",
		tag: "AI",
		summary: "My latest daily brief, narrowed to mailboxes this caller may read",
		responses: { 200: json(ref("BriefState")) },
	},
	{
		method: "POST",
		path: "/api/v1/me/brief/generate",
		operationId: "generateDailyBrief",
		tag: "AI",
		summary: "Build my brief now (does not send the email)",
		responses: { 201: json(obj({ brief: nullable(ref("DailyBrief")), dismissed: bool() }), "Built") },
		errors: [409],
	},
	{
		method: "POST",
		path: "/api/v1/me/brief/:briefId/dismiss",
		operationId: "dismissDailyBrief",
		tag: "AI",
		summary: "Hide the Today card until the next brief",
		responses: { 200: json(ref("Status")) },
		errors: [409],
	},

	// ---- Web Push
	{
		method: "GET",
		path: "/api/v1/push/vapid-key",
		operationId: "getPushVapidKey",
		tag: "Notifications",
		summary: "The VAPID application server key to subscribe with (applicationServerKey)",
		responses: { 200: json(obj({ public_key: str() }, ["public_key"])) },
		errors: [503],
	},
	{
		method: "GET",
		path: "/api/v1/push/subscriptions",
		operationId: "listPushSubscriptions",
		tag: "Notifications",
		summary: "My devices registered for Web Push",
		responses: { 200: json(obj({ subscriptions: arr(ref("PushDevice")) }, ["subscriptions"])) },
		errors: [409],
	},
	{
		method: "POST",
		path: "/api/v1/push/subscriptions",
		operationId: "createPushSubscription",
		tag: "Notifications",
		summary: "Register this browser's PushSubscription (idempotent per endpoint)",
		body: obj(
			{
				endpoint: str({ format: "uri", description: "PushSubscription.endpoint; must be a known push service" }),
				keys: obj({ p256dh: str(), auth: str() }, ["p256dh", "auth"]),
				expirationTime: nullable(num()),
			},
			["endpoint", "keys"],
		),
		responses: { 201: json(ref("PushDevice"), "Registered") },
		errors: [409],
	},
	{
		method: "DELETE",
		path: "/api/v1/push/subscriptions",
		operationId: "deletePushSubscription",
		tag: "Notifications",
		summary: "Revoke one of my devices, by id or endpoint",
		body: obj({ id: str(), endpoint: str() }, undefined, { description: "Exactly one of id or endpoint." }),
		responses: { 200: json(ref("Status")) },
		errors: [404, 409],
	},
	{
		method: "GET",
		path: "/api/v1/push/preferences",
		operationId: "getPushPreferences",
		tag: "Notifications",
		summary: "My notification preferences",
		responses: { 200: json(ref("PushPrefs")) },
		errors: [409],
	},
	{
		method: "PUT",
		path: "/api/v1/push/preferences",
		operationId: "updatePushPreferences",
		tag: "Notifications",
		summary: "Patch my notification preferences",
		body: loose({}, "Any subset of PushPrefs; quietHours merges field by field, mailboxes per key."),
		responses: { 200: json(ref("PushPrefs")) },
		errors: [409],
	},
	{
		method: "POST",
		path: "/api/v1/push/test",
		operationId: "sendTestPush",
		tag: "Notifications",
		summary: "Send a test notification to every one of my devices",
		responses: {
			200: json(obj({ devices: int(), sent: int(), removed: int(), failed: int(), limited: bool() })),
		},
		errors: [404, 409, 429],
	},

	// ---- Access (admin)
	{
		method: "GET",
		path: "/api/v1/access",
		operationId: "listAccessGrants",
		tag: "Access",
		summary: "All grants, configured admins and the role vocabulary (admin)",
		responses: {
			200: json(
				loose({
					users: arr(ref("AccessGrant")),
					services: arr(ref("AccessGrant")),
					configuredAdmins: arr(str()),
					roles: arr(obj({ role: str(), capabilities: arr(str()) })),
					capabilities: arr(str()),
					fullAccessRole: str(),
					enforced: bool(),
				}),
			),
		},
	},
	{
		method: "PUT",
		path: "/api/v1/access",
		operationId: "putAccessGrant",
		tag: "Access",
		summary: "Create or replace a grant (admin)",
		body: obj(
			{
				id: str({ minLength: 1, description: "Email address, or a service token Client ID." }),
				kind: strEnum(["user", "service"]),
				role: strEnum(["admin", "member"]),
				mailboxes: arr(
					{
						oneOf: [
							email({ description: "Bare address: full access to that mailbox." }),
							obj(
								{
									id: email(),
									role: strEnum(MAILBOX_ROLE_VALUES),
									extra: arr(strEnum(MAILBOX_CAPABILITY_VALUES)),
									revoked: arr(strEnum(MAILBOX_CAPABILITY_VALUES)),
								},
								["id", "role"],
							),
						],
					},
					{ default: [] },
				),
				label: str({ maxLength: 80 }),
			},
			["id", "kind", "role"],
		),
		responses: { 200: json(ref("AccessGrant")) },
	},
	{
		method: "DELETE",
		path: "/api/v1/access/:kind/:id",
		operationId: "deleteAccessGrant",
		tag: "Access",
		summary: "Remove a grant (admin)",
		responses: { 204: noContent("Removed") },
	},
	{
		method: "GET",
		path: "/api/v1/access/audit",
		operationId: "listInstanceAudit",
		tag: "Access",
		summary: "Deployment-wide audit log, newest first (admin)",
		query: [AUDIT_LIMIT, ...AUDIT_FILTERS],
		responses: { 200: json(arr(ref("AuditEntry"))) },
	},

	// ---- Mailboxes
	{
		method: "GET",
		path: "/api/v1/mailboxes",
		operationId: "listMailboxes",
		tag: "Mailboxes",
		summary: "Mailboxes the caller can reach",
		query: [
			q("domain", str(), "Only mailboxes on this domain."),
			q("include", strEnum(["settings"]), "Include each mailbox's settings."),
		],
		responses: { 200: json(arr(ref("Mailbox"))) },
	},
	{
		method: "POST",
		path: "/api/v1/mailboxes",
		operationId: "createMailbox",
		tag: "Mailboxes",
		summary: "Create a mailbox (admin)",
		body: obj(
			{ email: email(), name: str({ minLength: 1 }), settings: ref("MailboxSettingsPatch") },
			["email", "name"],
		),
		responses: { 201: json(ref("Mailbox"), "Created") },
		errors: [409],
	},
	{
		method: "GET",
		path: MB,
		operationId: "getMailbox",
		tag: "Mailboxes",
		summary: "One mailbox with its settings",
		responses: { 200: json(ref("Mailbox")) },
	},
	{
		method: "PUT",
		path: MB,
		operationId: "updateMailbox",
		tag: "Mailboxes",
		summary: "Update mailbox settings",
		capability: SETTINGS,
		body: obj({ settings: ref("MailboxSettingsPatch") }, ["settings"]),
		responses: { 200: json(ref("Mailbox")) },
	},
	{
		method: "PUT",
		path: `${MB}/look`,
		operationId: "updateMailboxLook",
		tag: "Mailboxes",
		summary: "Change a mailbox's picture and internal name",
		description:
			"Shown inside the app to everyone with the mailbox, never to recipients. Omitted fields are unchanged. Any kind here removes an uploaded picture; to set one, upload it. look is null when nothing is chosen.",
		capability: SETTINGS,
		body: obj({
			name: nullable(str({ maxLength: 60 })),
			kind: strEnum(["auto", "icon", "text"]),
			icon: nullable(strEnum([...MAILBOX_ICONS])),
			text: nullable(str({ description: "One or two letters, or an emoji." })),
			color: nullable(str({ pattern: "^#[0-9a-fA-F]{6}$" })),
		}),
		responses: { 200: json(obj({ look: nullable(ref("MailboxLook")) }, ["look"])) },
	},
	{
		method: "PUT",
		path: `${MB}/look/image`,
		operationId: "putMailboxLookImage",
		tag: "Mailboxes",
		summary: "Upload a mailbox's picture, base64",
		description: "PNG, JPEG or WebP, up to 256 KB. Square works best.",
		capability: SETTINGS,
		body: obj({ content: str() }, ["content"]),
		responses: { 200: json(obj({ look: nullable(ref("MailboxLook")) }, ["look"])) },
	},
	{
		method: "GET",
		path: `${MB}/look/image`,
		operationId: "getMailboxLookImage",
		tag: "Mailboxes",
		summary: "A mailbox's uploaded picture",
		query: [q("v", str(), "Version, from imageUrl. Lets the response be cached.")],
		responses: { 200: binary("image/*", "The picture") },
		errors: [404],
	},
	{
		method: "DELETE",
		path: MB,
		operationId: "deleteMailbox",
		tag: "Mailboxes",
		summary: "Delete a mailbox and its mail (admin)",
		responses: { 204: noContent("Deleted") },
	},
	{
		method: "GET",
		path: `${MB}/state`,
		operationId: "getMailboxState",
		tag: "Mailboxes",
		summary: "Change counters for polling (uncacheable)",
		responses: { 200: json(loose()) },
	},

	// ---- Delegates
	{
		method: "GET",
		path: `${MB}/delegates`,
		operationId: "listMailboxDelegates",
		tag: "Delegates",
		summary: "Everyone who can reach this mailbox, and how far",
		capability: ["manageDelegates"],
		responses: {
			200: json(
				loose({
					delegates: arr(loose()),
					roles: arr(obj({ role: str(), capabilities: arr(str()) })),
					fullAccessRole: str(),
				}),
			),
		},
	},
	{
		method: "PUT",
		path: `${MB}/delegates`,
		operationId: "putMailboxDelegate",
		tag: "Delegates",
		summary: "Grant or change one delegate's access to this mailbox",
		capability: ["manageDelegates"],
		body: obj(
			{
				id: str({ minLength: 1 }),
				kind: strEnum(["user", "service"], { default: "user" }),
				role: strEnum(MAILBOX_ROLE_VALUES),
				extra: arr(strEnum(MAILBOX_CAPABILITY_VALUES)),
				revoked: arr(strEnum(MAILBOX_CAPABILITY_VALUES)),
				label: str({ maxLength: 80 }),
			},
			["id", "role"],
		),
		responses: { 200: json(loose({ id: str(), kind: str(), role: str() })) },
	},
	{
		method: "DELETE",
		path: `${MB}/delegates/:kind/:id`,
		operationId: "deleteMailboxDelegate",
		tag: "Delegates",
		summary: "Remove a delegate from this mailbox",
		capability: ["manageDelegates"],
		responses: { 204: noContent("Removed") },
	},

	// ---- Emails
	{
		method: "GET",
		path: `${MB}/emails`,
		operationId: "listEmails",
		tag: "Emails",
		summary: "List messages",
		description:
			"With `folder`, returns `{emails, totalCount}`; without, a bare array. `threaded=true` (with a folder) groups by conversation.",
		capability: ["read"],
		query: [
			FOLDER,
			q("thread_id", str()),
			q("threaded", bool()),
			PAGE,
			LIMIT,
			SORT_COLUMN,
			SORT_DIRECTION,
			...FLAG_FILTERS,
		],
		responses: { 200: json({ oneOf: [ref("EmailPage"), arr(ref("Email"))] }) },
	},
	{
		method: "POST",
		path: `${MB}/emails`,
		operationId: "sendEmail",
		tag: "Emails",
		summary: "Send a message now",
		description:
			"Every send passes the pre-send gate: Cloudflare's per-message limits, the mailbox's send caps (429), and suppressions. Transactional (the default): recipients that hard-bounced or complained are dropped and listed in `suppressed`; unsubscribed ones are sent to and listed in `suppression_warnings`. `transactional:false`/`list:true`: every suppressed recipient is dropped, the message gets List-Unsubscribe (one-click) and List-Id, and the send is refused with 423 `bulk_paused` while the domain's spam-rate breaker is tripped. No deliverable To recipient left: 422 `all_suppressed`. Held for approval: an API token or OAuth app on a mailbox whose `agentSend.mode` is `approve` (the default), or one without `mail:send:auto` on an `auto` mailbox, gets 202 `{status:\"pending_approval\", approval_id, approval_url}` and nothing is sent until a person approves it. `draft_only` refuses with 403. Browser sessions are never held.",
		capability: SEND,
		body: ref("SendEmailRequest"),
		responses: { 202: json({ oneOf: [ref("SendAccepted"), ref("PendingApproval")] }, "Accepted for delivery, or held for approval") },
		errors: [413, 422, 423, 429],
	},
	{
		method: "POST",
		path: `${MB}/emails/bulk`,
		operationId: "bulkEmailAction",
		tag: "Emails",
		summary: "Apply one action to many messages",
		description:
			"The capability checked follows `action`: read/unread/star/unstar/move/label/unlabel need organise, delete/restore need delete, delete_permanently needs deletePermanently.",
		capability: ORGANISE,
		body: obj(
			{
				action: strEnum(BULK_ACTIONS),
				ids: arr(str({ minLength: 1 }), { minItems: 1, maxItems: 500 }),
				folder_id: str({ description: "Required for `move`." }),
				label_id: str({ description: "Required for `label` and `unlabel`." }),
			},
			["action", "ids"],
		),
		responses: {
			200: json(obj({ affected: int(), trashed: int(), deleted: int() }, ["affected"])),
		},
	},
	{
		method: "GET",
		path: `${MB}/emails/:id`,
		operationId: "getEmail",
		tag: "Emails",
		summary: "One message with body and attachments",
		description:
			"`id` is the message's row id or its RFC Message-ID (URL-encoded), so a draft's `in_reply_to` can be read directly. A row id wins when both match.",
		capability: ["read"],
		responses: { 200: json(ref("Email")) },
	},
	{
		method: "PUT",
		path: `${MB}/emails/:id`,
		operationId: "updateEmail",
		tag: "Emails",
		summary: "Set read / starred",
		capability: ORGANISE,
		body: obj({ read: bool(), starred: bool() }),
		responses: { 200: json(ref("Email")) },
	},
	{
		method: "DELETE",
		path: `${MB}/emails/:id`,
		operationId: "deleteEmail",
		tag: "Emails",
		summary: "Move to Trash, or destroy if already in Trash/Spam",
		description: "`?permanent=1` destroys outright and also needs deletePermanently.",
		capability: ["delete"],
		query: [q("permanent", strEnum(["1"]), "Skip Trash and destroy.")],
		responses: { 200: json(ref("Status"), "Trashed"), 204: noContent("Destroyed") },
	},
	{
		method: "POST",
		path: `${MB}/emails/:id/restore`,
		operationId: "restoreEmail",
		tag: "Emails",
		summary: "Restore a message from Trash",
		capability: ["delete"],
		responses: { 200: json(ref("Status")) },
	},
	{
		method: "POST",
		path: `${MB}/emails/:id/move`,
		operationId: "moveEmail",
		tag: "Emails",
		summary: "Move a message to a folder",
		capability: ORGANISE,
		body: obj({ folderId: str() }, ["folderId"]),
		responses: { 200: json(ref("Status")) },
	},
	{
		method: "POST",
		path: `${MB}/emails/:id/reply`,
		operationId: "replyToEmail",
		tag: "Emails",
		summary: "Reply to a message (threading derived server-side)",
		description: "Held for approval: an API token or OAuth app on a mailbox whose `agentSend.mode` is `approve` (the default), or one without `mail:send:auto` on an `auto` mailbox, gets 202 `{status:\"pending_approval\", approval_id, approval_url}` and nothing is sent until a person approves it. `draft_only` refuses with 403. Browser sessions are never held.",
		capability: SEND,
		body: ref("SendEmailRequest"),
		responses: { 202: json({ oneOf: [ref("SendAccepted"), ref("PendingApproval")] }, "Accepted for delivery, or held for approval") },
		errors: [413, 429],
	},
	{
		method: "POST",
		path: `${MB}/emails/:id/forward`,
		operationId: "forwardEmail",
		tag: "Emails",
		summary: "Forward a message",
		description: "The original is sent under your note as it was received: its HTML, its inline images and its attachments (while they fit; the rest are named in the header), under a `---------- Forwarded message ---------` block. The note (`html`, `text` or `markdown`) is optional. Pass `include_original: false` to send only the posted body. Including the original needs read access (token scope `mail:read`); a token without it gets 403 unless it sends its own body with `include_original` unset or false, which then goes out without the original. Held for approval: an API token or OAuth app on a mailbox whose `agentSend.mode` is `approve` (the default), or one without `mail:send:auto` on an `auto` mailbox, gets 202 `{status:\"pending_approval\", approval_id, approval_url}` and nothing is sent until a person approves it. `draft_only` refuses with 403. Browser sessions are never held.",
		capability: SEND,
		body: {
			allOf: [
				ref("SendEmailRequest"),
				obj({
					include_original: bool({ description: "false sends only the posted body. Default true." }),
				}),
			],
			description:
				"The note (`html`, `text` or `markdown`) is optional: without one the original is the whole message. With `include_original: false` one of them is required. `html` and `markdown` can't both be set (400).",
		},
		responses: { 202: json({ oneOf: [ref("SendAccepted"), ref("PendingApproval")] }, "Accepted for delivery, or held for approval") },
		errors: [413, 429],
	},
	{
		method: "PUT",
		path: `${MB}/emails/:id/priority`,
		operationId: "setEmailPriority",
		tag: "Emails",
		summary: "Set or clear priority",
		capability: ORGANISE,
		body: obj({ priority: nullable(strEnum(["high", "low"])) }, ["priority"]),
		responses: { 200: json(ref("Email")) },
	},
	{
		method: "POST",
		path: `${MB}/emails/:id/not-spam`,
		operationId: "markNotSpam",
		tag: "Emails",
		summary: "Move out of Spam and allow the sender",
		capability: ORGANISE,
		responses: { 200: json(loose()) },
	},
	{
		method: "GET",
		path: `${MB}/emails/:id/delivery-events`,
		operationId: "listDeliveryEvents",
		tag: "Emails",
		summary: "Delivery timeline for a sent message",
		capability: ["read"],
		responses: { 200: json(obj({ events: arr(ref("DeliveryEvent")) }, ["events"])) },
	},
	{
		method: "GET",
		path: `${MB}/emails/:emailId/attachments/:attachmentId`,
		operationId: "getAttachment",
		tag: "Emails",
		summary: "Download an attachment",
		capability: ["read"],
		query: [q("disposition", strEnum(["inline", "attachment"]), "Ask for inline display (honoured for safe types only).")],
		responses: { 200: binary("application/octet-stream", "Attachment bytes") },
	},
	{
		method: "GET",
		path: `${MB}/emails/:id/original`,
		operationId: "getEmailOriginal",
		tag: "Emails",
		summary: "Download the message as it arrived (.eml)",
		description:
			"The original bytes of an inbound or imported message, as `message/rfc822`. 404 with `stored_original: false` for mail this app sent and mail received before originals were kept (1.8.0).",
		capability: ["read"],
		responses: { 200: binary("message/rfc822", "The original message") },
	},
	{
		method: "GET",
		path: `${MB}/storage`,
		operationId: "getMailboxStorage",
		tag: "Mailboxes",
		summary: "How much this mailbox stores, and how close it is to the database limit",
		description:
			"`database_bytes` counts toward the Durable Object limit (`database_limit_bytes`, 10 GB on Workers Paid). Attachments and originals are stored in R2 and don't count.",
		capability: ["read"],
		responses: {
			200: json(
				obj(
					{
						database_bytes: int(),
						database_limit_bytes: int(),
						messages: int(),
						attachment_bytes: int(),
						original_bytes: int(),
						originals: int(),
					},
					["database_bytes", "database_limit_bytes", "messages", "attachment_bytes", "original_bytes", "originals"],
				),
			),
		},
	},
	{
		method: "POST",
		path: `${MB}/trash/empty`,
		operationId: "emptyTrash",
		tag: "Emails",
		summary: "Destroy everything in Trash",
		capability: ["deletePermanently"],
		responses: { 200: json(obj({ deleted: int() }, ["deleted"])) },
	},
	{
		method: "POST",
		path: `${MB}/mark-all-read`,
		operationId: "markAllRead",
		tag: "Emails",
		summary: "Mark everything (or one folder/label) read",
		capability: ORGANISE,
		body: obj({ folder: str({ minLength: 1 }), label_id: str({ minLength: 1 }) }),
		bodyOptional: true,
		responses: { 200: json(ref("Affected")) },
	},

	// ---- Drafts
	{
		method: "POST",
		path: `${MB}/drafts`,
		operationId: "saveDraft",
		tag: "Drafts",
		summary: "Create or update a draft",
		description: "Pass `draft_id` to update; 200 on update, 201 on create.",
		capability: ["draft"],
		body: obj(
			{
				to: str(),
				cc: str(),
				bcc: str(),
				subject: str(),
				body: str({ description: "HTML, or plain text (stored as paragraphs and lists). Exactly one of `body` or `markdown`." }),
				markdown: str({ maxLength: MARKDOWN_MAX_CHARS, description: "The body as Markdown, stored as the editor's HTML. Same rules as `markdown` on a send." }),
				in_reply_to: str(),
				thread_id: str(),
				draft_id: str(),
				attachments: arr(ref("AttachmentPayload")),
				replace_attachments: bool({ description: "Whether `attachments` replaces the stored set. Inline parts the new `body` still shows by `cid:` are kept unless `attachments` brings its own." }),
			},
			undefined,
			// Exactly one: both match both branches, neither matches none.
			{ oneOf: [obj({ body: str() }, ["body"]), obj({ markdown: str() }, ["markdown"])] },
		),
		responses: {
			200: json(loose({ id: str(), status: str({ const: "draft" }) }), "Updated"),
			201: json(
				obj({ id: str(), status: str({ const: "draft" }), subject: str(), recipient: str(), date: str() }),
				"Created",
			),
		},
		errors: [413],
	},

	// ---- Threads
	{
		method: "GET",
		path: `${MB}/threads/:threadId`,
		operationId: "getThread",
		tag: "Threads",
		summary: "Messages in a conversation",
		capability: ["read"],
		query: [FOLDER],
		responses: { 200: json(arr(ref("Email"))) },
	},
	{
		method: "GET",
		path: `${MB}/threads/:threadId/summary`,
		operationId: "getThreadSummary",
		tag: "AI",
		summary: "AI summary of a conversation (one line plus up to 3 bullets)",
		description:
			"Generated in the background after mail is stored, and only regenerated when the message count changes. Null for Spam/Trash, bulk mail with bulk summaries off, messages with almost no text, or before generation. Plain display text from a model: untrusted.",
		capability: ["read"],
		responses: { 200: json(obj({ summary: nullable(ref("ThreadSummary")) }, ["summary"])) },
	},
	{
		method: "POST",
		path: `${MB}/threads/:threadId/summary/refresh`,
		operationId: "refreshThreadSummary",
		tag: "AI",
		summary: "Queue a summary regeneration (no-op if the count is unchanged)",
		capability: ["read"],
		responses: { 202: json(obj({ queued: bool() }, ["queued"]), "Queued") },
	},
	{
		method: "POST",
		path: `${MB}/threads/:threadId/summary/generate`,
		operationId: "generateThreadSummary",
		tag: "AI",
		summary: "Generate a conversation's summary now (the reader's Summarize button)",
		description:
			"One model call, counted against the mailbox's daily cap; returns the stored summary without a call when it is already current. `summary` is null when the conversation has too little text. 429 `summary_cap` once the cap is spent, 404 when nothing countable remains (Spam/Trash), 503 `summaries_off` when summaries are off or `summary_failed` when the model failed (left queued for the background retry).",
		capability: ["read"],
		errors: [429, 503],
		responses: { 200: json(obj({ summary: nullable(ref("ThreadSummary")) }, ["summary"])) },
	},
	{
		method: "POST",
		path: `${MB}/compose/assist`,
		operationId: "composeAssist",
		tag: "AI",
		summary: "Write with AI: draft, rewrite or suggest a subject",
		description:
			"One model call (role `compose_assist`), counted under the Agent feature. `write` drafts a body from `instructions`; `rewrite` rewords `text` " +
			"to the chosen `tone` and `length`, keeping its facts; `subject` suggests a subject line for `text`. `inReplyTo` (an email id or Message-ID in " +
			"this mailbox) adds the message being answered as context, fenced as untrusted content. Returns plain text; nothing is saved or sent. " +
			"503 `ai_unavailable` when no model can serve the role or `assist_timeout` when it took too long; 502 `assist_failed` when it returned nothing usable.",
		capability: ["draft"],
		body: obj(
			{
				action: strEnum(["write", "rewrite", "subject"]),
				instructions: str({ maxLength: 1000, description: "What to write (required for `write`), or how to change the draft." }),
				text: str({ maxLength: 8000, description: "The draft so far, plain text (required for `rewrite` and `subject`)." }),
				tone: strEnum(["neutral", "friendly", "formal"]),
				length: strEnum(["short", "medium", "long"]),
				inReplyTo: str({ maxLength: 320 }),
				subject: str({ maxLength: 400 }),
			},
			["action"],
			{ additionalProperties: false },
		),
		errors: [502, 503],
		responses: {
			200: json(
				obj(
					{
						action: strEnum(["write", "rewrite", "subject"]),
						text: str({ description: "The suggested body, plain text (write, rewrite)." }),
						subject: str({ description: "The suggested subject line (subject)." }),
					},
					["action"],
				),
			),
		},
	},
	{
		method: "POST",
		path: `${MB}/threads/:threadId/read`,
		operationId: "markThreadRead",
		tag: "Threads",
		summary: "Mark a conversation read",
		capability: ORGANISE,
		responses: { 200: json(ref("Status")) },
	},
	{
		method: "POST",
		path: `${MB}/threads/:threadId/mute`,
		operationId: "muteThread",
		tag: "Threads",
		summary: "Mute a conversation",
		capability: ORGANISE,
		responses: { 200: json(obj({ muted: bool() })) },
	},
	{
		method: "DELETE",
		path: `${MB}/threads/:threadId/mute`,
		operationId: "unmuteThread",
		tag: "Threads",
		summary: "Unmute a conversation",
		capability: ORGANISE,
		responses: { 200: json(obj({ muted: bool() })) },
	},
	{
		method: "GET",
		path: `${MB}/muted-threads`,
		operationId: "listMutedThreads",
		tag: "Threads",
		summary: "Muted conversations",
		capability: ["read"],
		responses: { 200: json(arr(loose())) },
	},

	// ---- Folders
	{
		method: "GET",
		path: `${MB}/folders`,
		operationId: "listFolders",
		tag: "Folders",
		summary: "Folders with unread counts",
		responses: { 200: json(arr(ref("Folder"))) },
	},
	{
		method: "POST",
		path: `${MB}/folders`,
		operationId: "createFolder",
		tag: "Folders",
		summary: "Create a folder",
		capability: ORGANISE,
		body: obj({ name: str() }, ["name"]),
		responses: { 201: json(ref("Folder"), "Created") },
		errors: [409],
	},
	{
		method: "PUT",
		path: `${MB}/folders/:id`,
		operationId: "renameFolder",
		tag: "Folders",
		summary: "Rename a folder",
		capability: ORGANISE,
		body: obj({ name: str() }, ["name"]),
		responses: { 200: json(ref("Folder")) },
	},
	{
		method: "DELETE",
		path: `${MB}/folders/:id`,
		operationId: "deleteFolder",
		tag: "Folders",
		summary: "Delete a custom folder (contents move to the inbox)",
		capability: ORGANISE,
		responses: {
			200: json(obj({ status: str({ const: "deleted" }), relocated: int(), movedTo: str() })),
		},
	},

	// ---- Search
	{
		method: "GET",
		path: `${MB}/search`,
		operationId: "searchEmails",
		tag: "Search",
		summary: "Search with the advanced query syntax",
		capability: ["read"],
		query: [
			q("query", str(), "Search query; supports operators such as from:, in:, has:attachment, OR, -negation."),
			q("folder", str(), "Scope when the query names no folder."),
			q(
				"mode",
				strEnum(["fts", "hybrid"]),
				"`hybrid` merges full-text and semantic (vector) results by reciprocal rank fusion; the response then carries `semantic` (false when it fell back to full-text) and is not paged.",
			),
			PAGE,
			LIMIT,
		],
		responses: { 200: json(ref("EmailPage")) },
	},
	{
		method: "GET",
		path: `${MB}/semantic`,
		operationId: "getSemanticStatus",
		tag: "Search",
		summary: "Semantic index status for this mailbox: messages indexed, queued, and today's usage",
		capability: ["read"],
		responses: {
			200: json(
				obj({
					indexed: int(),
					queued: int(),
					pendingDeletes: int(),
					today: obj({ embeddings: int(), queries: int() }),
				}),
			),
		},
	},
	{
		method: "GET",
		path: "/api/v1/approvals",
		operationId: "listAllSendApprovals",
		tag: "Approvals",
		summary: "Held sends across every mailbox you can read (up to 50), newest first",
		description: "Each item names its `mailbox` and `approval_url`. `mailboxes_checked` lists what was read; `truncated` is true when you can read more than 50.",
		query: [q("status", strEnum(["pending", "sending", "sent", "sent_unconfirmed", "rejected", "failed", "all"]), "Default pending."), LIMIT],
		responses: {
			200: json(obj({ approvals: arr(ref("SendApproval")), mailboxes_checked: arr(str()), truncated: bool() }, ["approvals", "mailboxes_checked", "truncated"])),
		},
	},
	{
		method: "GET",
		path: "/api/v1/approvals/:id",
		operationId: "findSendApproval",
		tag: "Approvals",
		summary: "One held send by id, in whichever readable mailbox holds it",
		description: "Includes each sent message's delivery status once approved.",
		responses: { 200: json(obj({ approval: ref("SendApproval") }, ["approval"])) },
	},
	{
		method: "GET",
		path: "/api/v1/send-policies",
		operationId: "listSendPolicies",
		tag: "Approvals",
		summary: "Each readable mailbox's agent send mode, skip-approval list, and what happens to your sends",
		description:
			"`your_sends`: `sent` (goes out directly), `held` (waits for a person unless every recipient is on `skip_approval`), `refused` (draft_only) or `not_allowed` (no send capability). A send is sent directly only when the mode is `auto` AND the credential holds `mail:send:auto`. Read only; change it in the mailbox settings.",
		responses: {
			200: json(
				obj(
					{
						credential_may_auto_send: nullable(bool({ description: "The token or app holds mail:send:auto. Null for a browser session (never held)." })),
						policies: arr(
							obj(
								{
									mailbox: str(),
									mode: strEnum(["draft_only", "approve", "auto"]),
									skip_approval: arr(str()),
									allowed_recipients: nullable(arr(str())),
									your_sends: strEnum(["sent", "held", "refused", "not_allowed"]),
								},
								["mailbox", "mode", "skip_approval", "allowed_recipients", "your_sends"],
							),
						),
					},
					["credential_may_auto_send", "policies"],
				),
			),
		},
	},
	{
		method: "GET",
		path: "/api/v1/search",
		operationId: "searchAllMailboxes",
		tag: "Search",
		summary: "Hybrid search across every readable mailbox (up to 20)",
		description:
			"Full-text and semantic results merged by reciprocal rank fusion. Only mailboxes the caller may read are searched; " +
			"`semantic` is false (with `fallback`) when the vector index is unavailable, disabled or failed, and results are then full-text only.",
		query: [
			q("q", str(), "Query text."),
			q("mode", strEnum(["fts", "hybrid"]), "Default hybrid."),
			q("mailbox", str(), "One readable mailbox, or `*` (default) for all."),
			q("product", str(), "Product ids or slugs, comma-separated or repeated."),
			q("folder", str(), "Scope the full-text side; `anywhere` includes Trash and Spam."),
			q("limit", int({ minimum: 1, maximum: 50 }), "Default 25."),
		],
		responses: {
			200: json(
				obj({
					results: arr(loose({ mailboxId: str(), id: str(), matched: arr(strEnum(["fts", "vector"])), score: num() })),
					semantic: bool(),
					fallback: strEnum(["unavailable", "disabled", "error"]),
					mode: strEnum(["fts", "hybrid"]),
					mailboxes: arr(str()),
					truncated: arr(str()),
				}),
			),
		},
	},
	{
		method: "POST",
		path: "/api/v1/ask",
		operationId: "askInbox",
		tag: "Search",
		summary: "Ask a question; get an answer cited from your mail",
		description:
			"Retrieves the most relevant passages with hybrid search and answers with the agent model. Citations `[n]` in `answer` map to " +
			"`citations[]`, each with an `href` deep link (`?m=`). When the mail does not answer the question, `insufficient` is true. " +
			"Passages are third-party content, fenced in the prompt; treat the answer as untrusted model output.",
		body: obj(
			{
				question: str({ minLength: 1, maxLength: 500 }),
				mailbox: str({ description: "One readable mailbox, or `*` (default) for all." }),
				product: { oneOf: [str(), arr(str())] },
			},
			["question"],
			{ additionalProperties: false },
		),
		responses: {
			200: json(
				obj({
					question: str(),
					answer: str(),
					insufficient: bool(),
					semantic: bool(),
					citations: arr(
						loose({
							n: int(),
							mailbox: str(),
							email_id: str(),
							thread_id: nullable(str()),
							subject: str(),
							href: str(),
						}),
					),
					sources: arr(loose({ n: int(), mailboxId: str(), email_id: str() })),
					mailboxes: arr(str()),
				}),
			),
		},
		errors: [503],
	},
	{
		method: "GET",
		path: "/api/v1/ai/semantic",
		operationId: "getSemanticAvailability",
		tag: "AI",
		summary: "Whether semantic search is available (index bound, AI bound, enabled)",
		responses: { 200: json(obj({ available: bool(), bound: bool(), enabled: bool() })) },
	},

	// ---- Labels
	{
		method: "GET",
		path: `${MB}/labels`,
		operationId: "listLabels",
		tag: "Labels",
		summary: "Labels with counts",
		responses: { 200: json(arr(ref("Label"))) },
	},
	{
		method: "POST",
		path: `${MB}/labels`,
		operationId: "createLabel",
		tag: "Labels",
		summary: "Create a label",
		capability: ORGANISE,
		body: obj(
			{
				name: str({ minLength: 1, maxLength: 100 }),
				color: str({ pattern: HEX_COLOR_PATTERN }),
				parent_id: nullable(str()),
				sort_order: int(),
			},
			["name"],
		),
		responses: { 201: json(ref("Label"), "Created") },
		errors: [409],
	},
	{
		method: "PUT",
		path: `${MB}/labels/:labelId`,
		operationId: "updateLabel",
		tag: "Labels",
		summary: "Update a label",
		capability: ORGANISE,
		body: obj(
			{
				name: str({ minLength: 1, maxLength: 100 }),
				color: str({ pattern: HEX_COLOR_PATTERN }),
				parent_id: nullable(str()),
				sort_order: int(),
			},
			undefined,
			{ minProperties: 1 },
		),
		responses: { 200: json(ref("Label")) },
	},
	{
		method: "DELETE",
		path: `${MB}/labels/:labelId`,
		operationId: "deleteLabel",
		tag: "Labels",
		summary: "Delete a label",
		capability: ORGANISE,
		responses: { 204: noContent("Deleted") },
	},
	{
		method: "GET",
		path: `${MB}/labels/:labelId/emails`,
		operationId: "listLabelEmails",
		tag: "Labels",
		summary: "Messages carrying a label",
		capability: ["read"],
		query: [...FLAG_FILTERS, PAGE, LIMIT, SORT_COLUMN, SORT_DIRECTION],
		responses: { 200: json(ref("EmailPage")) },
	},
	{
		method: "GET",
		path: `${MB}/emails/:id/labels`,
		operationId: "listEmailLabels",
		tag: "Labels",
		summary: "Labels on one message",
		capability: ["read"],
		responses: { 200: json(arr(ref("EmailLabel"))) },
	},
	{
		method: "PUT",
		path: `${MB}/emails/:id/labels`,
		operationId: "setEmailLabels",
		tag: "Labels",
		summary: "Replace the labels on a message",
		capability: ORGANISE,
		body: obj({ label_ids: arr(str({ minLength: 1 }), { maxItems: 50 }) }, ["label_ids"]),
		responses: { 200: json(arr(ref("EmailLabel"))) },
	},
	{
		method: "POST",
		path: `${MB}/emails/:id/labels`,
		operationId: "addEmailLabel",
		tag: "Labels",
		summary: "Add a label to a message",
		capability: ORGANISE,
		body: obj({ label_id: str({ minLength: 1 }) }, ["label_id"]),
		responses: { 200: json(ref("Status")) },
	},
	{
		method: "DELETE",
		path: `${MB}/emails/:id/labels/:labelId`,
		operationId: "removeEmailLabel",
		tag: "Labels",
		summary: "Remove a label from a message",
		capability: ORGANISE,
		responses: { 204: noContent("Removed") },
	},

	// ---- Signatures
	{
		method: "GET",
		path: `${MB}/signatures`,
		operationId: "listSignatures",
		tag: "Signatures",
		summary: "Signatures",
		capability: ["read"],
		responses: { 200: json(arr(ref("Signature"))) },
	},
	{
		method: "GET",
		path: `${MB}/signatures/default`,
		operationId: "getDefaultSignature",
		tag: "Signatures",
		summary: "The default signature, if any",
		capability: ["read"],
		responses: { 200: json(obj({ signature: nullable(ref("Signature")) }, ["signature"])) },
	},
	{
		method: "POST",
		path: `${MB}/signatures`,
		operationId: "createSignature",
		tag: "Signatures",
		summary: "Create a signature",
		capability: SETTINGS,
		body: obj(
			{
				name: str({ minLength: 1, maxLength: 100 }),
				body_html: str({ maxLength: 50_000 }),
				is_default: bool(),
			},
			["name", "body_html"],
		),
		responses: { 201: json(ref("Signature"), "Created") },
	},
	{
		method: "PUT",
		path: `${MB}/signatures/:signatureId`,
		operationId: "updateSignature",
		tag: "Signatures",
		summary: "Update a signature",
		capability: SETTINGS,
		body: obj(
			{
				name: str({ minLength: 1, maxLength: 100 }),
				body_html: str({ maxLength: 50_000 }),
				is_default: bool(),
			},
			undefined,
			{ minProperties: 1 },
		),
		responses: { 200: json(ref("Signature")) },
	},
	{
		method: "DELETE",
		path: `${MB}/signatures/:signatureId`,
		operationId: "deleteSignature",
		tag: "Signatures",
		summary: "Delete a signature",
		capability: SETTINGS,
		responses: { 204: noContent("Deleted") },
	},

	// ---- Snooze
	{
		method: "GET",
		path: `${MB}/snoozed`,
		operationId: "listSnoozed",
		tag: "Snooze",
		summary: "Snoozed messages",
		capability: ["read"],
		responses: { 200: json(arr(ref("Email"))) },
	},
	{
		method: "POST",
		path: `${MB}/emails/:id/snooze`,
		operationId: "snoozeEmail",
		tag: "Snooze",
		summary: "Snooze a message",
		description: "Provide exactly one of `until` (ISO timestamp in the future) or `delay_seconds`.",
		capability: ORGANISE,
		body: obj({
			until: str({ format: "date-time" }),
			delay_seconds: int({ minimum: 1, maximum: 365 * 24 * 60 * 60 }),
		}),
		responses: { 200: json(ref("Email")) },
	},
	{
		method: "DELETE",
		path: `${MB}/emails/:id/snooze`,
		operationId: "unsnoozeEmail",
		tag: "Snooze",
		summary: "Wake a snoozed message",
		capability: ORGANISE,
		responses: { 200: json(ref("Email")) },
	},

	// ---- Calendars and contacts
	{
		method: "GET",
		path: `${MB}/calendars`,
		operationId: "listCalendars",
		tag: "Calendar",
		summary: "The mailbox's calendars",
		capability: ["read"],
		responses: { 200: json(obj({ calendars: arr(ref("Calendar")) }, ["calendars"])) },
	},
	{
		method: "POST",
		path: `${MB}/calendars`,
		operationId: "createCalendar",
		tag: "Calendar",
		summary: "Make a calendar",
		capability: ORGANISE,
		body: obj(
			{ name: str({ minLength: 1, maxLength: 120 }), description: str({ maxLength: 2000 }), color: nullable(str({ pattern: "^#[0-9a-fA-F]{6}$" })), timezone: str({ maxLength: 64 }) },
			["name"],
			{ additionalProperties: false },
		),
		responses: { 201: json(ref("Calendar"), "Created") },
		errors: [409],
	},
	{
		method: "PATCH",
		path: `${MB}/calendars/:calendarId`,
		operationId: "updateCalendar",
		tag: "Calendar",
		summary: "Rename or recolour a calendar, or change its time zone",
		capability: ORGANISE,
		body: obj(
			{ name: str({ minLength: 1, maxLength: 120 }), description: str({ maxLength: 2000 }), color: nullable(str({ pattern: "^#[0-9a-fA-F]{6}$" })), timezone: str({ maxLength: 64 }) },
			[],
			{ additionalProperties: false },
		),
		responses: { 200: json(ref("Calendar")) },
	},
	{
		method: "DELETE",
		path: `${MB}/calendars/:calendarId`,
		operationId: "deleteCalendar",
		tag: "Calendar",
		summary: "Delete a calendar and its events",
		description: "409 `last` for the mailbox's only calendar.",
		capability: ORGANISE,
		responses: { 204: noContent("Deleted") },
		errors: [409],
	},
	{
		method: "GET",
		path: `${MB}/events`,
		operationId: "listEvents",
		tag: "Calendar",
		summary: "Occurrences in a time window",
		description:
			"Every occurrence overlapping `from`–`to` (default: a week ago to a month ahead; at most 400 days), recurring events expanded. " +
			"Repeat `calendar` to narrow to some calendars.",
		capability: ["read"],
		query: [
			q("from", str({ format: "date-time" })),
			q("to", str({ format: "date-time" })),
			q("calendar", str(), "Calendar id; repeat for several."),
			q("limit", int({ minimum: 1, maximum: 2000 }), "Default 1000."),
		],
		responses: {
			200: json(
				obj(
					{ occurrences: arr(ref("CalendarOccurrence")), truncated: bool({ description: "More occurrences fall in the window than `limit`; narrow it." }) },
					["occurrences", "truncated"],
				),
			),
		},
	},
	{
		method: "POST",
		path: `${MB}/events`,
		operationId: "createEvent",
		tag: "Calendar",
		summary: "Make an event",
		description:
			"`start`/`end` are ISO 8601 date-times, or `YYYY-MM-DD` with `all_day` (end exclusive). `timezone` (IANA) is the zone the event keeps " +
			"its wall-clock time in; default the calendar's. `rrule` is an RFC 5545 RRULE value such as `FREQ=WEEKLY;BYDAY=MO`. " +
			"Adding attendees stores them; it does not send invitations.",
		capability: ORGANISE,
		body: obj(
			{
				calendar_id: str({ description: "Default: the default calendar." }),
				summary: str({ maxLength: 1000 }),
				description: str({ maxLength: 20000 }),
				location: str({ maxLength: 1000 }),
				start: str(),
				end: str(),
				all_day: bool(),
				timezone: nullable(str()),
				rrule: nullable(str({ maxLength: 500 })),
				attendees: arr(obj({ email: email(), name: str() }, ["email"]), { maxItems: 200 }),
			},
			["summary", "start"],
			{ additionalProperties: false },
		),
		responses: { 201: json(ref("CalendarEvent"), "Created") },
		errors: [409],
	},
	{
		method: "GET",
		path: `${MB}/events/:eventId`,
		operationId: "getEvent",
		tag: "Calendar",
		summary: "One event, with its iCalendar text",
		capability: ["read"],
		responses: { 200: json(ref("CalendarEvent")) },
	},
	{
		method: "PATCH",
		path: `${MB}/events/:eventId`,
		operationId: "updateEvent",
		tag: "Calendar",
		summary: "Change an event",
		description: "Only the fields given change; properties a calendar app wrote (alarms, overrides) are kept. 409 `conflict` if it changed meanwhile.",
		capability: ORGANISE,
		body: obj(
			{
				summary: str({ maxLength: 1000 }),
				description: str({ maxLength: 20000 }),
				location: str({ maxLength: 1000 }),
				start: str(),
				end: str(),
				all_day: bool(),
				timezone: nullable(str()),
				rrule: nullable(str({ maxLength: 500 })),
				attendees: arr(obj({ email: email(), name: str() }, ["email"]), { maxItems: 200 }),
			},
			[],
			{ additionalProperties: false },
		),
		responses: { 200: json(ref("CalendarEvent")) },
		errors: [409],
	},
	{
		method: "DELETE",
		path: `${MB}/events/:eventId`,
		operationId: "deleteEvent",
		tag: "Calendar",
		summary: "Delete an event (every occurrence)",
		capability: ORGANISE,
		responses: { 204: noContent("Deleted") },
	},
	{
		method: "GET",
		path: `${MB}/address-books`,
		operationId: "listAddressBooks",
		tag: "Contacts",
		summary: "The mailbox's address books",
		capability: ["read"],
		responses: { 200: json(obj({ address_books: arr(ref("AddressBook")) }, ["address_books"])) },
	},
	{
		method: "GET",
		path: `${MB}/contacts`,
		operationId: "listContacts",
		tag: "Contacts",
		summary: "List or search contacts",
		description: "`q` matches the name, organisation, an address or a phone number. Repeat `book` to narrow to some address books.",
		capability: ["read"],
		query: [
			q("q", str({ maxLength: 200 })),
			q("book", str(), "Address book id; repeat for several."),
			q("limit", int({ minimum: 1, maximum: 500 }), "Default 100."),
			q("offset", int({ minimum: 0 })),
		],
		responses: { 200: json(obj({ contacts: arr(ref("Contact")), total: int() }, ["contacts", "total"])) },
	},
	{
		method: "POST",
		path: `${MB}/contacts`,
		operationId: "createContact",
		tag: "Contacts",
		summary: "Make a contact",
		capability: ORGANISE,
		body: obj(
			{
				book_id: str({ description: "Default: the default address book." }),
				fn: str({ maxLength: 500 }),
				given_name: str({ maxLength: 200 }),
				family_name: str({ maxLength: 200 }),
				org: str({ maxLength: 500 }),
				title: str({ maxLength: 200 }),
				emails: arr(obj({ value: str({ maxLength: 320 }), types: arr(str({ maxLength: 20 }), { maxItems: 5 }) }, ["value"]), { maxItems: 50 }),
				phones: arr(obj({ value: str({ maxLength: 320 }), types: arr(str({ maxLength: 20 }), { maxItems: 5 }) }, ["value"]), { maxItems: 50 }),
				note: str({ maxLength: 10000 }),
			},
			["fn"],
			{ additionalProperties: false },
		),
		responses: { 201: json(ref("Contact"), "Created") },
		errors: [409],
	},
	{
		method: "GET",
		path: `${MB}/contacts/:contactId`,
		operationId: "getContact",
		tag: "Contacts",
		summary: "One contact, with its vCard",
		capability: ["read"],
		responses: { 200: json(ref("Contact")) },
	},
	{
		method: "PATCH",
		path: `${MB}/contacts/:contactId`,
		operationId: "updateContact",
		tag: "Contacts",
		summary: "Change a contact",
		description: "Only the fields given change; a list given replaces that list. Photos, postal addresses and labels a contacts app wrote are kept.",
		capability: ORGANISE,
		body: obj(
			{
				fn: str({ maxLength: 500 }),
				given_name: str({ maxLength: 200 }),
				family_name: str({ maxLength: 200 }),
				org: str({ maxLength: 500 }),
				title: str({ maxLength: 200 }),
				emails: arr(obj({ value: str({ maxLength: 320 }), types: arr(str({ maxLength: 20 }), { maxItems: 5 }) }, ["value"]), { maxItems: 50 }),
				phones: arr(obj({ value: str({ maxLength: 320 }), types: arr(str({ maxLength: 20 }), { maxItems: 5 }) }, ["value"]), { maxItems: 50 }),
				note: str({ maxLength: 10000 }),
			},
			[],
			{ additionalProperties: false },
		),
		responses: { 200: json(ref("Contact")) },
		errors: [409],
	},
	{
		method: "DELETE",
		path: `${MB}/contacts/:contactId`,
		operationId: "deleteContact",
		tag: "Contacts",
		summary: "Delete a contact",
		capability: ORGANISE,
		responses: { 204: noContent("Deleted") },
	},
	{
		method: "POST",
		path: `${MB}/emails/:id/rsvp`,
		operationId: "rsvpInvitation",
		tag: "Calendar",
		summary: "Answer the invitation in a message",
		description:
			"Accept, Tentative or Decline: sends a METHOD:REPLY (RFC 5546) to the organiser through the normal send checks, files it in Sent, " +
			"and puts the event in the calendar with this answer. 404 `no_invitation` when the message has no calendar part; 400 `not_attendee` " +
			"when the mailbox is not on the guest list; 502 `send_failed` when the email provider refused the reply, and then the calendar is not changed. " +
			"`status` is `pending_approval` when an approval rule holds the reply: nothing is sent or stored until a person approves. " +
			"A signed-in person only: tokens and connected apps get 403 `person_required`.",
		capability: SEND,
		body: obj({ status: strEnum(["ACCEPTED", "TENTATIVE", "DECLINED"]), comment: str({ maxLength: 1000 }) }, ["status"], { additionalProperties: false }),
		responses: { 202: json(obj({ status: str(), email_id: str(), event_id: nullable(str()), answer: str() }, ["status"]), "Sent, or held for approval") },
		errors: [502],
	},
	{
		method: "GET",
		path: `${MB}/emails/:id/rsvp`,
		operationId: "getInvitationAnswer",
		tag: "Calendar",
		summary: "The answer this mailbox gave the invitation in a message",
		description:
			"Read from the event in the calendar: `status` is ACCEPTED, TENTATIVE, DECLINED or DELEGATED, or null when the mailbox has not answered. " +
			"404 `no_invitation` when the message has no calendar part.",
		capability: ["read"],
		responses: { 200: json(obj({ status: nullable(str()), event_id: nullable(str()) }, ["status", "event_id"])) },
	},
	{
		method: "POST",
		path: `${MB}/events/:eventId/invite`,
		operationId: "sendEventInvitations",
		tag: "Calendar",
		summary: "Send invitations, or a cancellation, for an event you organise",
		description:
			"Mails every attendee (or `attendees`) a METHOD:REQUEST with the event, or METHOD:CANCEL with `cancel: true`, at most 50 per message. " +
			"With an API token the mailbox's agent-approval policy applies, as for any send. 409 `not_organizer` " +
			"for an event someone else organises; 400 `no_attendees` when there is nobody to invite; 502 `send_failed` when the email provider refused a message. " +
			"When a later batch fails, or the first is held for approval (409 `approval_batch`), the error carries `remaining`: the guests not reached yet, " +
			"to send to with `attendees`. Answers that come back update each attendee's status.",
		capability: SEND,
		bodyOptional: true,
		body: obj({ cancel: bool(), attendees: arr(email(), { maxItems: 200 }) }, [], { additionalProperties: false }),
		responses: {
			202: json(
				obj(
					{ email_id: str(), status: strEnum(["invited", "cancelled", "pending_approval"]), approvalId: str() },
					["status"],
					{ description: "`pending_approval` when the mailbox's agent-approval policy holds a token's send for a person." },
				),
				"Sent, or held for approval",
			),
		},
		errors: [409, 502],
	},
	{
		method: "GET",
		path: `${MB}/recipient-suggestions`,
		operationId: "suggestRecipients",
		tag: "Contacts",
		summary: "Addresses for an address field: contacts, then the directory",
		capability: ["read"],
		query: [q("q", str({ maxLength: 200 })), q("limit", int({ minimum: 1, maximum: 25 }), "Default 8.")],
		responses: {
			200: json(obj({ suggestions: arr(obj({ address: email(), name: str(), source: strEnum(["contact", "directory"]) }, ["address", "name", "source"])) }, ["suggestions"])),
		},
	},
	{
		method: "GET",
		path: `${MB}/directory`,
		operationId: "searchDirectory",
		tag: "Contacts",
		summary: "The deployment's mailboxes and group addresses",
		description: "Read-only. Every mailbox and group on a domain this deployment serves, with display names; `q` filters by name or address.",
		capability: ["read"],
		query: [q("q", str({ maxLength: 200 })), q("limit", int({ minimum: 1, maximum: 500 }), "Default 50.")],
		responses: { 200: json(obj({ entries: arr(ref("DirectoryEntry")) }, ["entries"])) },
	},

	// ---- Follow-up reminders
	{
		method: "GET",
		path: `${MB}/followups`,
		operationId: "listFollowups",
		tag: "Follow-ups",
		summary: "Awaiting reply",
		description:
			"Reminders on sent mail: fired ones (back in the Inbox) first, then pending ones by due date. " +
			"`status=pending|fired|active` (default active).",
		capability: ["read"],
		query: [
			{ name: "status", in: "query", schema: strEnum(["pending", "fired", "active"]) },
			{ name: "limit", in: "query", schema: int({ minimum: 1, maximum: 500 }) },
		],
		responses: { 200: json(obj({ followups: arr(ref("Followup")) }, ["followups"])) },
	},
	{
		method: "GET",
		path: `${MB}/emails/:id/followup`,
		operationId: "getFollowup",
		tag: "Follow-ups",
		summary: "The reminder on a message or its thread",
		capability: ["read"],
		responses: { 200: json(ref("Followup")) },
	},
	{
		method: "POST",
		path: `${MB}/emails/:id/followup`,
		operationId: "setFollowup",
		tag: "Follow-ups",
		summary: "Remind me if no reply",
		description:
			"Set or replace the reminder on a sent (or queued) message. Provide exactly one of `at` or " +
			"`delay_seconds`, within 90 days. A thread has one reminder: this replaces any other in it. An " +
			"inbound reply cancels it; replying again yourself restarts the clock.",
		capability: ORGANISE,
		body: obj({
			at: str({ format: "date-time" }),
			delay_seconds: int({ minimum: 1, maximum: 90 * 24 * 60 * 60 }),
		}),
		responses: { 200: json(ref("Followup")) },
	},
	{
		method: "POST",
		path: `${MB}/emails/:id/followup/cancel`,
		operationId: "cancelFollowup",
		tag: "Follow-ups",
		summary: "Cancel a reminder",
		description:
			"Cancel the active reminder on this message or its thread. A fired one is dismissed: the message " +
			"goes back to the folder it came from and loses the Follow up label.",
		capability: ORGANISE,
		bodyOptional: true,
		responses: { 200: json(ref("Followup")) },
	},
	{
		method: "DELETE",
		path: `${MB}/emails/:id/followup`,
		operationId: "deleteFollowup",
		tag: "Follow-ups",
		summary: "Cancel a reminder (REST form)",
		capability: ORGANISE,
		responses: { 200: json(ref("Followup")) },
	},

	// ---- AI triage
	{
		method: "GET",
		path: `${MB}/label-prompts`,
		operationId: "listLabelPrompts",
		tag: "Triage",
		summary: "Label prompts, presets and today's AI usage",
		capability: ["read"],
		responses: {
			200: json(
				obj(
					{
						enabled: bool(),
						screener: strEnum(["off", "unknown_only"]),
						daily_ai_cap: int(),
						ai_calls_today: int(),
						corrections: int(),
						backfill_remaining: int(),
						labels: arr(ref("LabelPrompt")),
						presets: arr(ref("TriagePreset")),
					},
					["enabled", "labels", "presets"],
				),
			),
		},
	},
	{
		method: "PUT",
		path: `${MB}/labels/:labelId/prompt`,
		operationId: "setLabelPrompt",
		tag: "Triage",
		summary: "Set a label's prompt, tab and auto-archive",
		description:
			"A label with a prompt becomes an auto-label: new mail is classified against every prompt in one " +
			"Workers AI call. `prompt: null` stops auto-labelling. Rules always win over AI labels.",
		capability: RULES,
		body: obj({
			prompt: nullable(str({ maxLength: 300 })),
			auto_archive: bool(),
			show_tab: bool(),
			move_to_folder: nullable(str({ description: "Folder id to move matches to; null keeps them in place." })),
		}),
		responses: { 200: json(ref("LabelPrompt")) },
	},
	{
		method: "PUT",
		path: `${MB}/triage/presets/:key`,
		operationId: "setTriagePreset",
		tag: "Triage",
		summary: "Turn a preset label on or off",
		description: `Presets: ${TRIAGE_PRESET_KEYS.join(", ")}. Turning one on creates (or adopts) the label.`,
		capability: RULES,
		body: obj({ enabled: bool(), auto_archive: bool(), show_tab: bool(), move_to_folder: nullable(str()) }, ["enabled"]),
		responses: { 200: json(obj({ key: str(), enabled: bool(), label: nullable(ref("LabelPrompt")) })) },
	},
	{
		method: "POST",
		path: `${MB}/triage/backfill`,
		operationId: "backfillTriage",
		tag: "Triage",
		summary: "Classify recent mail, one bounded step",
		description:
			"Looks at the newest 300 messages of the last 14 days that triage has not seen, up to `limit` " +
			"(max 25) per call, within the daily AI cap. Call again while `remaining` > 0.",
		capability: ORGANISE,
		bodyOptional: true,
		body: obj({ limit: int({ minimum: 1, maximum: 25 }) }),
		responses: {
			200: json(obj({ processed: int(), classified: int(), remaining: int(), capped: bool() })),
		},
		errors: [409],
	},
	{
		method: "GET",
		path: `${MB}/inbox-tabs`,
		operationId: "listInboxTabs",
		tag: "Triage",
		summary: "Split-inbox tabs as saved searches",
		description: "Primary is the Inbox minus every tab label. Empty when no label is a tab.",
		capability: ["read"],
		responses: { 200: json(obj({ tabs: arr(ref("InboxTab")) }, ["tabs"])) },
	},

	// ---- Screener
	{
		method: "GET",
		path: `${MB}/screener`,
		operationId: "listScreener",
		tag: "Screener",
		summary: "First-time senders waiting for a decision",
		capability: ["read"],
		query: [{ name: "limit", in: "query", schema: int({ minimum: 1, maximum: 500 }) }],
		responses: { 200: json(obj({ senders: arr(ref("ScreenerSender")) }, ["senders"])) },
	},
	{
		method: "POST",
		path: `${MB}/screener/:sender`,
		operationId: "screenSender",
		tag: "Screener",
		summary: "Yes or No for a screened sender",
		description:
			"`allow` adds the sender to the allowlist and moves their Screener backlog to the Inbox. `block` " +
			"adds them to the blocklist and moves it to Spam (default) or Trash.",
		capability: RULES,
		body: obj({ decision: strEnum(["allow", "block"]), target: strEnum(["spam", "trash"]) }, ["decision"]),
		responses: {
			200: json(obj({ sender: email(), decision: str(), folder: str(), moved: int(), listed: bool() })),
		},
	},

	// ---- Scheduled sends
	{
		method: "GET",
		path: `${MB}/scheduled-sends`,
		operationId: "listScheduledSends",
		tag: "Scheduled sends",
		summary: "Queued outbound messages",
		capability: ["read"],
		query: [
			q(
				"status",
				strEnum(["unconfirmed", "failed"]),
				"`unconfirmed`: only sends whose outcome is not known and that have had no delivery verdict since. `failed`: only sends given up on in the last seven days whose message is still in Drafts, unchanged. At most 100, newest first. Omit for every entry.",
			),
		],
		responses: { 200: json(arr(ref("ScheduledSend"))) },
	},
	{
		method: "POST",
		path: `${MB}/scheduled-sends`,
		operationId: "scheduleSend",
		tag: "Scheduled sends",
		summary: "Queue a message (also how Undo Send works)",
		description:
			"Same body as sending, plus exactly one of `send_at` or `delay_seconds`. `reply_to_email_id` derives threading server-side. Held for approval: an API token or OAuth app on a mailbox whose `agentSend.mode` is `approve` (the default), or one without `mail:send:auto` on an `auto` mailbox, gets 202 `{status:\"pending_approval\", approval_id, approval_url}` and nothing is sent until a person approves it. `draft_only` refuses with 403. Browser sessions are never held. A held message keeps its send time and is queued on approval. A queued message keeps one body, and delivery sends it as the HTML part with a plain-text part made from it. A `text` part you give is not kept. A repeat with the same `Idempotency-Key` gets the first answer again for 24 hours, whatever became of the message since; if that answer was never stored and the message was stopped meanwhile (undone, or cancelled), 409 `send_cancelled`. Neither sends it.",
		capability: SEND,
		body: {
			allOf: [
				ref("SendEmailRequest"),
				obj({
					send_at: str({ format: "date-time" }),
					delay_seconds: int({ minimum: 1, maximum: 90 * 24 * 60 * 60 }),
					reply_to_email_id: str(),
					threaded_mode: strEnum(["reply", "forward"]),
					supersedes_draft_id: str({ description: "Draft destroyed once the message is queued." }),
				}),
			],
		},
		responses: {
			201: json(
				obj({
					id: str(),
					status: str({ const: "scheduled" }),
					send_at: str(),
					superseded_draft: { type: ["boolean", "string", "null"] },
				}),
				"Queued",
			),
			202: json(ref("PendingApproval"), "Held for approval"),
		},
		errors: [413, 429],
	},
	{
		method: "DELETE",
		path: `${MB}/scheduled-sends/:emailId`,
		operationId: "cancelScheduledSend",
		tag: "Scheduled sends",
		summary: "Cancel a queued send (Undo)",
		description: "The message goes to Drafts. For an entry that is already `failed`, whose message is in Drafts, it only takes the entry off the list.",
		capability: SEND,
		responses: { 200: json(ref("Status")) },
		errors: [409],
	},
	{
		method: "POST",
		path: `${MB}/scheduled-sends/:emailId/send-now`,
		operationId: "sendScheduledNow",
		tag: "Scheduled sends",
		summary: "Send a queued message immediately",
		description:
			"409: the message is already being sent or has gone, or with `code: not_sent` it was given up on before and is in Drafts. 503: over the send cap, it stays queued. 502 with `code: send_will_retry`: refused for a reason that can pass (a rate limit, sending setup in progress), and it is tried again by itself. 502 with `code: send_failed`: refused for good, or on the third try; the message is in Drafts. 502 with `code: send_unconfirmed`: no clear answer from the provider. The message may have been sent, so do not send it again automatically.",
		capability: SEND,
		responses: { 200: json(ref("Status")) },
		errors: [409, 502, 503],
	},
	{
		method: "POST",
		path: `${MB}/scheduled-sends/:emailId/send-again`,
		operationId: "sendUnconfirmedAgain",
		tag: "Scheduled sends",
		summary: "Send an unconfirmed message once more (signed-in person)",
		description:
			"For a message whose status is `unconfirmed` and that has had no delivery verdict since. `attempts` is the entry's `attempts` as listed: the stored message is sent again as it is, once, and any other request made from the same listing answers 409 `already_handled`. 502 `send_unconfirmed`: no clear answer again. 502 `send_refused`: the provider refused, nothing was sent, the message is still unconfirmed." +
			UNCONFIRMED_PERSON,
		capability: SEND,
		body: obj({ attempts: int({ minimum: 0, description: "The entry's `attempts` as listed." }) }, ["attempts"], { additionalProperties: false }),
		responses: { 200: json(ref("Status")) },
		errors: [409, 502, 503],
	},
	{
		method: "POST",
		path: `${MB}/scheduled-sends/:emailId/mark-sent`,
		operationId: "markUnconfirmedSent",
		tag: "Scheduled sends",
		summary: "Record that an unconfirmed message did arrive (signed-in person)",
		description:
			"For a message whose status is `unconfirmed`. It becomes `sent`. `attempts` is the entry's `attempts` as listed; 409 `already_handled` when someone has acted on it since." +
			UNCONFIRMED_PERSON,
		capability: SEND,
		body: obj({ attempts: int({ minimum: 0, description: "The entry's `attempts` as listed." }) }, ["attempts"], { additionalProperties: false }),
		responses: { 200: json(ref("Status")) },
		errors: [409],
	},

	// ---- Senders
	{
		method: "GET",
		path: `${MB}/blocked-senders`,
		operationId: "listBlockedSenders",
		tag: "Senders",
		summary: "Blocked senders",
		responses: { 200: json(arr(ref("SenderRule"))) },
	},
	{
		method: "POST",
		path: `${MB}/blocked-senders`,
		operationId: "blockSender",
		tag: "Senders",
		summary: "Block an address or domain",
		capability: RULES,
		body: obj(
			{ pattern: str({ minLength: 3, maxLength: 320 }), reason: nullable(str({ maxLength: 500 })) },
			["pattern"],
		),
		responses: { 201: json(ref("SenderRule"), "Created") },
		errors: [409],
	},
	{
		method: "DELETE",
		path: `${MB}/blocked-senders/:blockId`,
		operationId: "unblockSender",
		tag: "Senders",
		summary: "Remove a block",
		capability: RULES,
		responses: { 204: noContent("Removed") },
	},
	{
		method: "GET",
		path: `${MB}/allowed-senders`,
		operationId: "listAllowedSenders",
		tag: "Senders",
		summary: "Allowed senders (never marked spam)",
		responses: { 200: json(arr(ref("SenderRule"))) },
	},
	{
		method: "POST",
		path: `${MB}/allowed-senders`,
		operationId: "allowSender",
		tag: "Senders",
		summary: "Allow an address or domain",
		capability: RULES,
		body: obj(
			{ pattern: str({ minLength: 3, maxLength: 320 }), reason: nullable(str({ maxLength: 500 })) },
			["pattern"],
		),
		responses: { 201: json(ref("SenderRule"), "Created") },
		errors: [409],
	},
	{
		method: "DELETE",
		path: `${MB}/allowed-senders/:allowId`,
		operationId: "removeAllowedSender",
		tag: "Senders",
		summary: "Remove an allow entry",
		capability: RULES,
		responses: { 204: noContent("Removed") },
	},

	// ---- Rules
	{
		method: "GET",
		path: `${MB}/rules`,
		operationId: "listRules",
		tag: "Rules",
		summary: "Filter rules in evaluation order",
		responses: { 200: json(arr(ref("Rule"))) },
	},
	{
		method: "POST",
		path: `${MB}/rules`,
		operationId: "createRule",
		tag: "Rules",
		summary: "Create a filter rule",
		capability: RULES,
		body: obj(
			{
				name: str({ minLength: 1, maxLength: 120 }),
				enabled: bool(),
				match_type: strEnum(["all", "any"]),
				conditions: arr(ref("RuleCondition"), { minItems: 1, maxItems: 20 }),
				actions: arr(ref("RuleAction"), { minItems: 1, maxItems: 20 }),
				stop_processing: bool(),
				trigger: strEnum([...RULE_TRIGGERS]),
				unless: arr(ref("RuleCondition"), { maxItems: 10 }),
			},
			["name", "conditions", "actions"],
		),
		responses: { 201: json(ref("Rule"), "Created") },
		errors: [422],
	},
	{
		method: "PUT",
		path: `${MB}/rules/:ruleId`,
		operationId: "updateRule",
		tag: "Rules",
		summary: "Update a filter rule",
		capability: RULES,
		body: obj({
			name: str({ minLength: 1, maxLength: 120 }),
			enabled: bool(),
			match_type: strEnum(["all", "any"]),
			conditions: arr(ref("RuleCondition"), { minItems: 1, maxItems: 20 }),
			actions: arr(ref("RuleAction"), { minItems: 1, maxItems: 20 }),
			stop_processing: bool(),
			trigger: strEnum([...RULE_TRIGGERS]),
			unless: arr(ref("RuleCondition"), { maxItems: 10 }),
		}),
		responses: { 200: json(ref("Rule")) },
		errors: [422],
	},
	{
		method: "DELETE",
		path: `${MB}/rules/:ruleId`,
		operationId: "deleteRule",
		tag: "Rules",
		summary: "Delete a filter rule",
		capability: RULES,
		responses: { 204: noContent("Deleted") },
	},
	{
		method: "POST",
		path: `${MB}/rules/reorder`,
		operationId: "reorderRules",
		tag: "Rules",
		summary: "Set rule evaluation order",
		capability: RULES,
		body: obj({ ids: arr(str({ minLength: 1 }), { maxItems: 100 }) }, ["ids"]),
		responses: { 200: json(obj({ updated: int() })) },
	},
	{
		method: "POST",
		path: `${MB}/rules/preview`,
		operationId: "previewRule",
		tag: "Rules",
		summary: "Try a rule on recent mail without saving it",
		description: "Runs the rule over the newest stored messages (50 by default, up to 200) and says which would match and what it would do. Nothing is changed or sent.",
		capability: RULES,
		body: obj(
			{
				match_type: strEnum(["all", "any"]),
				conditions: arr(ref("RuleCondition"), { minItems: 1, maxItems: 20 }),
				actions: arr(ref("RuleAction"), { maxItems: 20 }),
				trigger: strEnum([...RULE_TRIGGERS]),
				unless: arr(ref("RuleCondition"), { maxItems: 10 }),
				limit: int({ minimum: 1, maximum: 200 }),
			},
			["conditions"],
		),
		responses: { 200: json(ref("RulePreview")) },
		errors: [422],
	},
	{
		method: "POST",
		path: `${MB}/rules/:ruleId/test`,
		operationId: "testRule",
		tag: "Rules",
		summary: "Why a rule does or does not match a stored message",
		capability: RULES,
		body: obj({ email_id: str({ minLength: 1, maxLength: 200 }) }, ["email_id"]),
		responses: { 200: json(ref("RuleTest")) },
		errors: [404],
	},
	{
		method: "GET",
		path: `${MB}/rules/:ruleId/runs`,
		operationId: "listRuleRuns",
		tag: "Rules",
		summary: "Messages a rule matched lately, newest first",
		capability: RULES,
		query: [q("limit", int({ minimum: 1, maximum: 200 }), "Default 50.")],
		responses: { 200: json(arr(ref("RuleRun"))) },
		errors: [404],
	},

	// ---- Forward addresses
	{
		method: "GET",
		path: `${MB}/forward-addresses`,
		operationId: "listForwardAddresses",
		tag: "Forwarding",
		summary: "Addresses this mailbox may forward to, confirmed or waiting",
		capability: SETTINGS,
		responses: { 200: json(arr(ref("ForwardAddress"))) },
	},
	{
		method: "POST",
		path: `${MB}/forward-addresses`,
		operationId: "addForwardAddress",
		tag: "Forwarding",
		summary: "Add a forward address; it must confirm from its own inbox",
		description:
			"Emails the address a confirmation link (valid 7 days) and tells the mailbox's people. 202 while it waits; 200 when it was already confirmed. With an API token this needs the `forwarding:manage` scope (403 `forwarding_scope_required`).",
		capability: SETTINGS,
		body: obj({ address: str({ minLength: 3, maxLength: 254 }) }, ["address"]),
		responses: { 200: json(ref("ForwardAddressRequest")), 202: json(ref("ForwardAddressRequest"), "Waiting for confirmation") },
		errors: [403, 422],
	},
	{
		method: "DELETE",
		path: `${MB}/forward-addresses/:address`,
		operationId: "removeForwardAddress",
		tag: "Forwarding",
		summary: "Remove a forward address",
		capability: SETTINGS,
		responses: { 204: noContent("Removed") },
		errors: [404],
	},

	// ---- Export / audit
	{
		method: "GET",
		path: `${MB}/export`,
		operationId: "exportMailbox",
		tag: "Export",
		summary: "Download every message as mbox (streamed)",
		capability: ["read"],
		responses: { 200: binary("application/mbox", "mbox file") },
	},
	// ---- Import
	{
		method: "GET",
		path: `${MB}/imports`,
		operationId: "listImports",
		tag: "Import",
		summary: "Recent mail imports, newest first",
		capability: ["read"],
		responses: { 200: json(obj({ imports: arr(ref("ImportJob")) }, ["imports"])) },
	},
	{
		method: "POST",
		path: `${MB}/imports`,
		operationId: "createImport",
		tag: "Import",
		summary: "Start a mail import (file upload or IMAP)",
		description:
			"File sources (`mbox`, `zip` of .eml, single `eml`) create an upload: PUT each part to `/imports/{id}/parts/{n}` " +
			"(`upload.part_size` bytes each, the last part the remainder), then POST `/complete`. `imap` starts at once: " +
			"the app password is encrypted at rest with AUTH_SECRET-derived keys and deleted when the job ends; the host " +
			"must be public, and the connection is TLS on port 993. Imported mail keeps its Date and Message-ID, threads by " +
			"Message-ID, maps Gmail labels (X-Gmail-Labels) and IMAP folders onto folders and labels, and is deduplicated. " +
			"It never triggers forwarding, auto-replies, webhooks, notifications, triage or follow-ups. At most three " +
			"unfinished imports per mailbox.",
		capability: SETTINGS,
		body: {
			oneOf: [
				obj(
					{
						source: strEnum(["mbox", "zip", "eml"]),
						filename: str({ maxLength: 255 }),
						size_bytes: int({ minimum: 1, maximum: 50 * 1024 * 1024 * 1024 }),
						part_size: int({ minimum: 5 * 1024 * 1024, maximum: 50 * 1024 * 1024, description: "Default 10 MiB." }),
						folder: strEnum(["inbox", "archive"], { description: "Where mail without Gmail labels lands. Default archive." }),
					},
					["source", "filename", "size_bytes"],
				),
				obj(
					{
						source: strEnum(["imap"]),
						host: str({ description: "Hostname only, e.g. imap.example.com." }),
						username: str(),
						password: str({ description: "An app password. Stored encrypted until the import ends." }),
						folders: arr(str(), { description: "Only these mailboxes; default every selectable one." }),
					},
					["source", "host", "username", "password"],
				),
			],
		},
		responses: { 201: json(ref("ImportJob")) },
		errors: [409],
	},
	{
		method: "GET",
		path: `${MB}/imports/:id`,
		operationId: "getImport",
		tag: "Import",
		summary: "One import, with progress",
		capability: ["read"],
		responses: { 200: json(ref("ImportJob")) },
	},
	{
		method: "PUT",
		path: `${MB}/imports/:id/parts/:part`,
		operationId: "uploadImportPart",
		tag: "Import",
		summary: "Upload one part of the file",
		description:
			"Raw bytes. Part numbers start at 1; every part but the last is exactly `upload.part_size` bytes. Re-sending a part " +
			"replaces it, so a broken upload resumes by sending the parts not yet counted in `upload.parts_uploaded`.",
		capability: SETTINGS,
		body: str({ contentMediaType: "application/octet-stream" }),
		bodyMediaType: "application/octet-stream",
		responses: { 200: json(ref("ImportJob")) },
		errors: [409],
	},
	...(["complete", "pause", "resume", "cancel"] as const).map(
		(action): RouteDef => ({
			method: "POST",
			path: `${MB}/imports/:id/${action}`,
			operationId: `${action}Import`,
			tag: "Import",
			summary: {
				complete: "Finish the upload and queue the import",
				pause: "Pause a running import",
				resume: "Resume a paused import",
				cancel: "Cancel an import (mail already imported stays)",
			}[action],
			capability: SETTINGS,
			responses: { 200: json(ref("ImportJob")) },
			errors: [409],
		}),
	),
	// ---- Approvals (agent and MCP sends waiting for a person)
	{
		method: "GET",
		path: `${MB}/approvals`,
		operationId: "listSendApprovals",
		tag: "Approvals",
		summary: "Agent and MCP sends waiting for approval, newest first",
		description:
			"Sends by API tokens and OAuth apps (REST or MCP) are held here unless they may go out directly: the mailbox's `agentSend.mode` is `auto` AND the credential holds `mail:send:auto`, or every recipient is on the mailbox's allowlist. In `approve` mode (the default) a send is held even when the credential holds `mail:send:auto`. `GET /api/v1/send-policies` says, per mailbox, what will happen to yours.",
		capability: ["read"],
		query: [q("status", strEnum(["pending", "sending", "sent", "sent_unconfirmed", "rejected", "failed", "all"]), "Default pending."), LIMIT],
		responses: { 200: json(obj({ approvals: arr(ref("SendApproval")) }, ["approvals"])) },
	},
	{
		method: "GET",
		path: `${MB}/approvals/count`,
		operationId: "countSendApprovals",
		tag: "Approvals",
		summary: "How many sends are waiting",
		capability: ["read"],
		responses: { 200: json(obj({ pending: int() }, ["pending"])) },
	},
	{
		method: "GET",
		path: `${MB}/approvals/:id`,
		operationId: "getSendApproval",
		tag: "Approvals",
		summary: "One held send, with its full payload",
		capability: ["read"],
		responses: { 200: json(obj({ approval: ref("SendApproval") }, ["approval"])) },
	},
	{
		method: "GET",
		path: `${MB}/approvals/:id/messages/:m/attachments/:a`,
		operationId: "getHeldAttachment",
		tag: "Approvals",
		summary: "Download an attachment of a held message",
		description:
			"`m` and `a` are positions in the approval's `messages` and that message's `attachments`, from 0. Available while the approval is pending or failed; once it is sent or rejected the stored copy is removed and this returns 404.",
		capability: ["read"],
		query: [q("disposition", strEnum(["inline", "attachment"]), "Ask for inline display (honoured for safe types only).")],
		responses: { 200: binary("application/octet-stream", "Attachment bytes") },
	},
	{
		method: "POST",
		path: `${MB}/approvals/:id/approve`,
		operationId: "approveSendApproval",
		tag: "Approvals",
		summary: "Approve and send a held message exactly as stored, at most once",
		bodyOptional: true,
		body: obj({ revision: int({ minimum: 1, description: "The revision you reviewed. If it has been revised since, 409 and nothing is sent." }) }),
		description:
			"Sends the stored message (what GET shows); edit first with PATCH. Pass `revision` (from GET) so an approve after the requester revised it is refused with 409 instead of sending text you did not see. A second approve returns 409 and sends nothing. Deciding needs a signed-in browser session, or an API token with `approvals:manage` that is not the requester or in its lineage (403 `self_approval`); OAuth apps can never decide (403 `person_required`). A provider refusal before acceptance is `failed` (retryable); an ambiguous error is `sent_unconfirmed` (502, final). 502 with `code: send_unconfirmed`: the provider gave no clear answer, so the message may have been sent; don't send it again.",
		capability: SEND,
		responses: { 200: json(obj({ approval: ref("SendApproval"), result: loose() }, ["approval"])) },
		errors: [409],
	},
	{
		method: "PATCH",
		path: `${MB}/approvals/:id`,
		operationId: "editSendApproval",
		tag: "Approvals",
		summary: "Edit a pending held message; the result replaces what will be sent",
		description:
			"Single-message approvals only. A new body passes the same draft check an agent's does, and the result is stored and returned, so the preview stays exactly what approve sends. If the check gives no answer within 10 seconds, the text is stored as written and `edit_unchecked` is true. Pass `revision` so an edit never lands on a version you have not seen. Same deciding rules as approve.",
		capability: SEND,
		body: obj({
			to: { oneOf: [email(), arr(email())] },
			cc: { oneOf: [email(), arr(email())] },
			subject: str({ maxLength: 998 }),
			html: str(),
			markdown: str({ maxLength: MARKDOWN_MAX_CHARS, description: "The new body as Markdown, instead of `html`: rendered to the HTML part and the text part." }),
			revision: int({ minimum: 1, description: "The revision the edit started from (from GET). A newer one refuses with 409 and changes nothing." }),
		}),
		responses: { 200: json(obj({ approval: ref("SendApproval") }, ["approval"])) },
		errors: [409, 422],
	},
	{
		method: "POST",
		path: `${MB}/approvals/:id/revise`,
		operationId: "reviseSendApproval",
		tag: "Approvals",
		summary: "Revise your own pending send in place",
		description:
			"For the credential that asked for the send (the same API token or OAuth app that got `pending_approval`): replace its recipients, subject or body. The same item is updated and its `revision` goes up; it stays pending and a person still approves it. Not a decision, so `approvals:manage` is not needed, and a different credential gets 403. The body passes the same draft check as a fresh send, and agent-inbox recipient limits apply. If the check gives no answer within 10 seconds, the text is stored as written and `edit_unchecked` is true. Single-message approvals only.",
		capability: SEND,
		body: obj({
			to: { oneOf: [email(), arr(email())] },
			cc: { oneOf: [email(), arr(email())] },
			subject: str({ maxLength: 998 }),
			html: str(),
			markdown: str({ maxLength: MARKDOWN_MAX_CHARS, description: "The new body as Markdown, instead of `html`." }),
		}),
		responses: { 200: json(obj({ approval: ref("SendApproval") }, ["approval"])) },
		errors: [403, 409, 422],
	},
	{
		method: "POST",
		path: `${MB}/approvals/:id/reject`,
		operationId: "rejectSendApproval",
		tag: "Approvals",
		summary: "Reject a held send; nothing is sent",
		capability: SEND,
		bodyOptional: true,
		body: obj({ note: str({ maxLength: 500 }) }),
		responses: { 200: json(obj({ approval: ref("SendApproval") }, ["approval"])) },
		errors: [409],
	},
	{
		method: "POST",
		path: `${MB}/approvals/:id/retry`,
		operationId: "retrySendApproval",
		tag: "Approvals",
		summary: "Put a failed approved send back in the queue",
		description: "Only `failed` (refused before the provider accepted it). `sent_unconfirmed` returns 409: it may have been delivered.",
		capability: SEND,
		responses: { 200: json(obj({ approval: ref("SendApproval") }, ["approval"])) },
		errors: [409],
	},
	{
		method: "GET",
		path: `${MB}/audit`,
		operationId: "listMailboxAudit",
		tag: "Audit",
		summary: "Who has done what in this mailbox, newest first",
		capability: SETTINGS,
		query: [AUDIT_LIMIT, ...AUDIT_FILTERS],
		responses: { 200: json(arr(ref("AuditEntry"))) },
	},

	// ---- Products
	{
		method: "GET",
		path: "/api/v1/products",
		operationId: "listProducts",
		tag: "Products",
		summary: "Every product, with a default created for any domain that lacks one",
		description: "Agent prompt and knowledge are returned to administrators only.",
		responses: { 200: json(obj({ products: arr(ref("Product")) }, ["products"])) },
	},
	{
		method: "GET",
		path: "/api/v1/products/resolve",
		operationId: "resolveProduct",
		tag: "Products",
		summary: "The product a From address resolves to (alias first, then domain)",
		query: [q("from", str(), "An address or `Name <address>`.")],
		responses: { 200: json(obj({ product: nullable(ref("Product")) })) },
	},
	{
		method: "GET",
		path: "/api/v1/products/:id",
		operationId: "getProduct",
		tag: "Products",
		summary: "One product, by id or slug",
		responses: { 200: json(obj({ product: ref("Product") })) },
	},
	{
		method: "POST",
		path: "/api/v1/products",
		operationId: "createProduct",
		tag: "Products",
		summary: "Create a product (admin)",
		body: obj({
			name: str({ maxLength: 60 }),
			slug: str({ maxLength: 40, pattern: "^[a-z0-9-]+$" }),
			domains: arr(str(), { maxItems: 20 }),
			aliases: arr(email(), { maxItems: 50 }),
			displayName: nullable(str({ maxLength: 60 })),
			accentColor: nullable(str({ pattern: "^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$" })),
			signatureHtml: nullable(str({ maxLength: 20000 })),
			agentPrompt: nullable(str({ maxLength: 2000 })),
			knowledgeText: nullable(str({ maxLength: 8000 })),
			knowledgeUrl: nullable(str({ format: "uri" })),
			defaultTemplates: arr(str(), { maxItems: 10 }),
		}),
		responses: { 201: json(obj({ product: ref("Product") }), "Created") },
		errors: [409],
	},
	{
		method: "PATCH",
		path: "/api/v1/products/:id",
		operationId: "updateProduct",
		tag: "Products",
		summary: "Update a product (admin); omitted fields are unchanged",
		body: obj({
			name: str({ maxLength: 60 }),
			slug: str({ maxLength: 40, pattern: "^[a-z0-9-]+$" }),
			domains: arr(str(), { maxItems: 20 }),
			aliases: arr(email(), { maxItems: 50 }),
			displayName: nullable(str({ maxLength: 60 })),
			accentColor: nullable(str({ pattern: "^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$" })),
			signatureHtml: nullable(str({ maxLength: 20000 })),
			agentPrompt: nullable(str({ maxLength: 2000 })),
			knowledgeText: nullable(str({ maxLength: 8000 })),
			knowledgeUrl: nullable(str({ format: "uri" })),
			defaultTemplates: arr(str(), { maxItems: 10 }),
		}),
		responses: { 200: json(obj({ product: ref("Product") })) },
		errors: [409],
	},
	{
		method: "DELETE",
		path: "/api/v1/products/:id",
		operationId: "deleteProduct",
		tag: "Products",
		summary: "Delete a product (admin); its domains do not get a new default",
		responses: { 200: json(obj({ ok: bool() })) },
	},
	{
		method: "PUT",
		path: "/api/v1/products/:id/logo",
		operationId: "putProductLogo",
		tag: "Products",
		summary: "Upload a raster logo, base64 (admin)",
		body: obj({ content: str(), filename: str(), type: str() }, ["content", "filename", "type"]),
		responses: { 200: json(obj({ product: ref("Product") })) },
	},
	{
		method: "DELETE",
		path: "/api/v1/products/:id/logo",
		operationId: "deleteProductLogo",
		tag: "Products",
		summary: "Remove a product's logo (admin)",
		responses: { 200: json(obj({ product: ref("Product") })) },
	},
	{
		method: "POST",
		path: "/api/v1/products/:id/knowledge/refresh",
		operationId: "refreshProductKnowledge",
		tag: "Products",
		summary: "Fetch the knowledge URL into storage for the agent (admin)",
		description: "Public https only; no redirects; text or HTML up to 256 KiB, stored as text up to 8,000 characters.",
		responses: { 200: json(obj({ chars: int(), product: nullable(ref("Product")) })) },
		errors: [422],
	},
	{
		method: "GET",
		path: "/api/v1/inbox",
		operationId: "listUnifiedInbox",
		tag: "Products",
		summary: "Unified inbox: conversations across every readable mailbox (up to 20), newest first",
		description:
			"Each row carries `mailboxId` (act on it through that mailbox's routes) and `product`. " +
			"Cursor-paged by per-mailbox high-water marks: pass `nextCursor` back as `cursor`.",
		query: [
			FOLDER,
			q("limit", int({ minimum: 1, maximum: 100 }), "Default 25."),
			q("cursor", str()),
			q("product", str(), "Product ids or slugs, comma-separated or repeated."),
			q("mailboxes", str(), "Narrow to these readable mailboxes, comma-separated."),
			q("unread", bool()),
			q("starred", bool()),
			q("has_attachment", bool()),
		],
		responses: {
			200: json(
				obj({
					emails: arr(loose({ mailboxId: str(), product: nullable(loose()) })),
					nextCursor: nullable(str()),
					unread: int(),
					unreadByMailbox: loose(),
					mailboxes: arr(str()),
					truncated: arr(str(), { description: "Readable mailboxes left out by the cap." }),
					degraded: arr(str(), { description: "Mailboxes that failed to respond." }),
				}),
			),
		},
	},

	// ---- People
	{
		method: "GET",
		path: "/api/v1/people",
		operationId: "listPeople",
		tag: "People",
		summary: "Correspondents across every reachable mailbox",
		query: [
			FOLDER,
			PAGE,
			q("pageSize", int({ minimum: 1 })),
			q("search", str()),
			q("unread", bool()),
			q("hasAttachment", bool()),
			q("recipient", str(), "Only people who wrote to this mailbox address."),
			q("sortKey", strEnum(["recency", "unread", "inbox", "attachments"])),
			q("sortDirection", strEnum(["asc", "desc"])),
		],
		responses: {
			200: json(
				obj({
					people: arr(loose()),
					total: int(),
					page: int(),
					pageSize: int(),
					degraded: arr(str(), { description: "Mailboxes that failed to respond." }),
				}),
			),
		},
	},
	{
		method: "GET",
		path: "/api/v1/people/:person/emails",
		operationId: "listPersonEmails",
		tag: "People",
		summary: "One person's correspondence across mailboxes, newest first",
		query: [q("limit", int({ minimum: 1 }), "Default 100.")],
		responses: {
			200: json(obj({ emails: arr(loose({ mailboxId: str() })), total: int() })),
		},
	},

	// ---- Analytics
	{
		method: "GET",
		path: "/api/v1/analytics",
		operationId: "getAnalytics",
		tag: "Analytics",
		summary: "Message volume across reachable mailboxes",
		query: [q("days", int({ minimum: 1 }), "Window in days (default 30).")],
		responses: {
			200: json(loose({ totals: loose(), byDate: arr(loose({ date: str() })), mailboxes: arr(loose()) })),
		},
	},
	{
		method: "GET",
		path: "/api/v1/analytics/sent",
		operationId: "getSentAnalytics",
		tag: "Analytics",
		summary: "Sent / delivered / failed / opened counts",
		query: [q("days", int({ minimum: 1, maximum: 90 }), "Window in days (default 30).")],
		responses: {
			200: json(
				obj({
					window: obj({ days: int(), start: str(), end: str() }),
					total: loose(),
					mailboxes: arr(loose({ mailboxId: str() })),
				}),
			),
		},
	},
	{
		method: "GET",
		path: "/api/v1/analytics/overview",
		operationId: "getAnalyticsOverview",
		tag: "Analytics",
		summary: "Sending health, reputation, quota, domains, senders, errors and suppressions",
		description:
			"`scope=app` (default) uses the local ledger over the caller's mailboxes, in messages. " +
			"`scope=zone` uses Cloudflare data for the whole zone, in recipients, and needs an administrator. " +
			"Reputation, quota, domains and provider suppressions are returned to administrators only. " +
			"Cloudflare data is cached for 5 minutes; `days=90` returns local data only (`provider.window_capped`).",
		query: [
			ANALYTICS_DAYS_PARAM,
			q("scope", strEnum(["app", "zone"]), "Default app. zone needs an administrator."),
			q("domain", str(), "Restrict to one sending domain."),
			q("product", str(), "Restrict to a product's domains (id or slug; comma-separated or repeated). Unions with domain."),
			ANALYTICS_REFRESH_PARAM,
		],
		responses: { 200: json(ref("AnalyticsOverview")) },
	},
	{
		method: "GET",
		path: "/api/v1/analytics/engagement",
		operationId: "getAnalyticsEngagement",
		tag: "Analytics",
		summary: "Opens and clicks per message and per link",
		query: [ANALYTICS_DAYS_PARAM, q("mailbox", email(), "Restrict to one visible mailbox."), ANALYTICS_REFRESH_PARAM],
		responses: { 200: json(ref("AnalyticsEngagement")) },
	},
	{
		method: "GET",
		path: "/api/v1/analytics/inbound",
		operationId: "getAnalyticsInbound",
		tag: "Analytics",
		summary: "Received mail, auth pass rates, routing actions and rules",
		description: "Cloudflare routing data is returned to administrators; members get local counts for their mailboxes.",
		query: [ANALYTICS_DAYS_PARAM, ANALYTICS_REFRESH_PARAM],
		responses: { 200: json(ref("AnalyticsInbound")) },
	},
	{
		method: "GET",
		path: "/api/v1/analytics/dmarc",
		operationId: "getAnalyticsDmarc",
		tag: "Analytics",
		summary: "DMARC aggregate reports: sources, reporters and failures (administrators)",
		query: [ANALYTICS_DAYS_PARAM, ANALYTICS_REFRESH_PARAM],
		responses: { 200: json(ref("AnalyticsDmarc")) },
	},

	// ---- Templates
	{
		method: "GET",
		path: "/api/v1/templates",
		operationId: "listTemplates",
		tag: "Templates",
		summary: "Email templates",
		responses: { 200: json(arr(ref("Template"))) },
	},
	{
		method: "POST",
		path: "/api/v1/templates",
		operationId: "createTemplate",
		tag: "Templates",
		summary: "Create a template",
		body: obj(
			{
				slug: str({ minLength: 1, maxLength: 100, pattern: SLUG_PATTERN }),
				name: str({ minLength: 1, maxLength: 200 }),
				subject: str({ maxLength: 1000 }),
				bodyHtml: str(),
			},
			["slug", "name", "subject", "bodyHtml"],
		),
		responses: { 201: json(ref("Template"), "Created") },
		errors: [409],
	},
	{
		method: "GET",
		path: "/api/v1/templates/:slug",
		operationId: "getTemplate",
		tag: "Templates",
		summary: "One template",
		responses: { 200: json(ref("Template")) },
	},
	{
		method: "PUT",
		path: "/api/v1/templates/:slug",
		operationId: "updateTemplate",
		tag: "Templates",
		summary: "Update a template",
		body: obj({
			name: str({ minLength: 1, maxLength: 200 }),
			subject: str({ maxLength: 1000 }),
			bodyHtml: str(),
		}),
		responses: { 200: json(ref("Template")) },
	},
	{
		method: "DELETE",
		path: "/api/v1/templates/:slug",
		operationId: "deleteTemplate",
		tag: "Templates",
		summary: "Delete a template",
		responses: { 200: json(ref("Success")) },
	},

	// ---- Sequences
	{
		method: "GET",
		path: "/api/v1/sequences",
		operationId: "listSequences",
		tag: "Sequences",
		summary: "Sequences",
		responses: { 200: json(arr(ref("Sequence"))) },
	},
	{
		method: "POST",
		path: "/api/v1/sequences",
		operationId: "createSequence",
		tag: "Sequences",
		summary: "Create a sequence",
		body: obj(
			{
				name: str({ minLength: 1, maxLength: 200 }),
				steps: arr(ref("SequenceStep"), { minItems: 1, maxItems: 50 }),
			},
			["name", "steps"],
		),
		responses: { 201: json(ref("Sequence"), "Created") },
	},
	{
		method: "GET",
		path: "/api/v1/sequences/:id",
		operationId: "getSequence",
		tag: "Sequences",
		summary: "One sequence",
		responses: { 200: json(ref("Sequence")) },
	},
	{
		method: "PUT",
		path: "/api/v1/sequences/:id",
		operationId: "updateSequence",
		tag: "Sequences",
		summary: "Update a sequence",
		body: obj({
			name: str({ minLength: 1, maxLength: 200 }),
			steps: arr(ref("SequenceStep"), { minItems: 1, maxItems: 50 }),
		}),
		responses: { 200: json(ref("Sequence")) },
	},
	{
		method: "DELETE",
		path: "/api/v1/sequences/:id",
		operationId: "deleteSequence",
		tag: "Sequences",
		summary: "Delete a sequence",
		responses: { 200: json(ref("Success")) },
	},
	{
		method: "GET",
		path: "/api/v1/sequences/:id/enrollments",
		operationId: "listSequenceEnrollments",
		tag: "Sequences",
		summary: "Enrollments in a sequence",
		responses: { 200: json(arr(ref("SequenceEnrollment"))) },
	},
	{
		method: "POST",
		path: "/api/v1/sequences/:id/enroll",
		operationId: "enrollInSequence",
		tag: "Sequences",
		summary: "Enroll a person (schedules every step)",
		body: obj(
			{
				personId: str({ minLength: 1 }),
				personEmail: email(),
				personName: nullable(str()),
				fromAddress: email({ description: "Mailbox the steps are sent from; needs send access to it." }),
				variables: { type: "object", additionalProperties: str() },
				skipSteps: arr(int()),
				delayOverrides: { type: "object", additionalProperties: num({ minimum: 0 }) },
			},
			["personId", "personEmail", "fromAddress"],
		),
		description: "Held for approval: an API token or OAuth app on a mailbox whose `agentSend.mode` is `approve` (the default), or one without `mail:send:auto` on an `auto` mailbox, gets 202 `{status:\"pending_approval\", approval_id, approval_url}` and nothing is sent until a person approves it. `draft_only` refuses with 403. Browser sessions are never held. The approval previews the sequence name and each step rendered for this person.",
		responses: { 201: json(loose(), "Enrolled"), 202: json(ref("PendingApproval"), "Held for approval") },
		errors: [409],
	},
	{
		method: "GET",
		path: "/api/v1/sequences/people/:personId/enrollment",
		operationId: "getPersonEnrollment",
		tag: "Sequences",
		summary: "A person's active enrollment and its scheduled emails",
		responses: {
			200: json(
				obj({
					enrollment: nullable(ref("SequenceEnrollment")),
					scheduledEmails: arr(loose()),
					sequenceName: nullable(str()),
				}),
			),
		},
	},
	{
		method: "DELETE",
		path: "/api/v1/sequences/enrollments/:enrollmentId",
		operationId: "cancelEnrollment",
		tag: "Sequences",
		summary: "Cancel an enrollment and its pending emails",
		responses: { 200: json(ref("Success")) },
	},

	// ---- Migration (admin + X-Migration-Token)
	{
		method: "GET",
		path: "/api/v1/_migrate/mailboxes/:mailboxId/status",
		operationId: "getMigrationStatus",
		tag: "Migration",
		summary: "Compare row counts between legacy and current namespace (admin)",
		description: "404 unless MIGRATION_TOKEN is configured; 409 without a LEGACY_MAILBOX binding.",
		headers: [MIGRATION_TOKEN],
		responses: {
			200: json(
				loose({ mailboxId: str(), legacy: loose(), current: loose(), emailsOutstanding: int() }),
			),
		},
		errors: [409],
	},
	// ---- Suppressions (reads: any member, mail:read; writes: admin, mailboxes:manage or admin)
	{
		method: "GET",
		path: "/api/v1/suppressions",
		operationId: "listSuppressions",
		tag: "Suppressions",
		summary: "List suppressed addresses, newest first",
		description:
			"Addresses that sequences, template sends and non-transactional sends skip. Unsubscribes come from the public `/u/{token}` page (GET confirms, POST is RFC 8058 one-click; outside /api/v1, so not listed here) and from mailto replies; hard bounces from DSNs, the delivery reconciler and E_RECIPIENT_SUPPRESSED.",
		query: [
			q("q", str(), "Substring of the address."),
			q("scope", str(), '"global" or a sending domain.'),
			q("reason", strEnum(["unsubscribed", "hard_bounce", "complaint", "manual"])),
			q("limit", int({ minimum: 1, maximum: 500 }), "Page size (default 50)."),
			q("offset", int({ minimum: 0 }), "Entries to skip."),
		],
		responses: {
			200: json(obj({ items: arr(ref("Suppression")), total: int(), limit: int(), offset: int() }, ["items", "total"])),
		},
	},
	{
		method: "POST",
		path: "/api/v1/suppressions",
		operationId: "addSuppressions",
		tag: "Suppressions",
		summary: "Suppress one address or a batch (admin)",
		body: {
			oneOf: [
				ref("SuppressionInput"),
				obj({ entries: arr(ref("SuppressionInput"), { minItems: 1, maxItems: 1000 }) }, ["entries"]),
			],
		},
		responses: {
			200: json(ref("SuppressionAddResult"), "Nothing new (already listed)"),
			201: json(ref("SuppressionAddResult"), "Added"),
		},
	},
	{
		method: "POST",
		path: "/api/v1/suppressions/import",
		operationId: "importSuppressions",
		tag: "Suppressions",
		summary: "Bulk import from CSV (admin)",
		description:
			"JSON `{csv, scope?, reason?}`, or a raw CSV body with `?scope=&reason=`. One address per line, or columns address,scope,reason (an `email` column works too). Up to 10,000 rows and 5 MB; bad rows are skipped and reported by line.",
		body: obj(
			{
				csv: str(),
				scope: str({ description: "For rows without one; default global." }),
				reason: strEnum(["unsubscribed", "hard_bounce", "complaint", "manual"]),
			},
			["csv"],
		),
		responses: {
			200: json(
				obj({
					added: int(),
					existing: int(),
					rows: int(),
					maxRows: int(),
					errorCount: int(),
					errors: arr(obj({ line: int(), error: str() })),
				}),
			),
		},
		errors: [413],
	},
	{
		method: "POST",
		path: "/api/v1/suppressions/check",
		operationId: "checkSuppressions",
		tag: "Suppressions",
		summary: "Which of these addresses are suppressed",
		description: "Read-only; a POST only to carry the list. With `from` (a mailbox or domain) only entries that apply to it are returned.",
		body: obj(
			{ addresses: arr(str(), { minItems: 1, maxItems: 200 }), from: str() },
			["addresses"],
		),
		responses: { 200: json(obj({ items: arr(ref("Suppression")) }, ["items"])) },
	},
	{
		method: "DELETE",
		path: "/api/v1/suppressions/:id",
		operationId: "deleteSuppression",
		tag: "Suppressions",
		summary: "Remove an entry (admin)",
		responses: { 200: json(ref("Success")) },
	},
	{
		method: "POST",
		path: `${MB}/template-sends`,
		operationId: "sendTemplate",
		tag: "Suppressions",
		summary: "Render a template and send one message per recipient (bulk)",
		description:
			"Non-transactional: suppressed recipients are skipped, and each message carries its own signed List-Unsubscribe link (RFC 8058 one-click), `List-Id: <template-slug.domain>`, and a footer unless the template places {{unsubscribe_url}}. Refused with 423 while the domain's bulk sending is paused. Needs sendAs: template mail has no Sender attribution.",
		capability: ["sendAs"],
		body: obj(
			{
				template: str({ minLength: 1, maxLength: 100 }),
				from: email({ description: "Must be the mailbox address in the path." }),
				recipients: arr(
					obj({ email: email(), variables: obj({}, undefined, { additionalProperties: str() }) }, ["email"]),
					{ minItems: 1, maxItems: 50 },
				),
				variables: obj({}, undefined, { additionalProperties: str(), description: "Shared; per-recipient values win." }),
				track: bool({
				description:
						"false sends this message without open/click tracking. Omit to follow the mailbox setting; true cannot override a mailbox that has tracking off or a recipient who opted out.",
				}),
			},
			["template", "recipients"],
		),
		responses: {
			200: json(ref("TemplateSendResult"), "Nothing sent"),
			202: json({ oneOf: [ref("TemplateSendResult"), ref("PendingApproval")] }, "At least one message sent, or the batch was held for approval (every rendered message is stored)"),
		},
		errors: [423, 429],
	},
	// ---- Sending health (spam-rate circuit breaker) and per-mailbox send caps
	{
		method: "GET",
		path: "/api/v1/sending-health",
		operationId: "listSendingHealth",
		tag: "Sending health",
		summary: "Spam complaint rate and bulk-pause state per sending domain",
		description:
			"Rolling 7-day complaints / delivered per sending domain, from the local delivery ledger and, when CF_ANALYTICS_TOKEN is set, Cloudflare's complaint and sending datasets (the worse of the two wins). Above 0.1% the level is `warning` and a `deliverability.warning` webhook fires; above 0.3% (the Gmail/Yahoo limit) bulk sends (sequences, template sends, `transactional:false`) are paused until an administrator resumes them. Below 100 delivered the level is `insufficient_volume`. Members see the domains of mailboxes they can access.",
		responses: {
			200: json(
				obj({
					domains: arr(ref("SendingDomainHealth")),
					thresholds: obj({ warning: num(), pause: num(), window_days: int(), minimum_delivered: int() }),
				}),
			),
		},
	},
	{
		method: "POST",
		path: "/api/v1/sending-health/evaluate",
		operationId: "evaluateSendingHealth",
		tag: "Sending health",
		summary: "Re-evaluate every sending domain now (admin)",
		description: "The cron does this hourly. May pause a domain and send webhooks, exactly like the scheduled run.",
		responses: {
			200: json(
				loose({
					evaluated: int(),
					notified: int(),
					paused: arr(str()),
					domains: arr(ref("SendingDomainHealth")),
					provider: strEnum(["used", "unavailable", "error"]),
				}),
			),
		},
	},
	{
		method: "POST",
		path: "/api/v1/sending-health/:domain/resume",
		operationId: "resumeBulkSending",
		tag: "Sending health",
		summary: "Resume paused bulk sending for a domain (admin, audited)",
		description:
			"Writes a `sending.resume` audit entry. The breaker will not re-pause the domain for 24 hours, since the 7-day window still holds the complaints that tripped it.",
		responses: { 200: json(obj({ domain: ref("SendingDomainHealth") })) },
		errors: [503],
	},
	{
		method: "POST",
		path: "/api/v1/sending-health/:domain/pause",
		operationId: "pauseBulkSending",
		tag: "Sending health",
		summary: "Pause bulk sending for a domain by hand (admin, audited)",
		body: obj({ reason: str({ maxLength: 300 }) }, undefined, { additionalProperties: false }),
		bodyOptional: true,
		responses: { 200: json(obj({ domain: ref("SendingDomainHealth") })) },
		errors: [503],
	},
	{
		method: "GET",
		path: `${MB}/send-limits`,
		operationId: "getSendLimits",
		tag: "Sending health",
		summary: "The mailbox's send caps and usage, plus the account quota (admins)",
		responses: { 200: json(ref("SendLimits")) },
	},
	{
		method: "PUT",
		path: `${MB}/send-limits`,
		operationId: "updateSendLimits",
		tag: "Sending health",
		summary: "Change the mailbox's send caps (admin, audited)",
		description: "Hourly 1-1,000 and daily 1-10,000; the hourly cap may not exceed the daily one. Writes a `mailbox.send_limits` audit entry.",
		body: obj(
			{ hourly: int({ minimum: 1, maximum: 1000 }), daily: int({ minimum: 1, maximum: 10000 }) },
			undefined,
			{ additionalProperties: false },
		),
		responses: { 200: json(ref("SendLimits")) },
	},
	// ---- Usage (admin)
	{
		method: "GET",
		path: "/api/v1/usage",
		operationId: "getUsage",
		tag: "Usage",
		summary: "This month's usage and projected cost: Email Service, Workers AI, R2, Durable Objects, caps and budget (admin)",
		description:
			"Month to date (UTC) with a linear month-end projection. Email: Cloudflare's account-wide send count (envelope recipients) against the 3,000 included on Workers Paid, then $0.35 per 1,000; without CF_ANALYTICS_TOKEN, this app's own ledger in messages. " +
			"AI: this app's calls per feature, counted locally, plus Cloudflare's neurons (account-wide; 10,000 a day free, then $0.011 per 1,000). " +
			"Cloudflare data is cached 5 minutes; `refresh=1` skips the cache.",
		query: [q("refresh", strEnum(["1"]), "Skip the 5-minute cache.")],
		responses: { 200: json(ref("Usage")) },
	},
	{
		method: "PUT",
		path: "/api/v1/usage/budget",
		operationId: "updateUsageBudget",
		tag: "Usage",
		summary: "Set or clear the monthly budget thresholds (admin, audited)",
		description:
			"When projected AI or email cost for the month passes its threshold, the Usage tab shows a banner and a `usage.budget_exceeded` webhook fires once per month per kind. Omit a key to keep it; null clears it.",
		body: obj(
			{ ai_usd: nullable(num({ minimum: 0, maximum: 1_000_000 })), email_usd: nullable(num({ minimum: 0, maximum: 1_000_000 })) },
			undefined,
			{ additionalProperties: false },
		),
		responses: { 200: json(obj({ budget: ref("UsageBudget") }, ["budget"])) },
		errors: [503],
	},
	// ---- Domains (admin; scoped tokens need domains:manage or admin)
	{
		method: "GET",
		path: "/api/v1/domains",
		operationId: "listDomains",
		tag: "Domains",
		summary: "List served domains with routing, sending and catch-all status (admin)",
		responses: { 200: json(obj({ domains: arr(ref("Domain")), cloudflare: ref("CloudflareInfo") })) },
	},
	{
		method: "POST",
		path: "/api/v1/domains",
		operationId: "createDomain",
		tag: "Domains",
		summary: "Add a domain (admin)",
		body: obj(
			{
				hostname: str({ maxLength: 253 }),
				displayName: str({ maxLength: 100 }),
				zoneId: str({ pattern: "^[a-fA-F0-9]{32}$" }),
				catchAllMailbox: email({ description: "Existing mailbox on the same domain." }),
			},
			["hostname"],
		),
		responses: { 201: json(obj({ domain: ref("Domain") }), "Created") },
		errors: [409],
	},
	{
		method: "GET",
		path: "/api/v1/domains/:id",
		operationId: "getDomain",
		tag: "Domains",
		summary: "One domain with expected DNS records, manual steps and the last audit and provisioning run (admin)",
		responses: {
			200: json(
				obj({
					domain: ref("Domain"),
					records: arr(ref("DnsRecordSpec")),
					manualSteps: arr(str()),
					audit: nullable(loose()),
					provision: nullable(loose()),
					cloudflare: ref("CloudflareInfo"),
				}),
			),
		},
	},
	{
		method: "PATCH",
		path: "/api/v1/domains/:id",
		operationId: "updateDomain",
		tag: "Domains",
		summary: "Rename a domain or set or clear its catch-all mailbox (admin)",
		body: obj({ displayName: str({ maxLength: 100 }), catchAllMailbox: nullable(email()) }),
		responses: { 200: json(obj({ domain: ref("Domain") })) },
	},
	{
		method: "PUT",
		path: "/api/v1/domains/:id/look",
		operationId: "updateDomainLook",
		tag: "Domains",
		summary: "Change a domain's icon and colour (admin)",
		description:
			"How the domain's mailboxes are headed inside the app. A logo or accent set on the domain's product always wins. Omitted fields are unchanged; any kind here removes an uploaded picture.",
		body: obj({
			kind: strEnum(["auto", "icon"]),
			icon: nullable(strEnum([...MAILBOX_ICONS])),
			color: nullable(str({ pattern: "^#[0-9a-fA-F]{6}$" })),
		}),
		responses: { 200: json(obj({ look: nullable(ref("MailboxLook")) }, ["look"])) },
	},
	{
		method: "PUT",
		path: "/api/v1/domains/:id/look/image",
		operationId: "putDomainLookImage",
		tag: "Domains",
		summary: "Upload a domain's picture, base64 (admin)",
		description: "PNG, JPEG, WebP or GIF, up to 256 KB. Square works best.",
		body: obj({ content: str() }, ["content"]),
		responses: { 200: json(obj({ look: nullable(ref("MailboxLook")) }, ["look"])) },
	},
	{
		method: "POST",
		path: "/api/v1/domains/:id/look/favicon",
		operationId: "fetchDomainFavicon",
		tag: "Domains",
		summary: "Fetch the site's favicon as the domain's picture (admin)",
		description:
			"The domain's own HTML is the first source; Google's favicon service is the fallback, and its generic globe for an unknown site is not kept. 404 when no favicon is found.",
		responses: { 200: json(obj({ look: nullable(ref("MailboxLook")) }, ["look"])) },
		errors: [404],
	},
	{
		method: "GET",
		path: "/api/v1/domains/:id/look/image",
		operationId: "getDomainLookImage",
		tag: "Domains",
		summary: "A domain's uploaded picture or favicon",
		capability: ["read"],
		query: [q("v", str(), "Version, from imageUrl. Lets the response be cached.")],
		responses: { 200: binary("image/*", "The picture") },
		errors: [404],
	},
	{
		method: "DELETE",
		path: "/api/v1/domains/:id",
		operationId: "deleteDomain",
		tag: "Domains",
		summary: "Remove a runtime domain with no mailboxes (admin)",
		responses: { 200: json(obj({ ok: bool() })) },
		errors: [409],
	},
	{
		method: "POST",
		path: "/api/v1/domains/:id/verify",
		operationId: "verifyDomain",
		tag: "Domains",
		summary: "Re-run the DNS audit for a domain (admin)",
		responses: { 200: json(obj({ domain: ref("Domain"), audit: loose() })) },
	},
	{
		method: "POST",
		path: "/api/v1/domains/:id/provision",
		operationId: "provisionDomain",
		tag: "Domains",
		summary: "Configure routing, sending and catch-all through the Cloudflare API (admin; needs a Cloudflare connection or CF_API_TOKEN)",
		body: obj({
			overwriteCatchAll: bool(),
			confirmEnvDomain: bool({ description: "Required for a domain from DOMAINS/ZONES." }),
		}),
		bodyOptional: true,
		responses: { 200: json(obj({ domain: ref("Domain"), provision: loose() })) },
		errors: [412, 428],
	},
	{
		method: "GET",
		path: "/api/v1/domains/:id/sending",
		operationId: "getDomainSending",
		tag: "Domains",
		summary:
			"The domain's sending provider: Cloudflare (default), Amazon SES or Resend, with the webhook URL, last event and last connection test (admin). Never returns a secret",
		responses: { 200: json(ref("DomainSending")) },
	},
	{
		method: "PUT",
		path: "/api/v1/domains/:id/sending",
		operationId: "setDomainSending",
		tag: "Domains",
		summary:
			"Save the domain's sending settings (admin). SES or Resend becomes active only after a passing connection test of the saved settings; until then the response has blockedReason and mail goes through Cloudflare. Omitted secrets are kept",
		body: obj(
			{
				provider: strEnum(["cloudflare", "ses", "resend"]),
				region: str({ description: "SES region, e.g. us-east-1. Required for ses." }),
				accessKeyId: str({ pattern: "^AKIA[0-9A-Z]{16}$", description: "IAM access key ID. Required for ses." }),
				secretAccessKey: str({
					pattern: "^[A-Za-z0-9/+=]{40}$",
					writeOnly: true,
					description: "IAM secret access key. Write-only: stored encrypted, never returned.",
				}),
				configurationSet: nullable(str({ pattern: "^[A-Za-z0-9_-]{1,64}$" })),
				snsTopicArn: nullable(
					str({
						pattern: "^arn:aws:sns:[a-z]{2}-[a-z]+-\\d:\\d{12}:[A-Za-z0-9_-]{1,256}$",
						description: "SES only: the SNS topic events arrive from, in the same region.",
					}),
				),
				apiKey: str({
					pattern: "^re_[A-Za-z0-9_]{8,200}$",
					writeOnly: true,
					description: "Resend API key. Write-only. Required the first time for resend.",
				}),
				webhookSecret: nullable(
					str({
						pattern: "^whsec_[A-Za-z0-9+/]{16,200}={0,2}$",
						writeOnly: true,
						description: "Resend webhook signing secret. Write-only; null clears it.",
					}),
				),
			},
			["provider"],
		),
		responses: { 200: json(ref("DomainSending")) },
	},
	{
		method: "DELETE",
		path: "/api/v1/domains/:id/sending",
		operationId: "resetDomainSending",
		tag: "Domains",
		summary: "Send through Cloudflare again and forget every stored SES and Resend setting and secret (admin)",
		responses: { 200: json(ref("DomainSending")) },
	},
	{
		method: "POST",
		path: "/api/v1/domains/:id/sending/test",
		operationId: "testDomainSending",
		tag: "Domains",
		summary:
			"Test the provider settings (admin). SES: GetAccount, GetEmailIdentity and GetConfigurationSet, one at a time. Resend: GET /domains. sendTest:true also sends one message to the provider's test address. Optional fields test unsaved values",
		body: obj({
			provider: strEnum(["ses", "resend"]),
			region: str(),
			accessKeyId: str({ pattern: "^AKIA[0-9A-Z]{16}$" }),
			secretAccessKey: str({ pattern: "^[A-Za-z0-9/+=]{40}$", writeOnly: true }),
			configurationSet: nullable(str({ pattern: "^[A-Za-z0-9_-]{1,64}$" })),
			apiKey: str({ pattern: "^re_[A-Za-z0-9_]{8,200}$", writeOnly: true }),
			sendTest: bool({ description: "Also send to success@simulator.amazonses.com (SES) or delivered@resend.dev (Resend)." }),
		}),
		bodyOptional: true,
		responses: { 200: json(obj({ test: ref("SendingTestResult"), sending: ref("DomainSending") }, ["test", "sending"])) },
		errors: [409, 412],
	},
	{
		method: "GET",
		path: `${MB}/aliases`,
		operationId: "listMailboxAliases",
		tag: "Domains",
		summary: "Addresses this mailbox can send as and receive at, besides its own",
		responses: { 200: json(obj({ aliases: arr(email()) })) },
	},
	{
		method: "PUT",
		path: `${MB}/aliases`,
		operationId: "setMailboxAliases",
		tag: "Domains",
		summary: "Replace a mailbox's aliases (admin)",
		body: obj({ aliases: arr(email()) }, ["aliases"]),
		responses: { 200: json(loose({ aliases: arr(email()) })) },
		errors: [409],
	},

	// ---- Health and status
	{
		method: "GET",
		path: "/api/v1/health",
		operationId: "getHealth",
		tag: "Meta",
		summary: "Liveness and the app version; needs no credentials",
		public: true,
		responses: { 200: json(obj({ ok: bool(), version: str() }, ["ok", "version"])) },
	},
	{
		method: "GET",
		path: "/api/v1/system/status",
		operationId: "getSystemStatus",
		tag: "Meta",
		summary: "The deployment's version and a checklist of bindings and secrets (admin)",
		responses: {
			200: json(
				obj(
					{
						version: str(),
						ok: bool(),
						checks: arr(obj({ id: str(), label: str(), ok: bool(), detail: nullable(str()), required: bool() })),
					},
					["version", "ok", "checks"],
				),
			),
		},
	},

	{
		method: "GET",
		path: "/api/v1/system/updates",
		operationId: "getSystemUpdates",
		tag: "Meta",
		summary: "The version this deployment runs, the newest release and the notes of every newer one (admin)",
		description:
			"Read from the licence server's release feed and cached for an hour; `refresh=1` asks again. Updating happens in your copy of the repository: the cloudmail-update workflow opens a pull request, or run `npm run update`.",
		query: [{ name: "refresh", in: "query", required: false, schema: str({ enum: ["1"] }) }],
		responses: {
			200: json(
				obj(
					{
						current: str(),
						latest: nullable(str()),
						updateAvailable: bool(),
						security: bool(),
						manual: bool(),
						releases: arr(
							obj(
								{ version: str(), published_at: str(), security: bool(), manual: bool(), notes: str(), url: str() },
								["version", "published_at", "security", "manual", "notes", "url"],
							),
						),
						incomplete: bool(),
						repository: nullable(str()),
						canPrepare: bool(),
						checkedAt: nullable(int()),
						error: nullable(str()),
					},
					["current", "latest", "updateAvailable", "security", "manual", "releases", "checkedAt", "error"],
				),
			),
		},
	},

	{
		method: "POST",
		path: "/api/v1/system/updates/prepare",
		operationId: "prepareSystemUpdate",
		tag: "Meta",
		summary: "Request a release in the configured GitHub repository (admin browser session only)",
		description: "Dispatches cloudmail-update.yml for the reviewed version. Acceptance does not mean the Worker has deployed.",
		body: obj({ version: str(), confirmed: bool() }, ["version", "confirmed"]),
		responses: { 202: json(obj({ version: str(), runId: nullable(int()) }, ["version", "runId"])) },
		errors: [409, 502],
	},
	{
		method: "POST",
		path: "/api/v1/system/updates/verify",
		operationId: "verifySystemUpdate",
		tag: "Meta",
		summary: "Open and verify the account store and one page of mailboxes (admin browser session only)",
		description: "Opening a mailbox runs outstanding migrations. Repeat with the returned cursor until null. Failed contains mailbox ids.",
		body: obj({ version: str(), cursor: nullable(str()) }, ["version"]),
		responses: { 200: json(obj({ version: str(), checked: int(), failed: arr(str()), cursor: nullable(str()) }, ["version", "checked", "failed", "cursor"])) },
		errors: [409, 503],
	},

	// ---- Group addresses (admin; scoped tokens need mailboxes:manage)
	{
		method: "GET",
		path: "/api/v1/groups",
		operationId: "listGroups",
		tag: "Domains",
		summary: "Group addresses and their member mailboxes (admin)",
		responses: {
			200: json(
				obj({
					groups: arr(
						obj(
							{ address: email(), name: str(), members: arr(email()), createdAt: int(), updatedAt: int() },
							["address", "name", "members"],
						),
					),
				}),
			),
		},
	},
	{
		method: "PUT",
		path: "/api/v1/groups/:address",
		operationId: "putGroup",
		tag: "Domains",
		summary: "Create or replace a group address (admin)",
		description:
			"Mail to the group is delivered as a copy into each member mailbox. The address must be on a served domain and not already a mailbox or alias; members must be mailboxes on this deployment (at most 25). Group copies don't trigger members' vacation auto-replies.",
		body: obj({ name: str(), members: arr(email(), { maxItems: 25 }) }, ["members"]),
		responses: { 200: json(loose({ group: loose({}) }), "Updated"), 201: json(loose({ group: loose({}) }), "Created") },
		errors: [409],
	},
	{
		method: "DELETE",
		path: "/api/v1/groups/:address",
		operationId: "deleteGroup",
		tag: "Domains",
		summary: "Delete a group address (admin)",
		responses: { 204: noContent("Deleted") },
	},

	// ---- Webhooks (scoped tokens need webhooks:manage; admins manage all,
	// mailbox owners manage hooks limited to mailboxes they own)
	{
		method: "GET",
		path: "/api/v1/webhooks/events",
		operationId: "listWebhookEvents",
		tag: "Webhooks",
		summary: "The event types and the retry policy",
		responses: {
			200: json(
				obj({
					events: arr(obj({ type: strEnum(WEBHOOK_EVENT_TYPES), label: str(), hint: str() })),
					retry: obj({
						maxAttempts: int(),
						delaysMs: arr(int()),
						jitter: num({ description: "Each wait is moved by up to this fraction either way." }),
					}),
				}),
			),
		},
	},
	// ---- Integrations (adapters and connections); same authority as webhooks
	{
		method: "GET",
		path: "/api/v1/adapters",
		operationId: "listAdapters",
		tag: "Integrations",
		summary: "The integrations this deployment offers, and which are installed",
		responses: { 200: json(arr(ref("Adapter"))) },
		errors: [503],
	},
	{
		method: "POST",
		path: "/api/v1/adapters/:type/install",
		operationId: "installAdapter",
		tag: "Integrations",
		summary: "Install an adapter (administrators)",
		description: "Costs nothing until a connection uses it. With an API token: an administrator's token with `webhooks:manage` or `admin`.",
		responses: { 200: json(ref("Adapter")) },
		errors: [403, 404],
	},
	{
		method: "DELETE",
		path: "/api/v1/adapters/:type",
		operationId: "removeAdapter",
		tag: "Integrations",
		summary: "Remove an adapter and every connection made with it (administrators)",
		responses: { 200: json(obj({ removed: arr(str()) }, ["removed"])) },
		errors: [403, 404],
	},
	{
		method: "GET",
		path: "/api/v1/connections",
		operationId: "listConnections",
		tag: "Integrations",
		summary: "Connections you can manage",
		query: [q("adapter", ADAPTER_TYPE), q("mailbox", str(), "Only connections that cover this mailbox.")],
		responses: { 200: json(arr(ref("Connection"))) },
	},
	{
		method: "POST",
		path: "/api/v1/connections",
		operationId: "createConnection",
		tag: "Integrations",
		summary: "Connect a destination (a Discord or Slack channel, a Telegram chat, a Teams channel, an ntfy topic, a GitHub repository's issues) for some mailboxes",
		description:
			"`secret` is the adapter's credential: Discord, the channel webhook URL; Slack, the incoming webhook URL; Telegram, the bot token (then pair a chat); Teams, the Workflows URL; ntfy, the topic URL (`?auth=` for a protected topic); GitHub Issues, a fine-grained access token with Issues read and write on one repository, with `options.repo`. It is stored encrypted and never returned. A rule's `notify` action (or `create_ticket`, for a ticket connection) then names the connection's id. `mailboxes: null` (every mailbox) needs an administrator.",
		body: obj(
			{
				adapter: ADAPTER_TYPE,
				name: str({ minLength: 1, maxLength: 100 }),
				mailboxes: nullable(arr(str(), { minItems: 1, maxItems: 100 })),
				secret: str({ minLength: 1, maxLength: 2000 }),
				options: ref("ConnectionOptions"),
			},
			["adapter", "name", "mailboxes", "secret"],
		),
		responses: { 201: json(ref("Connection"), "Created") },
		errors: [403, 409, 422],
	},
	{
		method: "GET",
		path: "/api/v1/connections/:id",
		operationId: "getConnection",
		tag: "Integrations",
		summary: "One connection",
		responses: { 200: json(ref("Connection")) },
		errors: [404],
	},
	{
		method: "PATCH",
		path: "/api/v1/connections/:id",
		operationId: "updateConnection",
		tag: "Integrations",
		summary: "Rename, change mailboxes, or replace the credential (which also lifts a pause)",
		body: obj({
			name: str({ minLength: 1, maxLength: 100 }),
			mailboxes: nullable(arr(str(), { minItems: 1, maxItems: 100 })),
			secret: str({ minLength: 1, maxLength: 2000 }),
			options: ref("ConnectionOptions"),
		}),
		responses: { 200: json(ref("Connection")) },
		errors: [403, 404, 409, 422],
	},
	{
		method: "POST",
		path: "/api/v1/connections/:id/pair",
		operationId: "pairConnection",
		tag: "Integrations",
		summary: "Telegram: list the chats that messaged the bot, or pair one",
		description:
			"Without `chatId`, lists the chats that wrote to the bot lately (Telegram's getUpdates). With `chatId` from that list, pairs it; a chat that never wrote to the bot is refused. Pairing lifts a \"pair a chat first\" pause.",
		body: obj({ chatId: str({ maxLength: 40 }) }),
		responses: { 200: json(obj({ chats: arr(ref("TelegramChat")), connection: ref("Connection") }, ["chats", "connection"])) },
		errors: [404, 409, 422, 502, 503],
	},
	{
		method: "DELETE",
		path: "/api/v1/connections/:id",
		operationId: "deleteConnection",
		tag: "Integrations",
		summary: "Delete a connection and its queue",
		responses: { 204: noContent("Deleted") },
		errors: [404],
	},
	{
		method: "POST",
		path: "/api/v1/connections/:id/test",
		operationId: "testConnection",
		tag: "Integrations",
		summary: "Send a sample notification now",
		description: "For a ticket connection, a read-only check of the credential and the repository or team instead: no ticket is opened.",
		responses: {
			200: json(
				obj(
					{ ok: bool(), status: nullable(int()), error: nullable(str()), detail: str({ description: "Ticket connections: what the check found." }) },
					["ok", "status", "error"],
				),
			),
		},
		errors: [404, 409],
	},
	{
		method: "GET",
		path: "/api/v1/connections/:id/deliveries",
		operationId: "listConnectionDeliveries",
		tag: "Integrations",
		summary: "Recent notifications through this connection, newest first",
		query: [q("limit", int({ minimum: 1, maximum: 200 }), "Default 50.")],
		responses: { 200: json(arr(ref("NotifyDelivery"))) },
		errors: [404],
	},
	{
		method: "POST",
		path: "/api/v1/connections/:id/deliveries/:deliveryId/retry",
		operationId: "retryConnectionDelivery",
		tag: "Integrations",
		summary: "Send one notification again now",
		responses: { 200: json(ref("NotifyDelivery")) },
		errors: [404],
	},
	{
		method: "GET",
		path: "/api/v1/connections/:id/tickets",
		operationId: "listConnectionTickets",
		tag: "Integrations",
		summary: "Recent tickets a ticket connection opened, newest first",
		description: "One ticket per conversation; replies to it are added as comments. Only tickets for mailboxes the connection covers now.",
		query: [q("limit", int({ minimum: 1, maximum: 200 }), "Default 50.")],
		responses: { 200: json(arr(ref("Ticket"))) },
		errors: [404, 422],
	},
	{
		method: "POST",
		path: "/api/v1/connections/:id/tickets/:ticketId/retry",
		operationId: "retryConnectionTicket",
		tag: "Integrations",
		summary: "Try a failed ticket again now",
		description:
			"A ticket whose create may have reached the service is looked for first. The exception: when `lastError` says CloudMail cannot check for a duplicate, look in the repository before retrying, because that retry opens a new issue. For a linked ticket, its failed replies are sent again.",
		responses: { 200: json(ref("Ticket")) },
		errors: [404, 409, 422],
	},
	{
		method: "POST",
		path: "/api/v1/connections/:id/adopt",
		operationId: "adoptConnection",
		tag: "Integrations",
		summary: "Take over a connection paused because its owner lost access (administrators)",
		responses: { 200: json(ref("Connection")) },
		errors: [403, 404],
	},
	{
		method: "GET",
		path: "/api/v1/webhooks",
		operationId: "listWebhooks",
		tag: "Webhooks",
		summary: "List the webhook endpoints you can manage",
		responses: { 200: json(obj({ webhooks: arr(ref("Webhook")) })) },
		errors: [503],
	},
	{
		method: "POST",
		path: "/api/v1/webhooks",
		operationId: "createWebhook",
		tag: "Webhooks",
		summary: "Create an endpoint; the signing secret is returned once",
		body: obj(
			{
				name: str({ minLength: 1, maxLength: 100 }),
				url: str({ format: "uri", description: "https only; private and internal hosts are refused." }),
				events: WebhookEvents,
				mailboxes: nullable(arr(email(), { maxItems: 100, description: "Omit or null for every mailbox (administrators only)." })),
				enabled: bool(),
			},
			["name", "url", "events"],
		),
		responses: { 201: json(obj({ webhook: ref("Webhook"), secret: str({ description: "whsec_…, shown once." }) }), "Created") },
		errors: [503],
	},
	{
		method: "GET",
		path: "/api/v1/webhooks/engine",
		operationId: "getWebhookEngine",
		tag: "Webhooks",
		summary: "How webhooks are sent: each endpoint's own queue or the shared one (administrators)",
		description:
			"Since 1.31.0 each endpoint moves to its own queue (a Durable Object), one at a time, with the same ids, payloads, signatures and event ids. " +
			"Events queued before an endpoint moved are still sent from the shared queue, and its delivery log merges both.",
		responses: { 200: json(obj({ engine: ref("WebhookEngine") }, ["engine"])) },
		errors: [403, 503],
	},
	{
		method: "PUT",
		path: "/api/v1/webhooks/engine",
		operationId: "setWebhookEngine",
		tag: "Webhooks",
		summary: "Choose where endpoints run; `legacy` moves them all back at once (administrators)",
		description:
			"`legacy` is the roll back: new events and events not yet handed over queue in the shared queue at once, and each endpoint's own queue still sends what it already has. " +
			"Set it, and wait until `pending.shard` is 0, before deploying a version older than 1.31.0.",
		body: obj({ target: strEnum(["shard", "legacy"]) }, ["target"]),
		responses: { 200: json(obj({ engine: ref("WebhookEngine") }, ["engine"])) },
		errors: [400, 403, 503],
	},
	{
		method: "GET",
		path: "/api/v1/webhooks/:id",
		operationId: "getWebhook",
		tag: "Webhooks",
		summary: "One webhook endpoint",
		responses: { 200: json(obj({ webhook: ref("Webhook") })) },
	},
	...(["PATCH", "PUT"] as const).map(
		(method): RouteDef => ({
			method,
			path: "/api/v1/webhooks/:id",
			operationId: method === "PATCH" ? "updateWebhook" : "replaceWebhookFields",
			tag: "Webhooks",
			summary:
				method === "PATCH"
					? "Change an endpoint's name, URL, events, mailboxes or enabled flag; re-enabling resets the failure count"
					: "Same as PATCH, for clients that use PUT for partial updates",
			body: obj({
				name: str({ minLength: 1, maxLength: 100 }),
				url: str({ format: "uri" }),
				events: WebhookEvents,
				mailboxes: nullable(arr(email(), { maxItems: 100 })),
				enabled: bool(),
			}),
			responses: { 200: json(obj({ webhook: ref("Webhook") })) },
		}),
	),
	{
		method: "DELETE",
		path: "/api/v1/webhooks/:id",
		operationId: "deleteWebhook",
		tag: "Webhooks",
		summary: "Delete an endpoint and its delivery log",
		responses: { 200: json(obj({ status: str(), id: str() })) },
	},
	{
		method: "POST",
		path: "/api/v1/webhooks/:id/adopt",
		operationId: "adoptWebhook",
		tag: "Webhooks",
		summary: "Take over an endpoint (admin): it runs on your access from now on, and a paused one resumes",
		responses: { 200: json(obj({ webhook: ref("Webhook") })) },
	},
	{
		method: "POST",
		path: "/api/v1/webhooks/:id/rotate-secret",
		operationId: "rotateWebhookSecret",
		tag: "Webhooks",
		summary: "Replace the signing secret; the old one stops working at once",
		responses: { 200: json(obj({ webhook: ref("Webhook"), secret: str() })) },
	},
	{
		method: "POST",
		path: "/api/v1/webhooks/:id/test",
		operationId: "testWebhook",
		tag: "Webhooks",
		summary: 'Send a sample event (marked "test": true) now and return the result; not retried',
		responses: { 200: json(obj({ delivery: nullable(ref("WebhookDelivery")) })) },
	},
	{
		method: "GET",
		path: "/api/v1/webhooks/:id/deliveries",
		operationId: "listWebhookDeliveries",
		tag: "Webhooks",
		summary: "Recent deliveries, newest first, with every attempt (the last 100 are kept)",
		query: [q("limit", int({ minimum: 1, maximum: 100 }), "How many to return (default 50).")],
		responses: { 200: json(obj({ deliveries: arr(ref("WebhookDelivery")) })) },
	},
	{
		method: "POST",
		path: "/api/v1/webhooks/deliveries/:deliveryId/retry",
		operationId: "retryWebhookDelivery",
		tag: "Webhooks",
		summary: "Re-send one delivery now; nothing is sent while the endpoint is paused",
		description:
			"`outcome` says whether anything went out: `sent` (one attempt was made; `delivery` has its result), " +
			"`paused` (the endpoint's owner lost access, so nothing was sent until an administrator adopts it), or " +
			"`locked` (the licence is locked, so nothing was sent). " +
			"503 `owner_check_unavailable` when the owner's access could not be read: nothing was sent; try again in a few minutes.",
		responses: {
			200: json(
				obj(
					{
						delivery: nullable(ref("WebhookDelivery")),
						outcome: strEnum(["sent", "paused", "locked"]),
					},
					["delivery", "outcome"],
				),
			),
		},
		errors: [503],
	},

	// ---- Privacy
	{
		method: "GET",
		path: `${MB}/settings/tracking`,
		operationId: "getTrackingSettings",
		tag: "Privacy",
		summary: "The mailbox's open, click and attachment tracking toggles",
		responses: { 200: json(ref("TrackingSettings")) },
	},
	{
		method: "PATCH",
		path: `${MB}/settings/tracking`,
		operationId: "updateTrackingSettings",
		tag: "Privacy",
		summary: "Change tracking toggles and the disclosure line",
		capability: SETTINGS,
		body: obj(
			{
				openTracking: bool(),
				clickTracking: bool(),
				attachmentTracking: bool(),
				disclosureEnabled: bool(),
				disclosureText: nullable(str({ maxLength: 300 })),
			},
			undefined,
			{ additionalProperties: false },
		),
		responses: { 200: json(ref("TrackingSettings")) },
	},
	{
		method: "GET",
		path: "/api/v1/privacy",
		operationId: "getPrivacySettings",
		tag: "Privacy",
		summary: "The operator's privacy notice settings and retention periods",
		description: "Rendered publicly at /privacy (outside /api/v1).",
		responses: { 200: json(ref("PrivacySettings")) },
	},
	{
		method: "PUT",
		path: "/api/v1/privacy",
		operationId: "updatePrivacySettings",
		tag: "Privacy",
		summary: "Edit the privacy notice and retention periods (admin)",
		body: loose({}, "Any subset of PrivacySettings except updatedAt; retention fields are clamped to their bounds."),
		responses: { 200: json(ref("PrivacySettings")) },
	},
	{
		method: "GET",
		path: "/api/v1/sender-picture",
		operationId: "getSenderPicture",
		tag: "Privacy",
		summary: "The picture shown next to a sender",
		description:
			"The first that exists of: the brand's BIMI logo, the website icon of the sender's domain, the sender's Gravatar, a generated face. The first three are tried only with v=1, which callers set for a message whose sender_auth is 1. 404 when sender pictures are off or nothing applies. The X-Sender-Picture response header names the source.",
		query: [
			q("a", str({ maxLength: 320 }), "The sender's address."),
			q("m", str({ pattern: "^[01]{4}$" }), "Which sources to try, as four 0/1 flags: brand logos, website icons, Gravatar, generated. Sources the operator switched off are ignored."),
			q("v", strEnum(["1"]), "The message this sender is drawn for was authenticated."),
		],
		responses: { 200: binary("image/*", "The picture") },
		errors: [404],
	},
	{
		method: "GET",
		path: "/api/v1/account/deletion",
		operationId: "getAccountDeletion",
		tag: "Privacy",
		summary: "Whether your account is scheduled for deletion",
		responses: { 200: json(loose({ pending: bool(), requestedAt: int(), purgeAfter: int() })) },
	},
	{
		method: "DELETE",
		path: "/api/v1/account",
		operationId: "deleteAccount",
		tag: "Privacy",
		summary: "Delete your own account after a 7-day grace period",
		description:
			"Needs a browser session that re-confirmed its password or passkey in the last 15 minutes (POST /api/auth/passkeys/reauth). Revokes every session, API token and connected app at once. Mailboxes are never deleted with the account: they stay with the deployment for administrators, and mailboxesKept lists those only you could reach. The owner cannot delete themselves (409 sole_owner).",
		responses: {
			202: json(loose({ status: str(), requestedAt: int(), purgeAfter: int(), mailboxes: arr(str()), mailboxesKept: arr(str()) }), "Scheduled"),
		},
		errors: [409],
	},
	{
		method: "POST",
		path: "/api/v1/account/deletion/cancel",
		operationId: "cancelAccountDeletion",
		tag: "Privacy",
		summary: "Cancel a pending deletion (sessions and tokens stay revoked)",
		bodyOptional: true,
		responses: { 200: json(loose({ status: str() })) },
	},
	{
		method: "GET",
		path: "/api/v1/account/exports",
		operationId: "listAccountExports",
		tag: "Privacy",
		summary: "Your account exports",
		responses: { 200: json(obj({ exports: arr(ref("AccountExport")) }, ["exports"])) },
	},
	{
		method: "POST",
		path: "/api/v1/account/exports",
		operationId: "createAccountExport",
		tag: "Privacy",
		summary: "Start an export of your account and the mailboxes you own",
		description:
			"Built in the background into a ZIP (account.json plus one mbox per mailbox). Poll the list; a ready export carries a signed download link valid for 24 hours. Needs a recently re-confirmed browser session.",
		bodyOptional: true,
		responses: { 200: json(ref("AccountExport"), "An export is already running"), 202: json(ref("AccountExport"), "Started") },
	},
	{
		method: "GET",
		path: "/api/v1/account/exports/:id/download",
		operationId: "downloadAccountExport",
		tag: "Privacy",
		summary: "Download a finished export (signed link)",
		query: [q("token", str(), "The signed token from downloadUrl.")],
		responses: { 200: binary("application/zip", "The archive") },
	},
	// ---- Agent inboxes
	{
		method: "POST",
		path: "/api/v1/agent-inboxes",
		operationId: "createAgentInbox",
		tag: "Agent inboxes",
		summary: "Create a mailbox for an agent, with a scoped token and optional webhook (admin)",
		description:
			"Creates a real mailbox and returns a `ttk_` token restricted to it, with scopes from `send_mode` " +
			"(draft_only: mail:read, mail:draft, mail:organize; approve: also mail:send; auto: also mail:send and mail:send:auto). The token secret and " +
			"the webhook secret are returned once; an idempotent replay returns them as null with `secret_redacted`. " +
			"Cloudflare routing is never changed: `warnings` says when a routing rule is still needed. " +
			"`send_mode` is also the new mailbox's `agentSend.mode`: `approve` holds the agent's sends in Pending approval " +
			"(202 `pending_approval`), `auto` sends them. A recipient outside `allowed_recipients` is refused (422) in every mode, never held.",
		body: obj(
			{
				domain: str({ description: "A domain this deployment serves." }),
				local_part: str({ maxLength: 64, description: "Omit for agent-<6 random characters>." }),
				purpose: str({ minLength: 1, maxLength: 500 }),
				ttl_hours: { type: "number", minimum: 0, maximum: 2160, description: "Hours until it is archived and deleted; must be above 0. Omit for no expiry." },
				allowed_recipients: arr(str(), { maxItems: 200, description: "Addresses or @domain patterns. Omit for no restriction." }),
				send_mode: strEnum(AGENT_SEND_MODES),
				webhook_url: str({ format: "uri", description: "Public https URL; gets every event for this mailbox." }),
				display_name: str({ maxLength: 100 }),
			},
			["domain", "purpose", "send_mode"],
		),
		responses: {
			201: json(
				obj({
					agent_inbox: AgentInbox,
					address: email(),
					token: obj({ id: str(), secret: nullable(str({ description: "ttk_…, shown once." })), scopes: arr(strEnum(TOKEN_SCOPES)), mailboxes: arr(email()), expires_at: nullable(int()) }),
					policy: obj({ send_mode: strEnum(AGENT_SEND_MODES), allowed_recipients: nullable(arr(str())), ttl_hours: nullable({ type: "number" }), expires_at: nullable(int()) }),
					webhook: nullable(obj({ id: str(), url: str(), events: WebhookEvents, secret: nullable(str({ description: "whsec_…, shown once." })) })),
					routing: obj({ routed: bool(), source: strEnum(["catch_all_rule", "provision_record", "unknown"]), warning: nullable(str()) }),
					warnings: arr(str()),
				}),
				"Created",
			),
		},
		errors: [409, 503],
	},
	{
		method: "GET",
		path: "/api/v1/agent-inboxes",
		operationId: "listAgentInboxes",
		tag: "Agent inboxes",
		summary: "List agent inboxes with their expiry (admin)",
		responses: { 200: json(obj({ agent_inboxes: arr(AgentInbox) })) },
	},
	{
		method: "GET",
		path: "/api/v1/agent-inboxes/:address",
		operationId: "getAgentInbox",
		tag: "Agent inboxes",
		summary: "One agent inbox (admin)",
		responses: { 200: json(obj({ agent_inbox: AgentInbox })) },
	},
	{
		method: "PATCH",
		path: "/api/v1/agent-inboxes/:address",
		operationId: "updateAgentInbox",
		tag: "Agent inboxes",
		summary: "Change or clear an agent inbox's recipient restriction",
		description:
			"`allowed_recipients: null` removes the restriction, so the inbox may send to anyone; that is the default. An array of addresses or `@domain`s restricts it to those, and anyone else is refused (never held). Administrators only; a token needs `mailboxes:manage`.",
		body: obj({ allowed_recipients: nullable(arr(str({ description: "An address, or @domain for a whole domain." }))) }, ["allowed_recipients"]),
		responses: { 200: json(obj({ agent_inbox: AgentInbox })) },
		errors: [400],
	},
	{
		method: "DELETE",
		path: "/api/v1/agent-inboxes/:address",
		operationId: "deleteAgentInbox",
		tag: "Agent inboxes",
		summary: "End an agent inbox now: revoke, archive to R2 as mbox, delete (admin)",
		responses: {
			200: json(
				obj({
					ended: obj({
						address: email(),
						token_revoked: bool(),
						webhook_disabled: bool(),
						archive: nullable(obj({ key: str(), messages: int(), truncated: bool() })),
						mailbox_deleted: bool(),
					}),
				}),
			),
		},
	},

	// ---- Realtime events
	{
		method: "GET",
		path: "/api/v1/events/stream",
		operationId: "streamEvents",
		tag: "Events",
		summary: "Realtime events over WebSocket (upgrade required)",
		description:
			"A WebSocket; OpenAPI cannot describe the message exchange, so see docs/realtime.md. Connect with " +
			"`Upgrade: websocket` and a bearer token or session, then send " +
			'`{"type":"subscribe","mailboxes":[...],"events":[...]}`. Each event arrives as ' +
			'`{"type":"event","id":<n>,"event":<webhook payload>}`. Only mailboxes you can read are delivered. ' +
			"`since` replays retained events (24 hours) after that id. Without an upgrade this answers 426.",
		query: [q("since", int({ minimum: 0 }), "Replay events after this id.")],
		responses: {
			101: { description: "Switching Protocols" },
			426: json(obj({ error: str(), events: WebhookEvents }), "Not a WebSocket upgrade"),
		},
		errors: [429, 503],
	},
	{
		method: "GET",
		path: "/api/v1/events/sse",
		operationId: "streamEventsSse",
		tag: "Events",
		summary: "Realtime events as Server-Sent Events",
		description:
			"`text/event-stream` fallback for the WebSocket. Each event is `id: <n>`, `event: <type>`, " +
			"`data: <webhook payload>`. Reconnect with `Last-Event-ID` or `since` to resume.",
		query: [
			q("since", int({ minimum: 0 }), "Replay events after this id."),
			q("mailbox", email(), "Repeatable. Only these mailboxes (must be readable)."),
			q("event", strEnum(WEBHOOK_EVENT_TYPES), "Repeatable. Only these event types."),
		],
		responses: { 200: { description: "An event stream", content: { "text/event-stream": { schema: str() } } } },
		errors: [429, 503],
	},

	{
		method: "POST",
		path: "/api/v1/_migrate/mailboxes/:mailboxId",
		operationId: "migrateMailbox",
		tag: "Migration",
		summary: "Copy a mailbox from the legacy namespace (admin, idempotent)",
		headers: [MIGRATION_TOKEN],
		query: [q("dryRun", strEnum(["1", "true"]), "Report what would be copied without writing.")],
		responses: {
			200: json(loose({ mailboxId: str(), dryRun: bool(), inserted: loose(), legacy: loose(), current: loose() })),
		},
		errors: [409],
	},
];

// -- Build ------------------------------------------------------------------

const PARAM_RE = /:([A-Za-z0-9_]+)/g;

/** `:name` → `{name}`. */
function toOpenApiPath(honoPath: string): string {
	return honoPath.replace(PARAM_RE, "{$1}");
}

/** `{name}` → `:name`. */
function toHonoPath(openApiPath: string): string {
	return openApiPath.replace(/\{([^}]+)\}/g, ":$1");
}

/** The scope a token needs for a route: the guard's, or the capability's. */
function tokenScopeFor(def: RouteDef): ApiTokenScope {
	const concrete = def.path.replace(PARAM_RE, "x");
	const guard = requiredTokenScope(def.method, concrete);
	if (guard !== "mailbox") return guard;
	const cap = def.capability?.[0];
	// Unreachable for a correctly described route (the test asserts it); fail
	// towards the narrowest description rather than claiming less is needed.
	return cap ? CAPABILITY_SCOPE[cap] : "admin";
}

function buildOperation(def: RouteDef): OperationObject {
	const pathParams: ParameterObject[] = [...def.path.matchAll(PARAM_RE)].map((m) => ({
		name: m[1],
		in: "path",
		required: true,
		description:
			m[1] === "deliveryId" && def.path.startsWith("/api/v1/connections/")
				? "Notification id, from GET /api/v1/connections/{id}/deliveries."
				: (PATH_PARAM_DESCRIPTIONS[m[1]] ?? m[1]),
		schema: str(),
	}));
	const keyed = def.method === "POST" && IDEMPOTENT_PATHS.has(def.path);
	const parameters = [
		...pathParams,
		...(def.query ?? []),
		...(def.headers ?? []),
		...(keyed ? [IDEMPOTENCY_KEY_PARAM] : []),
	];

	const out: Record<string, ResponseObject | ReferenceObject> = { ...def.responses };
	if (keyed) {
		// Replays carry `Idempotent-Replayed: true` on whatever status was stored.
		for (const [code, res] of Object.entries(out)) {
			if (Number(code) < 300 && !("$ref" in res)) {
				out[code] = { ...res, headers: { ...(res.headers ?? {}), "Idempotent-Replayed": IDEMPOTENT_REPLAYED } };
			}
		}
		out[409] = { $ref: "#/components/responses/IdempotencyConflict" };
	}
	const codes = new Set<number>(def.errors ?? []);
	if (def.body) codes.add(400);
	if (!def.public) {
		codes.add(401);
		codes.add(403);
	}
	if (pathParams.length) codes.add(404);
	for (const code of [...codes].sort((a, b) => a - b)) {
		if (!out[code]) out[code] = { $ref: `#/components/responses/${ERROR_RESPONSE[code]}` };
	}

	const op: OperationObject = {
		operationId: def.operationId,
		tags: [def.tag],
		summary: def.summary,
		...(def.description ? { description: def.description } : {}),
		...(parameters.length ? { parameters } : {}),
		...(def.body
			? {
					requestBody: {
						required: !def.bodyOptional,
						content: { [def.bodyMediaType ?? "application/json"]: { schema: def.body } },
					},
				}
			: {}),
		responses: out,
		...(def.public ? { security: [] } : {}),
		"x-token-scope": tokenScopeFor(def),
		...(def.capability ? { "x-mailbox-capability": def.capability } : {}),
	};
	return op;
}

function buildPaths(defs: RouteDef[]): Record<string, PathItemObject> {
	const paths: Record<string, PathItemObject> = {};
	for (const def of defs) {
		const key = toOpenApiPath(def.path);
		const item = (paths[key] ??= {});
		item[def.method.toLowerCase() as HttpMethod] = buildOperation(def);
	}
	return paths;
}

const TAGS = [
	"Me/Config",
	"Branding",
	"Preferences",
	"Access",
	"Mailboxes",
	"Delegates",
	"Emails",
	"Drafts",
	"Threads",
	"Folders",
	"Labels",
	"Search",
	"Signatures",
	"Snooze",
	"Follow-ups",
	"Calendar",
	"Contacts",
	"Triage",
	"Screener",
	"Scheduled sends",
	"Rules",
	"Forwarding",
	"Integrations",
	"Senders",
	"Export",
	"Approvals",
	"Audit",
	"People",
	"Products",
	"Analytics",
	"Templates",
	"Sequences",
	"Domains",
	"Licence",
	"Suppressions",
	"Sending health",
	"Usage",
	"Webhooks",
	"Agent inboxes",
	"Events",
	"AI",
	"Notifications",
	"Privacy",
	"Import",
	"Migration",
	"Meta",
];

export const openApiDocument: OpenApiDocument = {
	openapi: "3.1.0",
	info: {
		title: "cloudmail API",
		version: "1.0.0",
		description:
			"HTTP API for mailboxes, messages and instance administration. Authenticate with an API token " +
			"(`Authorization: Bearer ttk_<id>_<secret>`) or a browser session cookie. Each operation's " +
			"`x-token-scope` names the token scope it needs; `any` means every authenticated caller. " +
			"Mailbox routes additionally require a grant on that mailbox, and `x-mailbox-capability` names " +
			"the capability the grant must include.",
	},
	servers: [{ url: "/" }],
	security: [{ bearerAuth: [] }, { sessionCookie: [] }],
	tags: TAGS.map((name) => ({ name })),
	paths: buildPaths(routes),
	components: {
		schemas,
		responses,
		securitySchemes: {
			bearerAuth: {
				type: "http",
				scheme: "bearer",
				bearerFormat: "ttk_<id>_<secret>",
				description:
					"API token. A token may carry scopes: mail:read, mail:send, mail:draft, mail:organize, " +
					"mailboxes:manage, domains:manage, webhooks:manage, forwarding:manage, admin. Scopes only narrow; the effective " +
					"permission is the intersection of the user's grant and the token's scopes. A token without " +
					"scopes acts with the user's full access.",
			},
			sessionCookie: {
				type: "apiKey",
				in: "cookie",
				name: "__Host-tt_session",
				description:
					"Browser session cookie set at sign-in. Named `tt_session` on plain-http development servers. " +
					"Cross-site writes are refused by CSRF protection.",
			},
		},
	},
};

/** Every operation in the document, as uppercase method and Hono-style path. */
export function openApiOperations(): Array<{ method: string; path: string }> {
	const out: Array<{ method: string; path: string }> = [];
	for (const [path, item] of Object.entries(openApiDocument.paths)) {
		for (const method of Object.keys(item)) {
			out.push({ method: method.toUpperCase(), path: toHonoPath(path) });
		}
	}
	return out;
}
