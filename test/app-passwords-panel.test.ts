/**
 * Settings → Account & security → App passwords, rendered from cached query
 * data: what the list shows, and what changes when an administrator has app
 * passwords turned off.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import AppPasswordsPanel from "~/components/settings/AppPasswordsPanel";
import { queryKeys } from "~/queries/keys";
import type { AppPasswordInfo } from "~/services/auth-api";

const NOW = Date.now();
const DAY = 86_400_000;

const IPHONE: AppPasswordInfo = {
	id: "k7mq2xdn",
	userId: "usr_1",
	name: "iPhone",
	mailbox: "support@example.com",
	createdAt: NOW - 3 * DAY,
	lastUsedAt: NOW - DAY,
	lastUsedIp: "203.0.113.7",
	lastDevice: "Apple-iPhone15C2/2207.100",
};

const LAPTOP: AppPasswordInfo = {
	id: "p4wv8hcr",
	userId: "usr_1",
	name: "Work <laptop>",
	mailbox: "sales@example.com",
	createdAt: NOW - 10 * DAY,
	lastUsedAt: null,
	lastUsedIp: null,
	lastDevice: null,
};

function render(
	data: { appPasswords: AppPasswordInfo[]; allowed: boolean; server: string } | undefined,
	props: { canManage?: boolean } = {},
) {
	const client = new QueryClient();
	if (data) client.setQueryData(queryKeys.auth.appPasswords, data);
	client.setQueryData(queryKeys.auth.passkeys, []);
	client.setQueryData(queryKeys.mailboxes.all, [
		{ id: "support@example.com", email: "support@example.com", name: "Support" },
		{ id: "sales@example.com", email: "sales@example.com", name: "Sales" },
	]);
	return renderToStaticMarkup(
		h(QueryClientProvider, { client }, h(AppPasswordsPanel, { totpEnabled: false, canManage: props.canManage ?? true })),
	);
}

describe("AppPasswordsPanel", () => {
	it("lists each app password with its mailbox, dates and device, and a way to remove it", () => {
		const html = render({ appPasswords: [IPHONE, LAPTOP], allowed: true, server: "mail.example.com" });
		expect(html).toContain("iPhone");
		expect(html).toContain("support@example.com");
		expect(html).toContain("created 3 days ago");
		expect(html).toContain("used yesterday");
		expect(html).toContain("Last used by Apple-iPhone15C2/2207.100");
		expect(html).toContain('aria-label="Remove app password iPhone"');
		// One that was never used says so and shows no device.
		expect(html).toContain("sales@example.com");
		expect(html).toContain("never used");
		expect(html.match(/Last used by/g)).toHaveLength(1);
		// Names are text, never markup.
		expect(html).toContain("Work &lt;laptop&gt;");
		expect(html).not.toContain("<laptop>");
		expect(html).toContain("New app password");
		// Nothing here is a secret: the list carries the public id at most.
		expect(html).not.toMatch(/([2-9a-z]{4}-){5}[2-9a-z]{4}/);
	});

	it("says there are none yet", () => {
		const html = render({ appPasswords: [], allowed: true, server: "mail.example.com" });
		expect(html).toContain("No app passwords yet.");
		expect(html).toContain("New app password");
	});

	it("hides creating when an administrator has turned them off, and still lists and removes", () => {
		const html = render({ appPasswords: [IPHONE], allowed: false, server: "mail.example.com" });
		expect(html).toContain("An administrator has turned app passwords off.");
		expect(html).not.toContain("New app password");
		expect(html).not.toContain("Create app password");
		expect(html).toContain("iPhone");
		expect(html).toContain('aria-label="Remove app password iPhone"');

		const empty = render({ appPasswords: [], allowed: false, server: "mail.example.com" });
		expect(empty).toContain("An administrator has turned app passwords off.");
		expect(empty).not.toContain("New app password");
		expect(empty).not.toContain("No app passwords yet.");
	});

	it("offers nothing to an API token or a session-less caller", () => {
		const html = render(undefined, { canManage: false });
		expect(html).toContain("App passwords can only be managed from a signed-in browser session.");
		expect(html).not.toContain("New app password");
	});

	it("explains what an app password is in plain words, with no em-dash", () => {
		const html = render({ appPasswords: [], allowed: true, server: "mail.example.com" });
		expect(html).toContain("Exchange ActiveSync");
		expect(html).toContain("skips two-factor");
		expect(html).not.toContain("—");
	});
});
