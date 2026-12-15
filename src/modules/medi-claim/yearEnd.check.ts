import assert from "node:assert/strict";
import {
	decideFirstSubmission,
	dueReminder,
	getYearEndState,
	mergeClaimMeta,
	readClaimMeta,
} from "./mediclaim.yearEnd";
const ist = (s: string) => new Date(s + "+05:30");
// state
let s = getYearEndState(ist("2027-03-16T09:00:00"));
assert.equal(s.warning, false);
assert.equal(s.daysLeft, 16);
s = getYearEndState(ist("2027-03-17T09:00:00"));
assert.equal(s.warning, true);
assert.equal(s.daysLeft, 15);
s = getYearEndState(ist("2027-03-31T09:00:00"));
assert.equal(s.daysLeft, 1);
assert.equal(s.lastDay, "2027-03-31");
assert.equal(s.financialYear, 2026);
s = getYearEndState(ist("2027-04-01T00:30:00"));
assert.equal(s.financialYear, 2027);
assert.equal(s.warning, false);
s = getYearEndState(new Date("2027-03-31T20:00:00Z"));
assert.equal(s.financialYear, 2027); // 1 Apr in IST
// reminders
assert.deepEqual(dueReminder(16, []), { send: null, mark: [] });
assert.deepEqual(dueReminder(15, []), { send: 15, mark: [15] });
assert.deepEqual(dueReminder(14, [15]), { send: null, mark: [] });
assert.deepEqual(dueReminder(7, [15]), { send: 7, mark: [7] });
assert.deepEqual(dueReminder(2, [15]), { send: 3, mark: [7, 3] }); // job was down: one email only
assert.deepEqual(dueReminder(1, [15, 7, 3]), { send: 1, mark: [1] });
assert.deepEqual(dueReminder(1, [15, 7, 3, 1]), { send: null, mark: [] }); // run twice, no repeat
assert.deepEqual(dueReminder(10, []), { send: 15, mark: [15] }); // first run late: one email
// first submission: only an ended year blocks, never a late-March one
assert.equal(
	decideFirstSubmission({
		ref: ist("2027-03-31T23:00:00"),
		claimFinancialYear: 2026,
	}).allowed,
	true,
);
const d = decideFirstSubmission({
	ref: ist("2027-04-02T10:00:00"),
	claimFinancialYear: 2026,
});
assert.equal(d.allowed, false);
if (!d.allowed) assert.equal(d.status, 410);
assert.equal(
	decideFirstSubmission({
		ref: ist("2027-04-02T10:00:00"),
		claimFinancialYear: 2027,
	}).allowed,
	true,
);
// meta
assert.deepEqual(readClaimMeta(null), { v: 1 });
assert.deepEqual(
	readClaimMeta({ eligibilityYear: "x", yearEndReminders: [1, "a"], other: 5 }),
	{ v: 1, other: 5 },
);
assert.deepEqual(
	mergeClaimMeta(
		{ v: 1, other: 5, eligibilityYear: 2025 },
		{ eligibilityYear: 2026 },
	),
	{ v: 1, other: 5, eligibilityYear: 2026 },
);
assert.deepEqual(mergeClaimMeta([1, 2], { yearEndReminders: [15] }), {
	v: 1,
	yearEndReminders: [15],
});
console.log("YEAR-END TESTS PASSED");
