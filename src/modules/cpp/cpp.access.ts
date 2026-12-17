// cpp.access.ts — who may open CPP requests.
//   Proposer          : own requests, including drafts
//   Approver          : submitted requests whose workflow they are on
//   Observer (matrix) : every submitted request
//   Price feeding     : SCM Head and TCS, once a request reaches price feeding
//   CPP admin         : every submitted request (write on CPP_APPROVAL_MATRIX)
// Drafts are private to the proposer, admins included.
import type { NextFunction, Request, Response } from "express";
import { prisma } from "@shared/config/prisma";
import ApiError from "@shared/utils/apiError";
import { authorize } from "@kernel/auth/auth.middleware";

import {
	CPP_APP_KEY,
	CPP_MATRIX_MODULE,
	CPP_STAGE_OBSERVERS,
	CPP_STATUS,
	CPP_TCS_ROLE_KEY,
	slotKey,
} from "./cpp.constants";

const DENIED = "Access denied. You do not have access to this CPP request.";

const adminCheck = authorize(CPP_APP_KEY, CPP_MATRIX_MODULE, "write");

/**
 * Runs the normal authorize() rule as a yes / no question, so "admin" means
 * exactly what the route guard means (super admin and app admin included).
 * Nothing it does reaches the real response.
 */
export const isCppAdmin = (req: Request): Promise<boolean> =>
	new Promise<boolean>((resolve) => {
		const refuse = () => {
			resolve(false);
			return silent;
		};
		const silent = {
			status: () => silent,
			json: refuse,
			send: refuse,
			sendStatus: refuse,
		} as unknown as Response;
		const next = ((error?: unknown) => resolve(!error)) as NextFunction;

		Promise.resolve()
			.then(() => adminCheck(req, silent, next))
			.catch(() => resolve(false));
	});

/**
 * Requests a stage observer may read: every request whose current workflow has
 * reached the stage they observe (MD or Chairman), i.e. the stage is no longer
 * PENDING, and whose approval is by the holder of that stage.
 * Read-only by design: an observer never gets an approval row, so the
 * approve / clarify / comment checks (which need approverId === caller) refuse them.
 */
export const stageObserverSubjectIds = async (
	workspaceId: string,
	userId: string,
): Promise<string[]> => {
	const mine = await prisma.cppSlotAssignment.findMany({
		where: {
			workspaceId,
			userId,
			scope: "ALL",
			roleKey: { in: CPP_STAGE_OBSERVERS.map((o) => o.observerKey) },
		},
		select: { roleKey: true },
	});
	const stageRoles = CPP_STAGE_OBSERVERS.filter((o) =>
		mine.some((seat) => seat.roleKey === o.observerKey),
	).map((o) => o.stageRoleKey);
	if (stageRoles.length === 0) return [];

	const subjectIds = new Set<string>();
	for (const stageRoleKey of stageRoles) {
		const holders = await prisma.cppSlotAssignment.findMany({
			where: { workspaceId, roleKey: stageRoleKey, scope: "ALL" },
			select: { userId: true },
		});
		const holderIds = holders.map((h) => h.userId);
		if (holderIds.length === 0) continue;
		const approvals = await prisma.approval.findMany({
			where: {
				approverId: { in: holderIds },
				stage: {
					status: { not: "PENDING" },
					workflow: { subjectType: "CPP_REQUEST", isActive: true },
				},
			},
			select: {
				stage: { select: { workflow: { select: { subjectId: true } } } },
			},
		});
		for (const approval of approvals)
			subjectIds.add(approval.stage.workflow.subjectId);
	}
	return [...subjectIds];
};

export type StageObserver = { name: string; email: string };

/**
 * Read-only observer lines for the Workflow tab, keyed by stage id. A stage gets
 * the observers of its observer seat only once it has started (same rule as
 * stageObserverSubjectIds). Display only: no approval rows are created.
 */
export const stageObserversByStage = async (
	workspaceId: string,
	stages: Array<{
		id: string;
		status: string;
		approvals: Array<{ approver: { id: string } | null }>;
	}>,
): Promise<Record<string, StageObserver[]>> => {
	const result: Record<string, StageObserver[]> = {};
	if (stages.length === 0) return result;

	const observerSeats = await prisma.cppSlotAssignment.findMany({
		where: {
			workspaceId,
			scope: "ALL",
			roleKey: { in: CPP_STAGE_OBSERVERS.map((o) => o.observerKey) },
		},
		select: { roleKey: true, userId: true },
	});
	if (observerSeats.length === 0) return result;

	const stageSeats = await prisma.cppSlotAssignment.findMany({
		where: {
			workspaceId,
			scope: "ALL",
			roleKey: { in: CPP_STAGE_OBSERVERS.map((o) => o.stageRoleKey) },
		},
		select: { roleKey: true, userId: true },
	});

	const observerUserIds = [...new Set(observerSeats.map((s) => s.userId))];
	const observerUsers = await prisma.user.findMany({
		where: { id: { in: observerUserIds } },
		select: { id: true, first_name: true, last_name: true, email: true },
	});
	const userById = new Map(observerUsers.map((u) => [u.id, u]));

	for (const stage of stages) {
		if (stage.status === "PENDING") continue;
		const approverIds = new Set(
			stage.approvals.map((a) => a.approver?.id).filter(Boolean) as string[],
		);
		for (const { observerKey, stageRoleKey } of CPP_STAGE_OBSERVERS) {
			const stageHolder = stageSeats.some(
				(s) => s.roleKey === stageRoleKey && approverIds.has(s.userId),
			);
			if (!stageHolder) continue;
			const observers = observerSeats
				.filter((s) => s.roleKey === observerKey)
				.map((s) => userById.get(s.userId))
				.filter((u): u is NonNullable<typeof u> => Boolean(u))
				.map((u) => ({
					name:
						[u.first_name, u.last_name].filter(Boolean).join(" ") ||
						u.email ||
						"",
					email: u.email ?? "",
				}));
			if (observers.length)
				result[stage.id] = [...(result[stage.id] ?? []), ...observers];
		}
	}
	return result;
};

const canViewRequest = async (req: Request): Promise<void> => {
	const userId = req.user?.id;
	const workspaceId = req.user?.workspaceId;
	if (!userId || !workspaceId) throw new ApiError(401, "Unauthorized");
	const id = req.params.id as string;

	const request = await prisma.cppRequest.findUnique({
		where: { id },
		select: { workspaceId: true, initiatedById: true, status: true },
	});
	if (!request || request.workspaceId !== workspaceId)
		throw new ApiError(404, "CPP request not found");

	if (request.initiatedById === userId) return;
	if (request.status === CPP_STATUS.DRAFT) throw new ApiError(403, DENIED);

	const onWorkflow = await prisma.approval.findFirst({
		where: {
			approverId: userId,
			stage: { workflow: { subjectType: "CPP_REQUEST", subjectId: id } },
		},
		select: { id: true },
	});
	if (onWorkflow) return;

	const seats = [slotKey("OBSERVER", "ALL")];
	if (
		request.status === CPP_STATUS.PRICE_FEEDING ||
		request.status === CPP_STATUS.COMPLETED
	)
		seats.push(slotKey("SCM_HEAD", "ALL"), slotKey(CPP_TCS_ROLE_KEY, "ALL"));
	const assigned = await prisma.cppSlotAssignment.findMany({
		where: { workspaceId, userId },
		select: { roleKey: true, scope: true },
	});
	if (assigned.some((a) => seats.includes(slotKey(a.roleKey, a.scope)))) return;

	if ((await stageObserverSubjectIds(workspaceId, userId)).includes(id)) return;

	if (await isCppAdmin(req)) return;
	throw new ApiError(403, DENIED);
};

/** What the Reports tab may show this caller (same rules as canViewRequest). */
export const reportAccessOf = async (
	req: Request,
	userId: string,
	workspaceId: string,
): Promise<{
	admin: boolean;
	observer: boolean;
	priceFeeding: boolean;
	stageObserverIds: string[];
}> => {
	const seats = await prisma.cppSlotAssignment.findMany({
		where: { workspaceId, userId },
		select: { roleKey: true, scope: true },
	});
	const holds = (roleKey: string) =>
		seats.some(
			(seat) => slotKey(seat.roleKey, seat.scope) === slotKey(roleKey, "ALL"),
		);
	return {
		admin: await isCppAdmin(req),
		observer: holds("OBSERVER"),
		priceFeeding: holds("SCM_HEAD") || holds(CPP_TCS_ROLE_KEY),
		stageObserverIds: await stageObserverSubjectIds(workspaceId, userId),
	};
};

/** Route guard for everything that reads one request (/:id and its exports). */
export const requireCppView = (
	req: Request,
	_res: Response,
	next: NextFunction,
) => {
	canViewRequest(req).then(() => next(), next);
};

/** Route guard for the listing: only a CPP admin may ask for tab=all. */
export const requireCppListingAccess = (
	req: Request,
	_res: Response,
	next: NextFunction,
) => {
	if (req.query.tab !== "all") return next();
	isCppAdmin(req).then(
		(admin) =>
			next(
				admin
					? undefined
					: new ApiError(
							403,
							"Access denied. Only a CPP admin can see all requests.",
						),
			),
		next,
	);
};
