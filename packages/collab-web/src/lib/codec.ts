/**
 * AES-256-GCM sealing for collab and desktop control frames using the shared
 * browser-safe WebCrypto primitives.
 *
 * The room key lives only in the link fragment; the relay sees opaque bytes.
 * Sealed layout: `[12B IV][ciphertext+tag]`.
 */
import { openText, sealText } from "@oh-my-pi/pi-utils/aes-gcm";
import { asStrictBytes } from "@oh-my-pi/pi-utils/bytes";
import type { ControlGuestFrame, ControlHostFrame, WireFrame } from "@oh-my-pi/pi-wire";

const AES_ALGORITHM = "AES-GCM";
const KEY_LENGTH = 32;

export function generateRoomKey(): Uint8Array {
	const key = new Uint8Array(KEY_LENGTH);
	crypto.getRandomValues(key);
	return key;
}

export function importRoomKey(raw: Uint8Array): Promise<CryptoKey> {
	if (raw.byteLength !== KEY_LENGTH) {
		throw new Error(`Room key must be ${KEY_LENGTH} bytes, got ${raw.byteLength}`);
	}
	return crypto.subtle.importKey("raw", asStrictBytes(raw), AES_ALGORITHM, false, ["encrypt", "decrypt"]);
}

export async function seal(
	key: CryptoKey,
	frame: WireFrame | ControlGuestFrame | ControlHostFrame,
): Promise<Uint8Array> {
	return sealText(key, JSON.stringify(frame));
}

/** Inverse of {@link seal}. Throws on auth failure or malformed input. */
export async function open(
	key: CryptoKey,
	data: Uint8Array,
): Promise<WireFrame | ControlGuestFrame | ControlHostFrame> {
	return JSON.parse(await openText(key, data)) as WireFrame | ControlGuestFrame | ControlHostFrame;
}
