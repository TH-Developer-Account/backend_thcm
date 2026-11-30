// cpp.utils.ts — tiny value readers shared by every CPP file. Imports nothing from CPP,
// so any file can use it without creating an import cycle.

export type Json = Record<string, unknown>;

export const isObject = (v: unknown): v is Json =>
	typeof v === "object" && v !== null && !Array.isArray(v);

/** Plain object or {}. */
export const asObject = (value: unknown): Json => (isObject(value) ? value : {});

/** Trimmed text of a string / number / boolean; "" for anything else. */
export const str = (value: unknown): string =>
	typeof value === "string"
		? value.trim()
		: typeof value === "number" || typeof value === "boolean"
			? String(value)
			: "";

/** Any value as text, untrimmed; "" for null / undefined. */
export const textOf = (value: unknown): string =>
	value === null || value === undefined ? "" : String(value);

/** A number or numeric text; null when blank or not a finite number. */
export const toNumberOrNull = (value: unknown): number | null => {
	if (value === null || value === undefined || value === "") return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
};

/** Only a real finite number (text is NOT converted); otherwise null. */
export const finiteOrNull = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) ? value : null;

export const fullName = (u: {
	first_name: string | null;
	last_name: string | null;
}): string => [u.first_name, u.last_name].filter(Boolean).join(" ").trim();

export const unique = <T>(items: T[]): T[] => [...new Set(items)];

export const pad2 = (n: number): string => String(n).padStart(2, "0");

export const errorText = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);
