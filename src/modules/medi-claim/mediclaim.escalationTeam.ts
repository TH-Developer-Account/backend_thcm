import { prisma } from "@shared/config/prisma";
import ApiError from "@shared/utils/apiError";
import type { Prisma } from "../../prisma/generated/prisma/client";
import { getEscalationEmails } from "./mediclaim.notice";

// ─────────────────────────────────────────────────────────────────────────────
// mediclaim.escalationTeam.ts
//
// The medical-claim escalation team (Vijay Sir, Appaiah Sir, …), managed by
// Medical Claim administrators from the UI.
//
// Storage — NO schema change: every save writes one ActivityLog row
//   subjectType "MEDICAL_CLAIM", subjectId "escalation-team:<workspaceId>",
//   action MEDICAL_ESCALATION_TEAM_UPDATED, metadata { userIds, extraEmails }
// and the LATEST row is the current team. The older rows are the change
// history shown on the settings page. If there is no row yet (or the logs
// were cleaned up) the MEDICLAIM_ESCALATION_EMAILS env list is used.
//
// What members can do:
//   - receive the SLA escalation emails (+ in-app notifications);
//   - see "All claims", send expedite reminders;
//   - decide a claim in place of the Approver (internal stages only — never
//     the TCS / external stage). The decision is logged as theirs, on behalf
//     of the pending approver(s).
// Members need access to the Medical Claim app (any profile) to open it.
// ─────────────────────────────────────────────────────────────────────────────

const APP_KEY = "MEDICAL_CLAIM" as const;
export const ESCALATION_TEAM_ACTION = "MEDICAL_ESCALATION_TEAM_UPDATED";
const MAX_MEMBERS = 20;
const MAX_EXTRA_EMAILS = 20;
const CACHE_MS = 60_000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const teamSubjectId = (workspaceId: string) => `escalation-team:${workspaceId}`;

type StoredTeam = { userIds: string[]; extraEmails: string[] };

export type EscalationMember = {
	id: string;
	name: string;
	email: string | null;
	isActive: boolean;
};

export type EscalationTeam = {
	members: EscalationMember[];
	extraEmails: string[];
	/** Where the recipients come from right now. */
	source: "settings" | "env";
	/** The env fallback list (shown on the page when no team is saved). */
	envEmails: string[];
	updatedAt: string | null;
	updatedBy: string | null;
};

export type EscalationHistoryEntry = {
	id: string;
	at: string;
	by: string | null;
	summary: string;
};

const unique = (values: string[]) => [...new Set(values.map((v) => v.trim()).filter(Boolean))];
const fullName = (user?: { first_name: string; last_name: string } | null) =>
	user ? `${user.first_name} ${user.last_name}`.trim() : null;

function readStoredTeam(raw: unknown): StoredTeam | null {
	if (!raw || typeof raw !== "object") return null;
	const value = raw as Record<string, unknown>;
	const list = (input: unknown) =>
		Array.isArray(input) ? input.filter((item): item is string => typeof item === "string") : [];
	return { userIds: unique(list(value.userIds)), extraEmails: unique(list(value.extraEmails)) };
}

async function latestTeamRow(workspaceId: string) {
	return prisma.activityLog.findFirst({
		where: {
			subjectType: APP_KEY,
			subjectId: teamSubjectId(workspaceId),
			action: ESCALATION_TEAM_ACTION,
		},
		orderBy: { createdAt: "desc" },
		select: {
			metadata: true,
			createdAt: true,
			actor: { select: { first_name: true, last_name: true } },
		},
	});
}

// Small per-workspace cache: membership is checked on every claim page / list.
const cache = new Map<string, { at: number; team: StoredTeam | null }>();

async function storedTeam(workspaceId: string): Promise<StoredTeam | null> {
	const hit = cache.get(workspaceId);
	if (hit && Date.now() - hit.at < CACHE_MS) return hit.team;
	const row = await latestTeamRow(workspaceId);
	const team = row ? readStoredTeam(row.metadata) : null;
	cache.set(workspaceId, { at: Date.now(), team });
	return team;
}

/** Is this user on the workspace's escalation team? */
export async function isEscalationMember(
	userId: string | null | undefined,
	workspaceId: string | null | undefined,
): Promise<boolean> {
	if (!userId || !workspaceId) return false;
	const team = await storedTeam(workspaceId);
	return Boolean(team?.userIds.includes(userId));
}

/** Member user ids (for in-app notifications). */
export async function getEscalationMemberIds(workspaceId: string): Promise<string[]> {
	return (await storedTeam(workspaceId))?.userIds ?? [];
}

/** Escalation email recipients: the saved team, else MEDICLAIM_ESCALATION_EMAILS. */
export async function getEscalationRecipients(workspaceId: string): Promise<string[]> {
	const team = await storedTeam(workspaceId);
	if (!team || (!team.userIds.length && !team.extraEmails.length)) return getEscalationEmails();
	const users = team.userIds.length
		? await prisma.user.findMany({
				where: { id: { in: team.userIds }, is_active: true },
				select: { email: true },
			})
		: [];
	return unique([...users.map((user) => user.email ?? ""), ...team.extraEmails]);
}

/** The team as the settings page shows it. */
export async function loadEscalationTeam(workspaceId: string): Promise<EscalationTeam> {
	const row = await latestTeamRow(workspaceId);
	const stored = row ? readStoredTeam(row.metadata) : null;
	const users = stored?.userIds.length
		? await prisma.user.findMany({
				where: { id: { in: stored.userIds } },
				select: { id: true, first_name: true, last_name: true, email: true, is_active: true },
			})
		: [];
	const byId = new Map(users.map((user) => [user.id, user]));
	const hasTeam = Boolean(stored && (stored.userIds.length || stored.extraEmails.length));
	return {
		members: (stored?.userIds ?? [])
			.map((id) => byId.get(id))
			.filter((user): user is NonNullable<typeof user> => Boolean(user))
			.map((user) => ({
				id: user.id,
				name: fullName(user) ?? "User",
				email: user.email,
				isActive: user.is_active,
			})),
		extraEmails: stored?.extraEmails ?? [],
		source: hasTeam ? "settings" : "env",
		envEmails: getEscalationEmails(),
		updatedAt: row ? row.createdAt.toISOString() : null,
		updatedBy: row ? fullName(row.actor) : null,
	};
}

/** Last changes (newest first) for the settings page. */
export async function loadEscalationHistory(
	workspaceId: string,
	take = 10,
): Promise<EscalationHistoryEntry[]> {
	const rows = await prisma.activityLog.findMany({
		where: {
			subjectType: APP_KEY,
			subjectId: teamSubjectId(workspaceId),
			action: ESCALATION_TEAM_ACTION,
		},
		orderBy: { createdAt: "desc" },
		take,
		select: {
			id: true,
			createdAt: true,
			metadata: true,
			actor: { select: { first_name: true, last_name: true } },
		},
	});
	return rows.map((row) => ({
		id: row.id,
		at: row.createdAt.toISOString(),
		by: fullName(row.actor),
		summary:
			(row.metadata as { summary?: string } | null)?.summary ?? "Escalation team updated",
	}));
}

/** Users who can be added: active workspace users with access to the Medical Claim app. */
export async function listEscalationCandidates(
	workspaceId: string,
	search: string,
	take = 20,
): Promise<EscalationMember[]> {
	const app = await prisma.app.findUnique({ where: { key: APP_KEY }, select: { id: true } });
	if (!app) return [];
	const text = search.trim();
	const users = await prisma.user.findMany({
		where: {
			is_active: true,
			OR: [
				{ userProfiles: { some: { workspaceId, appId: app.id } } },
				{ administeredApps: { some: { workspaceId, appId: app.id } } },
			],
			...(text
				? {
						AND: [
							{
								OR: [
									{ first_name: { contains: text, mode: "insensitive" } },
									{ last_name: { contains: text, mode: "insensitive" } },
									{ email: { contains: text, mode: "insensitive" } },
								],
							},
						],
					}
				: {}),
		},
		orderBy: [{ first_name: "asc" }, { last_name: "asc" }],
		take,
		select: { id: true, first_name: true, last_name: true, email: true, is_active: true },
	});
	return users.map((user) => ({
		id: user.id,
		name: fullName(user) ?? "User",
		email: user.email,
		isActive: user.is_active,
	}));
}

/** Replaces the team (one new log row). Validates every user and email. */
export async function saveEscalationTeam(params: {
	workspaceId: string;
	actorId: string;
	userIds: unknown;
	extraEmails: unknown;
}): Promise<EscalationTeam> {
	const toList = (value: unknown, field: string): string[] => {
		if (value === undefined || value === null) return [];
		if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
			throw new ApiError(400, `${field} must be a list of strings`);
		}
		return unique(value as string[]);
	};
	const userIds = toList(params.userIds, "userIds");
	const extraEmails = toList(params.extraEmails, "extraEmails").map((email) => email.toLowerCase());

	const errors: Array<{ path: string; message: string }> = [];
	if (userIds.length > MAX_MEMBERS) {
		errors.push({ path: "userIds", message: `At most ${MAX_MEMBERS} members` });
	}
	if (extraEmails.length > MAX_EXTRA_EMAILS) {
		errors.push({ path: "extraEmails", message: `At most ${MAX_EXTRA_EMAILS} emails` });
	}
	const badEmails = extraEmails.filter((email) => !EMAIL_RE.test(email) || email.length > 100);
	if (badEmails.length) {
		errors.push({ path: "extraEmails", message: `Not a valid email: ${badEmails.join(", ")}` });
	}

	if (userIds.length) {
		const app = await prisma.app.findUnique({ where: { key: APP_KEY }, select: { id: true } });
		const allowed = await prisma.user.findMany({
			where: {
				id: { in: userIds },
				is_active: true,
				OR: [
					{ userProfiles: { some: { workspaceId: params.workspaceId, appId: app?.id ?? "" } } },
					{ administeredApps: { some: { workspaceId: params.workspaceId, appId: app?.id ?? "" } } },
				],
			},
			select: { id: true },
		});
		const allowedIds = new Set(allowed.map((user) => user.id));
		const missing = userIds.filter((id) => !allowedIds.has(id));
		if (missing.length) {
			errors.push({
				path: "userIds",
				message:
					"Some users can't be added: they are inactive or have no access to the Medical Claim app. Give them a Medical Claim profile first.",
			});
		}
	}

	if (errors.length) {
		const error = new ApiError(400, errors[0].message) as ApiError & {
			errors?: typeof errors;
		};
		error.errors = errors;
		throw error;
	}

	const before = await loadEscalationTeam(params.workspaceId);
	const beforeIds = new Set(before.members.map((member) => member.id));
	const added = userIds.filter((id) => !beforeIds.has(id));
	const removed = before.members.filter((member) => !userIds.includes(member.id));
	const addedUsers = added.length
		? await prisma.user.findMany({
				where: { id: { in: added } },
				select: { first_name: true, last_name: true },
			})
		: [];
	const parts = [
		addedUsers.length ? `Added ${addedUsers.map((user) => fullName(user)).join(", ")}` : "",
		removed.length ? `Removed ${removed.map((member) => member.name).join(", ")}` : "",
		extraEmails.join(",") !== before.extraEmails.join(",")
			? `Other emails: ${extraEmails.join(", ") || "none"}`
			: "",
	].filter(Boolean);

	await prisma.activityLog.create({
		data: {
			subjectType: APP_KEY,
			subjectId: teamSubjectId(params.workspaceId),
			actorId: params.actorId,
			action: ESCALATION_TEAM_ACTION,
			metadata: {
				userIds,
				extraEmails,
				summary: parts.join(". ") || "Saved without changes",
			} as Prisma.InputJsonValue,
		},
	});
	cache.delete(params.workspaceId);
	return loadEscalationTeam(params.workspaceId);
}
