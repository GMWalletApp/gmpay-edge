import { blake2b } from "@noble/hashes/blake2.js";

/** Nano's base32 alphabet (no 0, 2, l, v). */
const alphabet = "13456789abcdefghijkmnopqrstuwxyz";
const addressPattern =
	/^(nano|xrb)_[13][13456789abcdefghijkmnopqrstuwxyz]{59}$/;

/** 1 XNO = 10^30 raw; the seeded asset carries these decimals. */
export const nanoDecimals = 30;

/**
 * Accepts `nano_` and legacy `xrb_` accounts and returns the canonical
 * lower-case `nano_` form, or null when the format or the Blake2b-40
 * checksum does not hold. A mistyped receiving address is refused here
 * instead of silently collecting nothing.
 */
export function normalizeNanoAddress(value: string): string | null {
	const lower = value.trim().toLowerCase();
	if (!addressPattern.test(lower)) return null;
	const body = lower.slice(lower.indexOf("_") + 1);
	// 52 characters carry 4 zero padding bits and the 256-bit public key.
	const publicKey = decode(body.slice(0, 52), 260)?.slice(1);
	const checksum = decode(body.slice(52), 40);
	if (!publicKey || !checksum) return null;
	const expected = blake2b(publicKey, { dkLen: 5 }).reverse();
	for (let index = 0; index < 5; index += 1)
		if (expected[index] !== checksum[index]) return null;
	return `nano_${body}`;
}

export function isNanoAddress(value: string) {
	return normalizeNanoAddress(value) !== null;
}

/** Block hashes are 32-byte hex strings; the node returns them upper-case. */
export function normalizeNanoBlockHash(value: string): string | null {
	return /^[0-9a-fA-F]{64}$/.test(value) ? value.toUpperCase() : null;
}

function decode(text: string, bits: number) {
	let value = 0n;
	for (const character of text) {
		const digit = alphabet.indexOf(character);
		if (digit < 0) return null;
		value = (value << 5n) | BigInt(digit);
	}
	const bytes = new Uint8Array(Math.ceil(bits / 8));
	for (let index = bytes.length - 1; index >= 0; index -= 1) {
		bytes[index] = Number(value & 0xffn);
		value >>= 8n;
	}
	return value === 0n ? bytes : null;
}
