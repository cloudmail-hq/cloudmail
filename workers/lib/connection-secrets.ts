/**
 * Connection credentials at rest (a Discord webhook URL, a bot token, an API
 * key). AES-256-GCM with an HKDF key from AUTH_SECRET (or the AuthDO's
 * generated key when it is unset), under its own HKDF info, with the
 * connection id as additional data: a ciphertext copied onto another
 * connection fails to decrypt.
 *
 * Plaintext exists only inside ConnectorDO, for the request it is about to
 * make. No API returns it, and no log or delivery record contains it.
 */

import { decryptSecret, encryptSecret, type SecretPurpose } from "../auth/crypto";
import { providerKeyMaterial } from "./ai-provider-secrets";
import type { Env } from "../types";

export const CONNECTION_KEY_INFO = "cloudmail-connection-v1";

function purpose(connectionId: string): SecretPurpose {
	return { info: CONNECTION_KEY_INFO, aad: `connection:${connectionId}` };
}

export function sealConnectionSecret(secret: string, keyMaterial: string, connectionId: string): Promise<string> {
	return encryptSecret(secret, keyMaterial, purpose(connectionId));
}

export function openConnectionSecret(enc: string, keyMaterial: string, connectionId: string): Promise<string> {
	return decryptSecret(enc, keyMaterial, purpose(connectionId));
}

/** The same key material as the other app secrets. */
export function connectionKeyMaterial(env: Env): Promise<string> {
	return providerKeyMaterial(env);
}
