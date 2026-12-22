// Dealer Audit settings that can change without touching the rules.
// Edit a value here and restart the backend. Nothing is stored in the database.

export const DEALER_AUDIT_CONFIG = {
	/**
	 * Days before the last day of the quarter that submissions close.
	 * 0 = the last day itself. Set 2 or 3 if the client wants an earlier due date.
	 * Used when a cycle is created without a due date.
	 */
	dueDaysBeforeQuarterEnd: 0,

	/**
	 * Days a reviewer has to finish a review, counted from the dealer's
	 * submission date. After this the reviewer is sent an escalation mail with
	 * their manager in CC.
	 */
	reviewerSlaDays: 7,

	/**
	 * Manager email(s) put in CC on the reviewer escalation mail. While this is
	 * empty, the stage-1 approver(s) of the reviewer's workflow are used instead.
	 */
	reviewerManagerEmails: [] as string[],

	/**
	 * Approver SLA, in days from the audit being sent for approval.
	 * null = no SLA for now. Nothing reads it yet; it is kept here so the rule
	 * can be switched on later.
	 */
	approverSlaDays: null as number | null,
} as const;
